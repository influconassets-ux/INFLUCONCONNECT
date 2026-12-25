import { Injectable } from '@nestjs/common';

import { schema, sql, type Database } from '@influcon/db';
import { conflict, type TenantContext } from '@influcon/shared';
import { and, desc, eq, inArray } from 'drizzle-orm';

import { AuditService } from '../audit/audit.service';
import { DatabaseService } from '../database/database.service';
import { InboxEventsService } from './inbox-events.service';

/**
 * Staff alerts (task 1.3.5, PRD IN-04).
 *
 * The acceptance test is "urgent, angry and waiting chats alert staff". The
 * design problem is not raising alerts, it is raising them once. A sweep
 * that runs every minute against a conversation nobody has picked up would
 * produce sixty identical alerts an hour, and a team that has learned to
 * ignore its alert list is in a worse position than one that never had any.
 *
 * So there is a partial unique index on (conversation, kind) for open
 * alerts, and every raise is an insert that does nothing on conflict. The
 * database is what makes the alert unique, not a check-then-insert here,
 * because the sweep can run on two workers at once.
 */

export type AlertKind =
  | 'waiting_too_long'
  | 'urgent'
  | 'angry'
  | 'handover_requested'
  | 'staff_idle'
  | 'window_closing'
  | 'returned_to_ai';

export interface AlertView {
  readonly id: string;
  readonly conversationId: string;
  readonly kind: string;
  readonly state: string;
  readonly detail: string | null;
  readonly createdAt: Date;
}

@Injectable()
export class AlertService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly events: InboxEventsService,
  ) {}

  /**
   * Raise an alert, or do nothing if the same one is already open.
   *
   * Takes a transaction so the sweep can raise an alert in the same
   * transaction as the state change that caused it.
   */
  async raise(
    tx: Database,
    workspaceId: string,
    conversationId: string,
    kind: AlertKind,
    detail?: string,
  ): Promise<boolean> {
    const inserted = await tx
      .insert(schema.conversationAlert)
      .values({
        workspaceId,
        conversationId,
        kind,
        detail: detail ?? null,
      })
      .onConflictDoNothing()
      .returning({ id: schema.conversationAlert.id });

    return inserted.length > 0;
  }

  async open(ctx: TenantContext, limit = 50): Promise<AlertView[]> {
    const capped = Math.min(Math.max(limit, 1), 100);

    return this.db.tenant(
      async (tx) =>
        tx
          .select({
            id: schema.conversationAlert.id,
            conversationId: schema.conversationAlert.conversationId,
            kind: schema.conversationAlert.kind,
            state: schema.conversationAlert.state,
            detail: schema.conversationAlert.detail,
            createdAt: schema.conversationAlert.createdAt,
          })
          .from(schema.conversationAlert)
          .where(eq(schema.conversationAlert.state, 'open'))
          .orderBy(desc(schema.conversationAlert.createdAt))
          .limit(capped),
      ctx,
    );
  }

  /** Acknowledge: somebody has seen it. It stops counting as open. */
  async acknowledge(ctx: TenantContext, alertId: string): Promise<AlertView> {
    return this.db.tenant(async (tx) => {
      const [row] = await tx
        .update(schema.conversationAlert)
        .set({
          state: 'acknowledged',
          acknowledgedBy: ctx.userId ?? null,
          acknowledgedAt: sql`now()`,
        })
        .where(
          and(eq(schema.conversationAlert.id, alertId), eq(schema.conversationAlert.state, 'open')),
        )
        .returning({
          id: schema.conversationAlert.id,
          conversationId: schema.conversationAlert.conversationId,
          kind: schema.conversationAlert.kind,
          state: schema.conversationAlert.state,
          detail: schema.conversationAlert.detail,
          createdAt: schema.conversationAlert.createdAt,
        });

      if (!row) throw conflict('This alert is not open');

      await this.audit.record(tx, ctx, {
        action: 'alert.acknowledge',
        targetType: 'conversation_alert',
        targetId: alertId,
        newValue: { kind: row.kind },
      });

      this.events.publish(ctx.workspaceId, { type: 'alert', conversationId: row.conversationId });

      return row;
    }, ctx);
  }

  /**
   * Close out alerts for a conversation that no longer needs them.
   *
   * Called when the thing the alert was about stops being true — somebody
   * replied, the chat was closed — rather than leaving a human to tidy up
   * a list of problems that have already solved themselves.
   */
  async resolveFor(
    tx: Database,
    conversationId: string,
    kinds: readonly AlertKind[],
  ): Promise<void> {
    if (kinds.length === 0) return;

    await tx
      .update(schema.conversationAlert)
      .set({ state: 'resolved', resolvedAt: sql`now()` })
      .where(
        and(
          eq(schema.conversationAlert.conversationId, conversationId),
          eq(schema.conversationAlert.state, 'open'),
          inArray(schema.conversationAlert.kind, [...kinds]),
        ),
      );
  }
}
