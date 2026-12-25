import { createDatabase, schema, sql, withTenant } from '@influcon/db';
import {
  AnthropicChatProvider,
  ExtractiveChatProvider,
  ModelPool,
  type ChatProvider,
} from '@influcon/providers';
import { eq } from 'drizzle-orm';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import type pg from 'pg';

import { answerQuestion } from './reply.processor.js';

/**
 * Answering one question of the 50-question test (task 1.4.7, AI-07).
 *
 * This runs through the queue rather than inside the owner's HTTP request,
 * for two reasons that both matter:
 *
 *  1. Fifty model calls is minutes, not seconds. An owner watching a screen
 *     fill in is a better experience than a request that times out, and a
 *     browser that is closed halfway through does not abandon the run.
 *  2. It is the same queue, the same worker, the same retrieval and the
 *     same decision rules that answer a real customer. A test screen that
 *     asks the same question through different code tests something the
 *     customer will never meet, and an owner's confidence in the result
 *     would be misplaced.
 *
 * It writes the decision as well as the words. An assistant that answers
 * beautifully and escalates every question is not ready either, and only
 * recording the text would hide that.
 */

export interface QaJobData {
  readonly workspaceId: string;
  readonly runId: string;
  readonly itemId: string;
  readonly requestId: string;
}

export interface QaDeps {
  readonly pool: pg.Pool;
  readonly logger: Logger;
  readonly anthropicApiKey?: string | undefined;
  readonly timeoutMs?: number;
}

const DEFAULT_PRIMARY_MODEL = 'claude-sonnet-5-6';

export function createQaProcessor(deps: QaDeps) {
  const db = createDatabase(deps.pool);

  return async function processQaItem(job: Job<QaJobData>): Promise<void> {
    const { workspaceId, runId, itemId, requestId } = job.data;
    const log = deps.logger.child({ job: job.id, runId, itemId });

    const ctx = {
      workspaceId,
      userId: null,
      role: 'owner' as const,
      hasSupportGrant: false,
      requestId,
    };

    const prepared = await withTenant(db, ctx, async (tx) => {
      const [item] = await tx
        .select({
          id: schema.agentQaItem.id,
          question: schema.agentQaItem.question,
          decision: schema.agentQaItem.decision,
        })
        .from(schema.agentQaItem)
        .where(eq(schema.agentQaItem.id, itemId))
        .limit(1);

      // Already decided: a replayed job must not spend another model call,
      // and must not overwrite an answer an owner has already judged. The
      // decision column is the marker, because a handover is a complete
      // answer with no text in it.
      if (!item || item.decision !== null) return null;

      const [run] = await tx
        .select({ agentId: schema.agentQaRun.agentId, state: schema.agentQaRun.state })
        .from(schema.agentQaRun)
        .where(eq(schema.agentQaRun.id, runId))
        .limit(1);

      if (!run || run.state !== 'running') return null;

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
        .where(eq(schema.agent.id, run.agentId))
        .limit(1);

      if (!agent) return null;

      return {
        question: item.question,
        agent: { ...agent, confidenceLimit: Number(agent.confidenceLimit) },
      };
    });

    if (!prepared) {
      log.info('Nothing to answer for this test question');
      return;
    }

    const answer = await answerQuestion(
      db,
      ctx,
      prepared.question,
      prepared.agent,
      buildPool(prepared.agent, deps),
    );

    await withTenant(db, ctx, async (tx) => {
      await tx.execute(sql`
        UPDATE agent_qa_item
           SET answer = ${answer.text},
               decision = ${answer.decision.action},
               handover_reason = ${answer.decision.handoverReason},
               confidence = ${answer.confidence.toFixed(3)},
               model_used = ${answer.model},
               language = ${answer.language},
               source_chunk_ids = (
                 SELECT COALESCE(array_agg(value::uuid), '{}'::uuid[])
                   FROM json_array_elements_text(${JSON.stringify(answer.hits.map((hit) => hit.chunkId))}::json)
               )
         WHERE id = ${itemId}
           -- Still undecided. Two workers given the same replayed job must
           -- not both spend a model call writing the same row.
           AND decision IS NULL
      `);
    });

    log.info(
      { decision: answer.decision.action, sources: answer.hits.length },
      'Test question answered',
    );
  };
}

function buildPool(
  agent: { primaryModel: string | null; backupModel: string | null },
  deps: QaDeps,
): ModelPool {
  const timeoutMs = deps.timeoutMs ?? 15_000;
  const providers: ChatProvider[] = [
    new AnthropicChatProvider({
      apiKey: deps.anthropicApiKey,
      model: agent.primaryModel ?? DEFAULT_PRIMARY_MODEL,
      timeoutMs,
    }),
  ];

  if (agent.backupModel) {
    providers.push(
      new AnthropicChatProvider({
        apiKey: deps.anthropicApiKey,
        model: agent.backupModel,
        timeoutMs,
      }),
    );
  }

  providers.push(new ExtractiveChatProvider());
  return new ModelPool(providers);
}
