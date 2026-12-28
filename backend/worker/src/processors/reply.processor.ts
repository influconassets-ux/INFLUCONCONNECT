import {
  createDatabase,
  retrieveApproved,
  schema,
  sql,
  withTenant,
  type Database,
  type RetrievalHit,
} from '@influcon/db';
import {
  ExtractiveChatProvider,
  chatProviderFor,
  defaultModel,
  ModelPool,
  type ChatProvider,
  type CompletionRequest,
} from '@influcon/providers';
import {
  decideReply,
  detectLanguage,
  greetingReply,
  isGreetingOnly,
  normaliseQuestion,
  type Language,
  type ReplyDecision,
} from '@influcon/shared';
import { and, desc, eq } from 'drizzle-orm';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import type pg from 'pg';

/**
 * Writing a reply (work package 1.4).
 *
 * The shape of this file is deliberate: it reads, it asks, it decides, it
 * writes, and each of those is a separate step.
 *
 *  - Reading and writing happen in short transactions. The model call sits
 *    between them, outside any transaction, because a provider is allowed
 *    to take fifteen seconds and a transaction held open that long will
 *    block a vacuum and exhaust the pool under load.
 *  - The decision is made by `decideReply` in @influcon/shared, which is
 *    pure and tested one rule at a time. Nothing in this file decides
 *    whether a machine may speak to a customer.
 *  - Every guard is re-checked immediately before the write, not only at
 *    the start. A job can sit in the backoff schedule for ten minutes, and
 *    a staff member can take the conversation over in between.
 *
 * Three outcomes, three different writes:
 *
 *   send      a message row plus an outbound job;
 *   draft     a pending draft for the inbox, and nothing goes to anybody;
 *   handover  the assistant is switched off for that conversation and an
 *             alert is raised. It does not set `staff_handling`: nobody is
 *             holding it yet, and claiming otherwise would make the inbox
 *             lie about who is responsible.
 */

export interface ReplyJobData {
  readonly workspaceId: string;
  readonly conversationId: string;
  readonly messageId: string;
  readonly requestId: string;
}

export interface ReplyDeps {
  readonly pool: pg.Pool;
  readonly logger: Logger;
  readonly anthropicApiKey?: string | undefined;
  readonly googleAiApiKey?: string | undefined;
  readonly timeoutMs?: number;
  /** Enqueues the send. Injected so the processor can be tested alone. */
  readonly enqueueOutbound?: (data: ReplyJobData) => Promise<void>;
  /** Tells the inbox something changed, so an open screen refreshes. */
  readonly notifyInbox?: (event: {
    type: string;
    conversationId: string;
    workspaceId: string;
  }) => Promise<void>;
  /** Injected in tests, in place of the real pool. */
  readonly makePool?: (agent: AgentRow) => ModelPool;
}

interface AgentRow {
  readonly id: string;
  readonly tone: string;
  readonly systemRules: string;
  readonly mode: 'draft_only' | 'auto_send';
  readonly confidenceLimit: number;
  readonly qaPassedAt: Date | null;
  readonly primaryModel: string | null;
  readonly backupModel: string | null;
  readonly maxReplyChars: number;
}

interface Prepared {
  readonly question: string;
  /** The business's own name, for a greeting that sounds like them. */
  readonly businessName: string;
  readonly agent: AgentRow;
  readonly history: { who: 'customer' | 'business'; text: string }[];
}

export interface Answer {
  readonly text: string | null;
  readonly confidence: number;
  readonly model: string;
  readonly language: Language;
  readonly hits: readonly RetrievalHit[];
  readonly decision: ReplyDecision;
}

/**
 * Retrieve, ask, decide — the whole of the assistant's judgement, in one
 * function with no writes in it.
 *
 * Exported because the 50-question test (AI-07) must exercise this exact
 * path. A test screen that asks a model the same question through slightly
 * different code tests the wrong thing, and the owner's confidence in the
 * result would be misplaced.
 */
