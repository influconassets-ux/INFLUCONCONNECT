import { createDatabase, schema, withSystem, withTenant } from '@influcon/db';
import { readInboxSettings, reviewTakeover, waitingTooLong } from '@influcon/shared';
import type { HandoverReason, InboxSettings } from '@influcon/shared';
import { and, eq, sql } from 'drizzle-orm';
import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import type pg from 'pg';

/**
 * The inbox sweep (tasks 1.3.2 and 1.3.5).
 *
 * This processor is the answer to the question raised in review: what
 * happens when a staff member takes a conversation over and then becomes
 * unavailable? IN-02 locks the AI out once a human takes over, which is
 * correct while the human is there and a trap when they are not. Without
 * this sweep, a takeover followed by someone closing their laptop leaves
 * the customer waiting on nobody, with the AI forbidden from helping.
 *
 * Every minute it looks at two things:
 *
 *   1. Conversations a person is holding while a customer waits. Past the
 *      workspace's idle window it alerts the team; past the return window
 *      it hands the conversation back to the AI, which starts answering
 *      again. Complaints, safety risks and conversations where the customer
 *      asked for a human are never returned automatically — they escalate
 *      to the owner instead.
 *   2. Conversations nobody is holding where the customer has been waiting
 *      too long (IN-04), which is the AI failing rather than a person.
 *
 * It decides nothing itself. The rules are pure functions in
 * `@influcon/shared`, tested without a clock or a database; this file finds
 * the rows, asks, and writes the answer down.
 *
 * Two operational properties worth keeping:
 *
 *  - The scan is unscoped, because it crosses every tenant, but every
 *    *write* is inside `withTenant` for one workspace. The unscoped read
 *    returns ids and timings only — never a message body or a customer
 *    name — so the one place that sees across tenants sees nothing
 *    sensitive.
 *  - Alerts are inserted with ON CONFLICT DO NOTHING against a partial
 *    unique index. A sweep that runs every minute must not produce sixty
 *    copies of the same alert an hour; a team that has learned to ignore
 *    its alert list is worse off than one with no alerts at all.
 */

export interface InboxSweepDeps {
  readonly pool: pg.Pool;
  readonly logger: Logger;
}

interface Candidate extends Record<string, unknown> {
  readonly workspaceId: string;
  readonly conversationId: string;
  readonly state: string;
  readonly aiEnabled: boolean;
  readonly handoverReason: HandoverReason | null;
  readonly staffLastActivityAt: Date | null;
  readonly awaitingReplySince: Date | null;
  readonly settings: unknown;
}

export interface SweepOutcome {
  readonly examined: number;
  readonly returned: number;
  readonly alerted: number;
}

/**
 * Coerce a driver timestamp to a Date.
 *
 * Returns null for anything unparseable rather than an Invalid Date, which
 * would silently compare false in every window check and make a
 * conversation permanently invisible to the sweep.
 */
