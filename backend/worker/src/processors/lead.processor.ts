import { createDatabase, schema, withTenant, type Database } from '@influcon/db';
import {
  readIntent,
  reviewStageMove,
  scoreLead,
  type IntentReading,
  type LeadScore,
  type LeadSignal,
} from '@influcon/shared';
import { and, asc, eq, ne, sql } from 'drizzle-orm';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import type pg from 'pg';

/**
 * Lead capture and scoring (tasks 1.5.1 and 1.5.3, PRD LD-01 and LD-03).
 *
 * Runs on every inbound customer message, whoever is answering. A
 * conversation a staff member has taken over is still a lead; a workspace
 * with the assistant switched off still has a pipeline. Tying capture to the
 * assistant would mean the businesses most likely to answer by hand — the
 * small ones, the ones this is sold to — get no pipeline at all.
 *
 * What it does, in one short transaction and no model call:
 *
 *   1. reads the customer's own messages on this conversation;
 *   2. asks the rules in @influcon/shared whether that is a lead;
 *   3. creates one if there is none, or rescores the one there is.
 *
 * Two things it deliberately does NOT do.
 *
 * It never moves a lead between stages. Stages are what people decide; a
 * rule that advanced a lead to 'interested' because the customer said
 * "tomorrow" would move cards under the hands of the staff working them.
 * Scoring is advisory and recomputed freely; the stage is theirs.
 *
 * It never writes a contact's name. LD-01 asks for the name to be saved,
 * and the contact record already holds whatever the channel gave us. Having
 * a rule guess a name out of message text — "ok mam", "this is raj speaking"
 * — would overwrite a real name from WhatsApp with a bad guess, and the
 * failure is invisible: nobody checks a name that looks plausible.
 */

export interface LeadJobData {
  readonly workspaceId: string;
  readonly conversationId: string;
  readonly messageId: string;
  readonly requestId: string;
}

export interface LeadDeps {
  readonly pool: pg.Pool;
  readonly logger: Logger;
  /** Overridable in tests; the processor never reads the wall clock itself. */
  readonly now?: () => Date;
}

/** How many of the customer's messages are read back. */
const HISTORY_LIMIT = 50;

export interface CaptureOutcome {
  readonly action: 'created' | 'rescored' | 'unchanged' | 'not_a_lead' | 'no_conversation';
  readonly leadId: string | null;
  readonly score: LeadScore | null;
  readonly reason: string | null;
  /** Said in words for the log, so an operator can see why without a query. */
  readonly because: string;
}

/**
 * The decision and the writes, without the job wrapper.
 *
 * Exported for the same reason answerQuestion is in the reply processor: the
 * tests, and later the backfill that scores a workspace's existing
 * conversations, must run the path a real message runs, not a copy of it.
 */