export async function answerQuestion(
  db: Database,
  ctx: Parameters<typeof withTenant>[1],
  question: string,
  agent: AgentRow,
  pool: ModelPool,
  history: readonly { who: 'customer' | 'business'; text: string }[] = [],
  businessName = 'us',
): Promise<Answer> {
  const language = detectLanguage(question);

  // A hello needs no sources and no model. Answering it from approved
  // content was never possible -- retrieval finds nothing for "hi" -- so
  // it used to become a no_source handover, which both looked broken and
  // switched the assistant off for the rest of the conversation. The text
  // is fixed and states nothing, so there is nothing to ground and nothing
  // to get wrong, and skipping the model makes it instant.
  if (isGreetingOnly(question)) {
    const text = greetingReply(language, businessName);
    return {
      text,
      confidence: 1,
      model: 'greeting',
      language,
      hits: [],
      /*
       * Sent, whatever the mode says, and this is the one exception.
       *
       * draft_only exists so a person checks what the assistant claims
       * before a customer reads it. This claims nothing. It is a constant
       * in our own source — no model wrote it, no retrieval grounds it,
       * and it states no price, no hours and no promise. There is nothing
       * for a reviewer to check, and the same is true of the fifty-
       * question gate, which proves the assistant answers correctly: a
       * fixed string cannot answer incorrectly.
       *
       * What drafting it cost was the whole first impression. The
       * customer opens the bot, says hello, and gets silence until
       * somebody opens the dashboard and approves the word "Hello" —
       * on Telegram, where the business looks closed. Then the inbox
       * fills with greetings waiting for approval, and the approvals
       * that matter get lost among them.
       */
      decision: {
        action: 'send',
        handoverReason: null,
        because: 'a greeting, answered with a greeting that states nothing',
      },
    };
  }

  const hits = await withTenant(db, ctx, (tx) =>
    retrieveApproved(tx, question, { agentId: agent.id }),
  );

  const request: CompletionRequest = {
    question,
    sources: hits.map((hit) => ({
      chunkId: hit.chunkId,
      content: hit.content,
      sourceTitle: hit.sourceTitle,
      locator: hit.locator,
      score: hit.score,
    })),
    history,
    language,
    tone: agent.tone,
    systemRules: agent.systemRules,
    maxChars: agent.maxReplyChars,
  };

  const attempt = new AbortController();
  const completion = await pool.complete(request, attempt.signal);
  const confidence = scoreOf(hits, completion.confidence);

  const decision = decideReply(
    {
      question,
      reply: completion.text,
      confidence,
      sourceChunkIds: hits.map((hit) => hit.chunkId),
      sourceText: hits.map((hit) => hit.content).join('\n'),
      modelAvailable: completion.available,
    },
    {
      mode: agent.mode,
      confidenceLimit: agent.confidenceLimit,
      qaPassedAt: agent.qaPassedAt,
    },
  );

  return {
    text: completion.text,
    confidence,
    model: completion.model,
    language,
    hits,
    decision,
  };
}