function toDate(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

/** How many conversations one pass will touch. Keeps a backlog bounded. */
const BATCH = 500;

export function createInboxSweepProcessor(deps: InboxSweepDeps) {
  const db = createDatabase(deps.pool);

  return async function sweepInbox(_job: Job): Promise<SweepOutcome> {
    const now = new Date();

    // Across every tenant, so it must go through a SECURITY DEFINER
    // function: `conversation` is behind row-level security and a plain
    // unscoped SELECT matches nothing — which is exactly how this sweep
    // silently did nothing the first time it was run. The function returns
    // identifiers, timings and the workspace's settings; no message body,
    // no customer name.
    const candidates = await withSystem(
      db,
      { scope: 'system', reason: 'inbox-sweep', requestId: `sweep-${now.toISOString()}` },
      async (tx) => {
        const result = await tx.execute<Candidate>(
          sql`SELECT workspace_id      AS "workspaceId",
                     conversation_id   AS "conversationId",
                     state,
                     ai_enabled        AS "aiEnabled",
                     handover_reason   AS "handoverReason",
                     staff_last_activity_at AS "staffLastActivityAt",
                     awaiting_reply_since   AS "awaitingReplySince",
                     inbox_settings    AS "settings"
                FROM app_inbox_sweep_candidates(${BATCH})`,
        );
        // tx.execute returns the driver's own representation, in which a
        // timestamptz arrives as a string. The rules in @influcon/shared
        // take Date and stay strict about it, so the conversion belongs
        // here, at the edge, rather than making the pure functions guess.
        return result.rows.map((row) => ({
          ...row,
          staffLastActivityAt: toDate(row.staffLastActivityAt),
          awaitingReplySince: toDate(row.awaitingReplySince),
        }));
      },
    );

    let returned = 0;
    let alerted = 0;

    for (const candidate of candidates) {
      const settings = readInboxSettings(candidate.settings);

      try {
        const result = await applyTo(db, candidate, settings, now, deps.logger);
        returned += result.returned ? 1 : 0;
        alerted += result.alerted;
      } catch (error) {
        // One workspace's bad row must not stop the sweep for everyone
        // else. The job itself does not fail: a retry would re-examine the
        // conversations that were handled correctly.
        deps.logger.error(
          { err: error, conversationId: candidate.conversationId },
          'Inbox sweep failed for one conversation',
        );
      }
    }

    if (returned > 0 || alerted > 0) {
      deps.logger.info({ examined: candidates.length, returned, alerted }, 'Inbox sweep');
    }

    return { examined: candidates.length, returned, alerted };
  };
}

async function applyTo(
  db: ReturnType<typeof createDatabase>,
  candidate: Candidate,
  settings: InboxSettings,
  now: Date,
  logger: Logger,
): Promise<{ returned: boolean; alerted: number }> {
  return withTenant(
    db,
    {
      workspaceId: candidate.workspaceId,
      userId: null,
      // The sweep acts for the business, not for a person. Recording it as
      // 'owner' with a null user is what the audit entry shows: an
      // automatic action, attributable to the system rather than to the
      // staff member whose absence triggered it.
      role: 'owner',
      hasSupportGrant: false,
      requestId: `sweep-${candidate.conversationId}`,
    },
    async (tx) => {
      let alerted = 0;

      const action = reviewTakeover(
        {
          staffHandling: candidate.state === 'staff_handling',
          aiDisabled: candidate.aiEnabled === false,
          handoverReason: candidate.handoverReason,
          staffLastActivityAt: candidate.staffLastActivityAt,
          awaitingReplySince: candidate.awaitingReplySince,
        },
        settings,
        now,
      );

      if (action.kind === 'return-to-ai') {
        // Conditional on the conversation still being held: a staff member
        // who replies in the same second as the sweep must win, or the
        // customer gets an AI reply on top of a human one.
        const released = await tx
          .update(schema.conversation)
          .set({
            state: 'ai_active',
            aiEnabled: true,
            takenOverAt: null,
            takenOverBy: null,
            handoverReason: null,
            returnedToAiAt: sql`now()`,
            returnReason: 'staff_idle',
          })
          .where(
            and(
              eq(schema.conversation.id, candidate.conversationId),
              // Either a person is holding it, or the assistant handed it
              // over and nobody came. Both are released the same way; the
              // second has no holder to lose a race against, but the
              // predicate below still protects the first.
              sql`(${schema.conversation.state} = 'staff_handling' OR ${schema.conversation.aiEnabled} = false)`,
              // Re-check the idleness in SQL rather than comparing the
              // timestamp read during the scan. A staff member who acts in
              // the intervening second sets staff_last_activity_at to now()
              // and fails this predicate, so the human still wins the race —
              // and unlike an equality check it is not defeated by Postgres
              // keeping microseconds where a JavaScript Date keeps
              // milliseconds, which silently disabled the release.
              sql`${schema.conversation.awaitingReplySince} IS NOT NULL`,
              sql`COALESCE(${schema.conversation.staffLastActivityAt}, ${schema.conversation.awaitingReplySince})
                    <= now() - make_interval(mins => ${settings.autoReturnMinutes})`,
            ),
          )
          .returning({ id: schema.conversation.id });

        if (released.length === 0) {
          return { returned: false, alerted: 0 };
        }

        await tx.insert(schema.auditLog).values({
          workspaceId: candidate.workspaceId,
          actorUserId: null,
          actorRole: 'owner',
          action: 'conversation.auto_return',
          targetType: 'conversation',
          targetId: candidate.conversationId,
          oldValue: { state: 'staff_handling', aiEnabled: false },
          newValue: {
            state: 'ai_active',
            aiEnabled: true,
            reason: 'staff_idle',
            idleMinutes: Math.round(action.idleMinutes),
          },
        });

        alerted += await raise(
          tx,
          candidate,
          'returned_to_ai',
          `No staff activity for ${String(Math.round(action.idleMinutes))} minutes; the assistant is answering again.`,
        );

        logger.info(
          { conversationId: candidate.conversationId, idleMinutes: action.idleMinutes },
          'Takeover released back to the AI',
        );

        return { returned: true, alerted };
      }

      if (action.kind === 'alert-staff-idle' || action.kind === 'escalate-to-owner') {
        alerted += await raise(
          tx,
          candidate,
          'staff_idle',
          action.kind === 'escalate-to-owner'
            ? `Held for ${String(Math.round(action.idleMinutes))} minutes and cannot be returned to the assistant automatically — a person must answer.`
            : `No staff activity for ${String(Math.round(action.idleMinutes))} minutes.`,
        );
      }

      // IN-04 applies whether or not anyone is holding the conversation.
      if (waitingTooLong(candidate.awaitingReplySince, settings, now)) {
        alerted += await raise(tx, candidate, 'waiting_too_long');
      }

      return { returned: false, alerted };
    },
  );
}

async function raise(
  tx: Parameters<Parameters<typeof withTenant>[2]>[0],
  candidate: Candidate,
  kind: 'staff_idle' | 'waiting_too_long' | 'returned_to_ai',
  detail?: string,
): Promise<number> {
  const inserted = await tx
    .insert(schema.conversationAlert)
    .values({
      workspaceId: candidate.workspaceId,
      conversationId: candidate.conversationId,
      kind,
      detail: detail ?? null,
    })
    .onConflictDoNothing()
    .returning({ id: schema.conversationAlert.id });

  return inserted.length;
}