export async function captureLead(
  db: Database,
  ctx: Parameters<typeof withTenant>[1],
  conversationId: string,
  now: Date,
): Promise<CaptureOutcome> {
  return withTenant(db, ctx, async (tx) => {
    const [conversation] = await tx
      .select({
        id: schema.conversation.id,
        contactId: schema.conversation.contactId,
        channelId: schema.conversation.channelId,
        lastCustomerMessageAt: schema.conversation.lastCustomerMessageAt,
      })
      .from(schema.conversation)
      .where(eq(schema.conversation.id, conversationId))
      .limit(1);

    if (!conversation) {
      // Deleted, or another workspace's — row-level security makes those
      // the same answer, and the same no-op.
      return {
        action: 'no_conversation' as const,
        leadId: null,
        score: null,
        reason: null,
        because: 'No such conversation in this workspace.',
      };
    }

    // Inbound only. Reading the assistant's own messages would score the
    // business's sales patter as customer intent, which is how a pipeline
    // fills with leads nobody actually has.
    const messages = await tx
      .select({ body: schema.message.body })
      .from(schema.message)
      .where(
        and(
          eq(schema.message.conversationId, conversationId),
          eq(schema.message.direction, 'inbound'),
        ),
      )
      .orderBy(asc(schema.message.createdAt))
      .limit(HISTORY_LIMIT);

    const readings: IntentReading[] = messages
      .map((row) => readIntent(row.body ?? ''))
      .filter((reading) => reading.signals.length > 0);

    const [existing] = await tx
      .select({
        id: schema.lead.id,
        stage: schema.lead.stage,
        score: schema.lead.score,
        scoreWeight: schema.lead.scoreWeight,
      })
      .from(schema.lead)
      .where(
        and(
          eq(schema.lead.conversationId, conversationId),
          ne(schema.lead.stage, 'completed'),
          ne(schema.lead.stage, 'lost'),
        ),
      )
      .limit(1);

    const anyLead = readings.some((reading) => reading.isLead);

    if (!anyLead && !existing) {
      return {
        action: 'not_a_lead' as const,
        leadId: null,
        score: null,
        reason: null,
        because: 'Nothing the customer has said asks to buy, book or be called.',
      };
    }

    // An earlier lead was returning before: this is a second ask, which the
    // rules count for.
    const earlier = await tx
      .select({ id: schema.lead.id })
      .from(schema.lead)
      .where(
        and(
          eq(schema.lead.contactId, conversation.contactId),
          existing ? ne(schema.lead.id, existing.id) : sql`true`,
        ),
      )
      .limit(1);

    const scored = scoreLead({
      readings,
      customerMessages: messages.length,
      daysSinceCustomerMessage: wholeDaysSince(conversation.lastCustomerMessageAt, now),
      returning: earlier.length > 0,
    });

    const signals = scored.signals.map(trimSignal);

    if (existing) {
      // Rescoring only. The stage belongs to whoever is working the board;
      // see the note at the top of this file.
      if (existing.score === scored.score && existing.scoreWeight === scored.weight) {
        return {
          action: 'unchanged' as const,
          leadId: existing.id,
          score: scored.score,
          reason: scored.reason,
          because: 'The score has not moved.',
        };
      }

      await tx
        .update(schema.lead)
        .set({
          score: scored.score,
          scoreReason: scored.reason,
          scoreWeight: scored.weight,
          scoredAt: now,
          signals,
          need: strongestNeed(readings) ?? undefined,
        })
        .where(eq(schema.lead.id, existing.id));

      return {
        action: 'rescored' as const,
        leadId: existing.id,
        score: scored.score,
        reason: scored.reason,
        because: `Rescored from ${existing.score ?? 'unscored'} to ${scored.score}.`,
      };
    }

    const [channel] = await tx
      .select({ kind: schema.channel.kind })
      .from(schema.channel)
      .where(eq(schema.channel.id, conversation.channelId))
      .limit(1);

    // Written out rather than built with the query builder because of the
    // conflict target: `lead_open_per_conversation` is a partial unique
    // INDEX, and `ON CONFLICT ON CONSTRAINT <index>` fails at run time with
    // "constraint does not exist". That bug cost an afternoon in 1.4 — twice,
    // on alert_open_per_kind and draft_pending_per_conversation — and 0014
    // carries the warning in its own comment. The predicate must match the
    // index's exactly for Postgres to choose it.
    const created = await tx.execute<{ id: string }>(sql`
      INSERT INTO lead (workspace_id, contact_id, conversation_id, need, source,
                        score, score_reason, score_weight, scored_at, signals,
                        captured_automatically)
      VALUES (${ctx.workspaceId}::uuid, ${conversation.contactId}::uuid,
              ${conversationId}::uuid, ${strongestNeed(readings)},
              ${channel?.kind ?? null}, ${scored.score}::lead_score,
              ${scored.reason}, ${scored.weight}, ${now.toISOString()}::timestamptz,
              ${JSON.stringify(signals)}::jsonb, true)
      ON CONFLICT (conversation_id)
        WHERE conversation_id IS NOT NULL AND stage NOT IN ('completed', 'lost')
      DO NOTHING
      RETURNING id
    `);

    const leadId = created.rows[0]?.id ?? null;
    if (!leadId) {
      // Another worker got there first. At-least-once delivery means this is
      // expected, not an error.
      return {
        action: 'unchanged' as const,
        leadId: null,
        score: scored.score,
        reason: scored.reason,
        because: 'Another run captured this conversation first.',
      };
    }

    // The arrival row. from_stage is null because it came from nowhere, and
    // moved_by is null because no person put it there.
    await tx.insert(schema.leadStageChange).values({
      workspaceId: ctx.workspaceId,
      leadId,
      fromStage: null,
      toStage: 'new',
      movedBy: null,
      reason: scored.reason,
    });

    return {
      action: 'created' as const,
      leadId,
      score: scored.score,
      reason: scored.reason,
      because: scored.reason,
    };
  });
}

/**
 * Whole days between a customer's last message and now.
 *
 * Whole days, not hours, because the rule it feeds is about a lead going
 * stale over a week. Returns null when the conversation has no customer
 * message time, which is honest: unknown is not zero.
 */
function wholeDaysSince(at: Date | null, now: Date): number | null {
  if (!at) return null;
  const ms = now.getTime() - at.getTime();
  if (ms < 0) return 0;
  return Math.floor(ms / 86_400_000);
}

/** The heaviest positive signal's sentence: what this customer wants. */
function strongestNeed(readings: readonly IntentReading[]): string | null {
  for (const reading of readings) {
    const positive = reading.signals.find((signal) => signal.weight > 0);
    if (positive) return positive.quote;
  }
  return null;
}

/**
 * Caps a signal before it is stored.
 *
 * The quote is customer text on its way into a jsonb column that the
 * pipeline board renders. The rules already cap it at 200 characters; this
 * is the second place, because the column has no length check of its own and
 * a board is a bad place to discover that.
 */
function trimSignal(signal: LeadSignal): LeadSignal {
  return {
    kind: signal.kind,
    weight: signal.weight,
    quote: signal.quote.slice(0, 200),
  };
}

export function createLeadProcessor(deps: LeadDeps) {
  const db = createDatabase(deps.pool);
  const clock = deps.now ?? (() => new Date());

  return async function processLead(job: Job<LeadJobData>): Promise<void> {
    const { workspaceId, conversationId, messageId, requestId } = job.data;

    const outcome = await captureLead(
      db,
      { workspaceId, userId: null, role: 'owner', hasSupportGrant: false, requestId },
      conversationId,
      clock(),
    );

    const line = {
      conversationId,
      messageId,
      leadId: outcome.leadId,
      score: outcome.score,
      because: outcome.because,
    };

    if (outcome.action === 'created' || outcome.action === 'rescored') {
      deps.logger.info(line, `Lead ${outcome.action}`);
    } else {
      deps.logger.debug(line, `Lead ${outcome.action}`);
    }
  };
}

/** Re-exported so the stage-move rule has one import site in the worker. */
export { reviewStageMove };