export function createReplyProcessor(deps: ReplyDeps) {
  const db = createDatabase(deps.pool);

  return async function processReply(job: Job<ReplyJobData>): Promise<void> {
    const { workspaceId, conversationId, messageId, requestId } = job.data;
    const log = deps.logger.child({ job: job.id, conversationId, messageId, requestId });

    const ctx = {
      workspaceId,
      userId: null,
      role: 'owner' as const,
      hasSupportGrant: false,
      requestId,
    };

    // --- Read -------------------------------------------------------------
    const prepared = await withTenant(db, ctx, (tx) => load(tx, conversationId, messageId));

    if (!prepared) {
      // Taken over, closed, deleted, or in another workspace — row-level
      // security makes the last two the same answer. All terminal.
      log.info('Nothing for the assistant to do here');
      return;
    }

    const pool = deps.makePool?.(prepared.agent) ?? buildPool(prepared.agent, deps);
    const answer = await answerQuestion(
      db,
      ctx,
      prepared.question,
      prepared.agent,
      pool,
      prepared.history,
      prepared.businessName,
    );
    const { decision, hits, language } = answer;

    log.info(
      {
        decision: decision.action,
        reason: decision.handoverReason,
        model: answer.model,
        sources: hits.length,
        language,
      },
      decision.because,
    );

    // --- Write ----------------------------------------------------------------
    await withTenant(db, ctx, async (tx) => {
      // Re-read under the write transaction. This is the check that matters:
      // everything above happened outside it, and a staff member may have
      // taken over while a provider was thinking.
      const still = await load(tx, conversationId, messageId);
      if (!still) {
        log.info('A person took this conversation while the assistant was writing');
        return;
      }

      switch (decision.action) {
        case 'send':
          await writeSend(tx, job.data, written(answer));
          break;

        case 'draft':
          await writeDraft(tx, job.data, written(answer));
          break;

        case 'handover':
          await writeHandover(
            tx,
            job.data,
            decision,
            prepared.question,
            language,
            prepared.agent.id,
          );
          break;
      }
    });

    if (decision.action === 'send') {
      await deps.enqueueOutbound?.({
        ...job.data,
        messageId: await lastSentId(db, ctx, conversationId),
      });
    }

    await deps.notifyInbox?.({
      type: `ai:${decision.action}`,
      conversationId,
      workspaceId,
    });
  };
}

/**
 * Which providers to try, in order.
 *
 * The extractive provider is always last and always present: it needs no
 * key, cannot invent anything, and answering a question from approved
 * content is better than making a customer wait for a staff member when
 * the answer is sitting there word for word.
 */
function buildPool(agent: AgentRow, deps: ReplyDeps): ModelPool {
  const timeoutMs = deps.timeoutMs ?? 15_000;
  const keys = {
    anthropicApiKey: deps.anthropicApiKey,
    googleAiApiKey: deps.googleAiApiKey,
    timeoutMs,
  };

  const providers: ChatProvider[] = [
    chatProviderFor(agent.primaryModel ?? defaultModel(keys), keys),
  ];

  if (agent.backupModel) {
    providers.push(chatProviderFor(agent.backupModel, keys));
  }

  providers.push(new ExtractiveChatProvider());
  return new ModelPool(providers);
}

/**
 * The confidence the decision is made on.
 *
 * The lower of what retrieval found and what the provider reported. A
 * fluent sentence about content we barely matched is the dangerous case,
 * and taking the minimum is what stops fluency standing in for knowledge.
 */
function scoreOf(hits: readonly RetrievalHit[], reported: number): number {
  const best = hits[0]?.score ?? 0;
  return Math.min(best, reported);
}

/**
 * Everything needed to write a reply, or nothing if we must not.
 *
 * Returns null — rather than throwing — for every legitimate reason not to
 * answer, so the caller treats "a person is handling it" exactly like
 * "already answered": quietly, and without a failed job.
 */
