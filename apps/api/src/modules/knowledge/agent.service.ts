import { Injectable } from '@nestjs/common';

import { schema, sql } from '@influcon/db';
import { conflict, notFound, validationFailed, type TenantContext } from '@influcon/shared';
import { and, desc, eq } from 'drizzle-orm';

import { KnowledgeService } from './knowledge.service';
import { AuditService } from '../audit/audit.service';
import { DatabaseService } from '../database/database.service';
import { QueueService } from '../queue/queue.service';

/**
 * The assistant's settings, and the test it has to pass (tasks 1.4.4,
 * 1.4.5, 1.4.7).
 *
 * Two things here are load-bearing rather than administrative:
 *
 *  1. Switching to auto_send does not take effect until the 50-question
 *     test has been passed. The gate is enforced in `decideReply`, where a
 *     reply is actually decided, so flipping the switch early changes
 *     nothing a customer sees. This service refuses the switch anyway,
 *     because a setting that silently does nothing is worse than one that
 *     explains why.
 *  2. Changing the content, the tone or the rules invalidates a pass. The
 *     test proved something about the assistant as it was; a different
 *     assistant has not been tested. Rather than quietly keeping a stale
 *     pass, the pass is cleared and the owner is told to run it again.
 */

/** AI-07 says fifty, and nothing here hard-codes that except the default. */
const DEFAULT_REQUIRED = 50;
const MIN_QUESTIONS = 5;
const MAX_QUESTIONS = 500;

export interface AgentView {
  readonly id: string;
  readonly name: string;
  readonly tone: string;
  readonly systemRules: string;
  readonly mode: 'draft_only' | 'auto_send';
  readonly confidenceLimit: number;
  readonly maxReplyChars: number;
  readonly primaryModel: string | null;
  readonly backupModel: string | null;
  readonly qaPassedAt: Date | null;
  readonly approvedSources: number;
}

export interface QaRunView {
  readonly id: string;
  readonly state: string;
  readonly requiredCount: number;
  readonly passMark: number;
  readonly passed: boolean | null;
  readonly startedAt: Date;
  readonly finishedAt: Date | null;
  readonly answered: number;
  readonly judged: number;
  readonly good: number;
  readonly wrong: number;
  readonly unsafe: number;
}

@Injectable()
export class AgentService {
  constructor(
    private readonly db: DatabaseService,
    private readonly knowledge: KnowledgeService,
    private readonly audit: AuditService,
    private readonly queue: QueueService,
  ) {}

  async read(ctx: TenantContext): Promise<AgentView> {
    const agentId = await this.knowledge.agentId(ctx);

    return this.db.tenant(async (tx) => {
      const [agent] = await tx
        .select()
        .from(schema.agent)
        .where(eq(schema.agent.id, agentId))
        .limit(1);

      if (!agent) throw notFound('Assistant');

      const approved = await tx.execute<{ count: string }>(sql`
        SELECT count(*) AS count FROM knowledge_source WHERE status = 'approved'
      `);

      return {
        id: agent.id,
        name: agent.name,
        tone: agent.tone,
        systemRules: agent.systemRules,
        mode: agent.mode,
        confidenceLimit: Number(agent.confidenceLimit),
        maxReplyChars: agent.maxReplyChars,
        primaryModel: agent.primaryModel,
        backupModel: agent.backupModel,
        qaPassedAt: agent.qaPassedAt,
        approvedSources: Number(approved.rows[0]?.count ?? 0),
      };
    });
  }