async function load(
  tx: Database,
  conversationId: string,
  messageId: string,
): Promise<Prepared | null> {
  const [conversation] = await tx
    .select({
      id: schema.conversation.id,
      state: schema.conversation.state,
      aiEnabled: schema.conversation.aiEnabled,
      agentId: schema.conversation.agentId,
    })
    .from(schema.conversation)
    .where(eq(schema.conversation.id, conversationId))
    .limit(1);

  if (!conversation) return null;
  if (!conversation.aiEnabled) return null;
  if (conversation.state === 'staff_handling' || conversation.state === 'closed') return null;

  const [message] = await tx
    .select({ body: schema.message.body, kind: schema.message.kind })
    .from(schema.message)
    .where(and(eq(schema.message.id, messageId), eq(schema.message.conversationId, conversationId)))
    .limit(1);

  if (!message) return null;
  const question = message.body?.trim();
  // Only a customer's own words are answered. Answering our own outbound
  // message would be a loop, and the queue would happily run it.
  if (!question || message.kind !== 'customer') return null;

  // One agent per workspace today; the column allows more, so prefer the
  // conversation's own if it has one.
  const [agent] = await tx
    .select({
      id: schema.agent.id,
      tone: schema.agent.tone,
      systemRules: schema.agent.systemRules,
      mode: schema.agent.mode,
      confidenceLimit: schema.agent.confidenceLimit,
      qaPassedAt: schema.agent.qaPassedAt,
      primaryModel: schema.agent.primaryModel,
      backupModel: schema.agent.backupModel,
      maxReplyChars: schema.agent.maxReplyChars,
    })
    .from(schema.agent)
    .where(conversation.agentId ? eq(schema.agent.id, conversation.agentId) : sql`true`)
    .orderBy(schema.agent.createdAt)
    .limit(1);

  if (!agent) return null;

  const recent = await tx
    .select({ kind: schema.message.kind, body: schema.message.body })
    .from(schema.message)
    .where(eq(schema.message.conversationId, conversationId))
    .orderBy(desc(schema.message.createdAt))
    .limit(8);

  const [workspace] = await tx
    .select({ name: schema.workspace.name })
    .from(schema.workspace)
    .limit(1);

  return {
    question,
    businessName: workspace?.name ?? 'us',
    agent: {
      ...agent,
      confidenceLimit: Number(agent.confidenceLimit),
    },
    history: recent
      .reverse()
      .filter((turn) => turn.body)
      .map((turn) => ({
        who: turn.kind === 'customer' ? ('customer' as const) : ('business' as const),
        text: turn.body ?? '',
      })),
  };
}

/**
 * A uuid[] built as a bound parameter.
 *
 * These ids come from our own tables, not from a customer, but building
 * array literals by string concatenation is a habit that eventually meets
 * input that did come from a customer. JSON in, uuid[] out, nothing
 * interpolated.
 */
function uuidArray(ids: readonly string[]) {
  return sql`(SELECT COALESCE(array_agg(value::uuid), '{}'::uuid[])
                FROM json_array_elements_text(${JSON.stringify(ids)}::json))`;
}

interface Written {
  readonly body: string;
  readonly confidence: number;
  readonly model: string;
  readonly chunkIds: readonly string[];
}

function written(answer: Answer): Written {
  return {
    body: answer.text ?? '',
    confidence: answer.confidence,
    model: answer.model,
    chunkIds: answer.hits.map((hit) => hit.chunkId),
  };
}

async function writeSend(tx: Database, job: ReplyJobData, written: Written): Promise<void> {
  await tx.execute(sql`
    INSERT INTO message (workspace_id, conversation_id, direction, kind, body,
                         confidence, model_used, source_chunk_ids, idempotency_key)
    VALUES (${job.workspaceId}, ${job.conversationId}, 'outbound', 'ai_reply', ${written.body},
            ${written.confidence.toFixed(3)}, ${written.model},
            ${uuidArray(written.chunkIds)},
            ${`ai:${job.messageId}`})
    ON CONFLICT (workspace_id, idempotency_key) DO NOTHING
  `);

  // The customer is no longer unanswered. Cleared here rather than at send
  // time so the inbox stops showing a red margin the moment we commit.
  await tx
    .update(schema.conversation)
    .set({ awaitingReplySince: null, lastMessageAt: sql`now()` })
    .where(eq(schema.conversation.id, job.conversationId));
}

async function writeDraft(tx: Database, job: ReplyJobData, written: Written): Promise<void> {
  await tx.execute(sql`
    INSERT INTO draft_reply (workspace_id, conversation_id, body, confidence,
                             model_used, source_chunk_ids)
    VALUES (${job.workspaceId}, ${job.conversationId}, ${written.body},
            ${written.confidence.toFixed(3)}, ${written.model},
            ${uuidArray(written.chunkIds)})
    -- Only one pending draft per conversation: offering a staff member two
    -- answers to the same question and letting them send both is worse than
    -- offering none. The rule is a partial unique INDEX rather than a
    -- constraint, so the conflict target is spelled out here; naming it as a
    -- constraint is an error Postgres only raises at run time.
    ON CONFLICT (conversation_id) WHERE state = 'pending' DO NOTHING
  `);

  await tx
    .update(schema.conversation)
    .set({ state: 'draft_waiting' })
    .where(
      and(
        eq(schema.conversation.id, job.conversationId),
        eq(schema.conversation.state, 'ai_active'),
      ),
    );
}

/**
 * Switch the assistant off for this conversation and tell somebody.
 *
 * Note what this does not do: it does not set `staff_handling`. Nobody is
 * holding the conversation yet, and the schema is right to refuse that
 * state without a person attached to it. The customer stays on the waiting
 * clock, which is what gets them answered.
 */
async function writeHandover(
  tx: Database,
  job: ReplyJobData,
  decision: ReplyDecision,
  question: string,
  language: Language,
  agentId: string,
): Promise<void> {
  await tx
    .update(schema.conversation)
    .set({ aiEnabled: false, handoverReason: decision.handoverReason })
    .where(eq(schema.conversation.id, job.conversationId));

  await tx.execute(sql`
    INSERT INTO conversation_alert (workspace_id, conversation_id, kind, detail)
    VALUES (${job.workspaceId}, ${job.conversationId}, 'handover_requested', ${decision.because})
    -- One open alert of a kind per conversation, for the same reason and by
    -- the same mechanism: a partial unique index, named as a target.
    ON CONFLICT (conversation_id, kind) WHERE state = 'open' DO NOTHING
  `);

  // AI-08. Only the reasons an owner can act on: adding content fixes
  // "nothing matched", and nothing in a knowledge base fixes a customer
  // asking for a human.
  if (decision.handoverReason === 'no_source') {
    await tx.execute(sql`
      INSERT INTO unanswered_question
             (workspace_id, agent_id, question, normalised, language, reason, conversation_id)
      VALUES (${job.workspaceId}, ${agentId}, ${question.slice(0, 1_000)},
              ${groupingKey(question)}, ${language}, 'no_source', ${job.conversationId})
      ON CONFLICT (workspace_id, normalised) WHERE normalised IS NOT NULL
      DO UPDATE SET occurrences = unanswered_question.occurrences + 1,
                    last_seen_at = now(),
                    conversation_id = EXCLUDED.conversation_id
    `);
  }
}

/**
 * The key two unanswered questions are grouped under, or null for a message
 * that has no question in it.
 *
 * normaliseQuestion strips greetings, so a message that is nothing but a
 * greeting -- "hi", "namaste" -- normalises to the empty string. An empty
 * string is not a grouping key: it would collapse every bare hello in the
 * workspace into one row, and the column's check constraint rejects it
 * outright, which took the whole reply down with it. Null is what the
 * schema already means by "do not group this one": the partial index and
 * the ON CONFLICT target both skip nulls.
 */
function groupingKey(question: string): string | null {
  const normalised = normaliseQuestion(question);
  return normalised.length === 0 ? null : normalised;
}

/** The id of the message just written, for the outbound job. */
async function lastSentId(
  db: Database,
  ctx: Parameters<typeof withTenant>[1],
  conversationId: string,
): Promise<string> {
  const rows = await withTenant(db, ctx, (tx) =>
    tx
      .select({ id: schema.message.id })
      .from(schema.message)
      .where(
        and(eq(schema.message.conversationId, conversationId), eq(schema.message.kind, 'ai_reply')),
      )
      .orderBy(desc(schema.message.createdAt))
      .limit(1),
  );

  return rows[0]?.id ?? '';
}