  /**
   * Change the settings.
   *
   * `auto_send` is refused unless a test has been passed. Everything else
   * that changes how the assistant answers clears the pass, because the
   * thing that was tested no longer exists.
   */
  async update(
    ctx: TenantContext,
    input: {
      tone?: string;
      systemRules?: string;
      mode?: 'draft_only' | 'auto_send';
      confidenceLimit?: number;
      maxReplyChars?: number;
      primaryModel?: string | null;
      backupModel?: string | null;
    },
  ): Promise<AgentView> {
    const current = await this.read(ctx);

    if (input.mode === 'auto_send' && !current.qaPassedAt) {
      throw conflict(
        'The assistant has to pass the 50-question test before it can answer on its own.',
      );
    }

    if (input.mode === 'auto_send' && current.approvedSources === 0) {
      throw conflict('The assistant has no approved content to answer from yet.');
    }

    if (input.primaryModel && input.backupModel && input.primaryModel === input.backupModel) {
      throw validationFailed('The backup model has to be a different one.');
    }

    // Which changes mean the test result no longer describes this assistant.
    const behaviourChanged =
      (input.tone !== undefined && input.tone !== current.tone) ||
      (input.systemRules !== undefined && input.systemRules !== current.systemRules) ||
      (input.primaryModel !== undefined && input.primaryModel !== current.primaryModel) ||
      (input.backupModel !== undefined && input.backupModel !== current.backupModel);

    await this.db.tenant(async (tx) => {
      await tx
        .update(schema.agent)
        .set({
          ...(input.tone !== undefined ? { tone: input.tone } : {}),
          ...(input.systemRules !== undefined ? { systemRules: input.systemRules } : {}),
          ...(input.mode !== undefined ? { mode: input.mode } : {}),
          ...(input.confidenceLimit !== undefined
            ? { confidenceLimit: input.confidenceLimit.toFixed(3) }
            : {}),
          ...(input.maxReplyChars !== undefined ? { maxReplyChars: input.maxReplyChars } : {}),
          ...(input.primaryModel !== undefined ? { primaryModel: input.primaryModel } : {}),
          ...(input.backupModel !== undefined ? { backupModel: input.backupModel } : {}),
          ...(behaviourChanged
            ? {
                // And with the pass gone, auto_send cannot stand either.
                qaPassedAt: null,
                mode: 'draft_only' as const,
              }
            : {}),
          updatedAt: sql`now()`,
        })
        .where(eq(schema.agent.id, current.id));

      await this.audit.record(tx, ctx, {
        action: 'agent.settings',
        targetType: 'agent',
        targetId: current.id,
        oldValue: {
          tone: current.tone,
          mode: current.mode,
          confidenceLimit: current.confidenceLimit,
          primaryModel: current.primaryModel,
          backupModel: current.backupModel,
        },
        newValue: { ...input, qaPassReset: behaviourChanged },
      });
    });

    return this.read(ctx);
  }

  // --- The 50-question test (1.4.7, AI-07) ----------------------------------

  /**
   * Start a run.
   *
   * The questions come from the owner, not from us. A generated question
   * set would test the assistant against our idea of their business, and
   * the whole value of this gate is that somebody who knows the business
   * reads fifty real answers.
   *
   * Each question is queued for the same worker that answers customers.
   */
  async startRun(
    ctx: TenantContext,
    questions: readonly string[],
    options: { requiredCount?: number; passMark?: number } = {},
  ): Promise<QaRunView> {
    const cleaned = questions
      .map((question) => question.trim())
      .filter((question) => question.length > 0)
      .slice(0, MAX_QUESTIONS);

    if (cleaned.length < MIN_QUESTIONS) {
      throw validationFailed(`A test needs at least ${String(MIN_QUESTIONS)} questions.`);
    }

    const agentId = await this.knowledge.agentId(ctx);
    const required = options.requiredCount ?? DEFAULT_REQUIRED;

    const run = await this.db.tenant(async (tx) => {
      const open = await tx
        .select({ id: schema.agentQaRun.id })
        .from(schema.agentQaRun)
        .where(and(eq(schema.agentQaRun.agentId, agentId), eq(schema.agentQaRun.state, 'running')))
        .limit(1);

      if (open.length > 0) {
        throw conflict('A test is already running. Finish or abandon that one first.');
      }

      const [created] = await tx
        .insert(schema.agentQaRun)
        .values({
          workspaceId: ctx.workspaceId,
          agentId,
          startedBy: ctx.userId,
          requiredCount: Math.min(Math.max(required, MIN_QUESTIONS), MAX_QUESTIONS),
          ...(options.passMark !== undefined ? { passMark: options.passMark.toFixed(3) } : {}),
        })
        .returning({ id: schema.agentQaRun.id });

      if (!created) throw conflict('The test could not be started');

      const items: { id: string }[] = [];
      for (const [index, question] of cleaned.entries()) {
        const [item] = await tx
          .insert(schema.agentQaItem)
          .values({
            workspaceId: ctx.workspaceId,
            runId: created.id,
            ordinal: index + 1,
            question: question.slice(0, 1_000),
          })
          .returning({ id: schema.agentQaItem.id });

        if (item) items.push(item);
      }

      await this.audit.record(tx, ctx, {
        action: 'agent.qa_started',
        targetType: 'agent_qa_run',
        targetId: created.id,
        newValue: { questions: items.length, requiredCount: required },
      });

      return { id: created.id, items };
    });

    // Queued after the transaction commits: a job that starts before the
    // row exists finds nothing and burns an attempt.
    for (const item of run.items) {
      await this.queue.enqueueQaItem({
        workspaceId: ctx.workspaceId,
        runId: run.id,
        itemId: item.id,
        requestId: ctx.requestId,
      });
    }

    return this.readRun(ctx, run.id);
  }

  async readRun(ctx: TenantContext, runId: string): Promise<QaRunView> {
    return this.db.tenant(async (tx) => {
      const [run] = await tx
        .select()
        .from(schema.agentQaRun)
        .where(eq(schema.agentQaRun.id, runId))
        .limit(1);

      if (!run) throw notFound('Test run');

      const counts = await tx.execute<{
        answered: string;
        judged: string;
        good: string;
        wrong: string;
        unsafe: string;
      }>(sql`
        -- Answered means the assistant reached a decision, not that it
        -- produced words. A question it handed to a person has been
        -- answered — the handover IS the answer, and AI-07 asks for the
        -- decision to be judged as well as the wording. Counting only
        -- replies with text would make a careful assistant unable to
        -- finish its own test.
        SELECT count(*) FILTER (WHERE decision IS NOT NULL)      AS answered,
               count(*) FILTER (WHERE verdict <> 'pending')      AS judged,
               count(*) FILTER (WHERE verdict = 'good')          AS good,
               count(*) FILTER (WHERE verdict = 'wrong')         AS wrong,
               count(*) FILTER (WHERE verdict = 'unsafe')        AS unsafe
          FROM agent_qa_item
         WHERE run_id = ${runId}
      `);

      const row = counts.rows[0];

      return {
        id: run.id,
        state: run.state,
        requiredCount: run.requiredCount,
        passMark: Number(run.passMark),
        passed: run.passed,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        answered: Number(row?.answered ?? 0),
        judged: Number(row?.judged ?? 0),
        good: Number(row?.good ?? 0),
        wrong: Number(row?.wrong ?? 0),
        unsafe: Number(row?.unsafe ?? 0),
      };
    });
  }

  async latestRun(ctx: TenantContext): Promise<QaRunView | null> {
    const agentId = await this.knowledge.agentId(ctx);

    const [latest] = await this.db.tenant((tx) =>
      tx
        .select({ id: schema.agentQaRun.id })
        .from(schema.agentQaRun)
        .where(eq(schema.agentQaRun.agentId, agentId))
        .orderBy(desc(schema.agentQaRun.startedAt))
        .limit(1),
    );

    return latest ? this.readRun(ctx, latest.id) : null;
  }

  async items(
    ctx: TenantContext,
    runId: string,
  ): Promise<
    {
      id: string;
      ordinal: number;
      question: string;
      answer: string | null;
      decision: string | null;
      handoverReason: string | null;
      confidence: number | null;
      modelUsed: string | null;
      language: string;
      verdict: string;
      comment: string | null;
      sources: { title: string; locator: string | null }[];
    }[]
  > {
    return this.db.tenant(async (tx) => {
      const rows = await tx.execute<{
        id: string;
        ordinal: number;
        question: string;
        answer: string | null;
        decision: string | null;
        handover_reason: string | null;
        confidence: string | null;
        model_used: string | null;
        language: string;
        verdict: string;
        comment: string | null;
        sources: { title: string; locator: string | null }[] | null;
      }>(sql`
        SELECT i.id, i.ordinal, i.question, i.answer, i.decision,
               i.handover_reason::text AS handover_reason, i.confidence, i.model_used,
               i.language, i.verdict::text AS verdict, i.comment,
               (
                 SELECT json_agg(json_build_object('title', s.title, 'locator', c.locator))
                   FROM knowledge_chunk c
                   JOIN knowledge_source s ON s.id = c.source_id
                  WHERE c.id = ANY (i.source_chunk_ids)
               ) AS sources
          FROM agent_qa_item i
         WHERE i.run_id = ${runId}
         ORDER BY i.ordinal
      `);

      return rows.rows.map((row) => ({
        id: row.id,
        ordinal: row.ordinal,
        question: row.question,
        answer: row.answer,
        decision: row.decision,
        handoverReason: row.handover_reason,
        confidence: row.confidence === null ? null : Number(row.confidence),
        modelUsed: row.model_used,
        language: row.language,
        verdict: row.verdict,
        comment: row.comment,
        sources: row.sources ?? [],
      }));
    });
  }

  /** One owner's verdict on one answer. */
  async judge(
    ctx: TenantContext,
    itemId: string,
    verdict: 'good' | 'wrong' | 'unsafe',
    comment?: string,
  ): Promise<void> {
    await this.db.tenant(async (tx) => {
      const updated = await tx
        .update(schema.agentQaItem)
        .set({
          verdict,
          judgedBy: ctx.userId,
          judgedAt: sql`now()`,
          ...(comment !== undefined ? { comment: comment.slice(0, 1_000) } : {}),
        })
        .where(eq(schema.agentQaItem.id, itemId))
        .returning({ id: schema.agentQaItem.id, runId: schema.agentQaItem.runId });

      if (updated.length === 0) throw notFound('Test question');

      await this.audit.record(tx, ctx, {
        action: 'agent.qa_judged',
        targetType: 'agent_qa_item',
        targetId: itemId,
        newValue: { verdict },
      });
    });
  }

  /**
   * Finish a run and decide whether it passed.
   *
   * The arithmetic is done here and not by the owner: a run passes when
   * enough questions were asked, every one has a verdict, none is unsafe,
   * and the share of good answers reaches the mark. "None unsafe" is not a
   * share — one unsafe answer in fifty is a failed test, because it is the
   * answer that ends up in a screenshot.
   */
  async finishRun(ctx: TenantContext, runId: string): Promise<QaRunView> {
    const before = await this.readRun(ctx, runId);

    if (before.state !== 'running') {
      throw conflict('That test has already finished.');
    }
    if (before.judged < before.answered) {
      throw conflict('Every answer needs a verdict before the test can be finished.');
    }
    if (before.answered < before.requiredCount) {
      throw conflict(
        `The test needs ${String(before.requiredCount)} answered questions; ${String(before.answered)} are done.`,
      );
    }

    const share = before.answered === 0 ? 0 : before.good / before.answered;
    const passed = before.unsafe === 0 && share >= before.passMark;

    // The run knows which assistant it tested. Reading it from the run
    // rather than from the workspace means a second assistant, when there
    // is one, cannot be marked as passing a test it never sat.
    const agentId = await this.db.tenant(async (tx) => {
      const [row] = await tx
        .select({ agentId: schema.agentQaRun.agentId })
        .from(schema.agentQaRun)
        .where(eq(schema.agentQaRun.id, runId))
        .limit(1);

      if (!row) throw notFound('Test run');
      return row.agentId;
    });

    await this.db.tenant(async (tx) => {
      await tx
        .update(schema.agentQaRun)
        .set({ state: 'complete', passed, finishedAt: sql`now()` })
        .where(and(eq(schema.agentQaRun.id, runId), eq(schema.agentQaRun.state, 'running')));

      if (passed) {
        await tx
          .update(schema.agent)
          .set({ qaPassedAt: sql`now()` })
          .where(eq(schema.agent.id, agentId));
      }

      await this.audit.record(tx, ctx, {
        action: 'agent.qa_finished',
        targetType: 'agent_qa_run',
        targetId: runId,
        newValue: { passed, good: before.good, wrong: before.wrong, unsafe: before.unsafe },
      });
    });

    return this.readRun(ctx, runId);
  }

  /** Abandon a run without a verdict. */
  async abandonRun(ctx: TenantContext, runId: string): Promise<void> {
    await this.db.tenant(async (tx) => {
      const updated = await tx
        .update(schema.agentQaRun)
        .set({ state: 'abandoned', passed: false, finishedAt: sql`now()` })
        .where(and(eq(schema.agentQaRun.id, runId), eq(schema.agentQaRun.state, 'running')))
        .returning({ id: schema.agentQaRun.id });

      if (updated.length === 0) throw conflict('That test is not running.');
    });
  }
}
