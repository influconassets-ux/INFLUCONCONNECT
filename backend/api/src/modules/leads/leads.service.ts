import { Injectable } from '@nestjs/common';

import { schema, sql } from '@influcon/db';
import {
  LEAD_STAGES,
  conflict,
  notFound,
  reviewStageMove,
  validationFailed,
  type LeadScore,
  type LeadSignal,
  type LeadStage,
  type TenantContext,
} from '@influcon/shared';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';

import { AuditService } from '../audit/audit.service';
import { DatabaseService } from '../database/database.service';

/**
 * The pipeline (tasks 1.5.1 and 1.5.2, PRD LD-01 and LD-02).
 *
 * Most of this is unremarkable CRUD over a board. Three things are not.
 *
 * 1. A stage move is reviewed by the shared rules before it is written, and
 *    the refusal is returned in words. The board shows them: a card that
 *    springs back with no explanation teaches people the product is broken.
 *
 * 2. Every move writes a history row in the same transaction as the move
 *    itself. If those could diverge, the duration figures in 1.8 would be
 *    quietly wrong, which is worse than missing — nobody checks a number
 *    that looks plausible.
 *
 * 3. Scores are never set from here. They are computed by the lead
 *    processor from the customer's own words, and a staff member who could
 *    type "hot" over a computed score would be writing an opinion into a
 *    field the whole board reads as evidence. Staff move stages and assign
 *    owners; the rules score.
 */

export interface LeadView {
  readonly id: string;
  readonly stage: LeadStage;
  readonly score: LeadScore | null;
  readonly scoreReason: string | null;
  readonly scoreWeight: number | null;
  readonly signals: readonly LeadSignal[];
  readonly need: string | null;
  readonly source: string | null;
  readonly lostReason: string | null;
  readonly assignedTo: string | null;
  readonly assignedToName: string | null;
  readonly contactId: string;
  readonly contactName: string | null;
  readonly conversationId: string | null;
  readonly capturedAutomatically: boolean;
  readonly stageChangedAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface BoardColumn {
  readonly stage: LeadStage;
  readonly total: number;
  readonly leads: readonly LeadView[];
}

export interface StageChangeView {
  readonly fromStage: LeadStage | null;
  readonly toStage: LeadStage;
  readonly movedBy: string | null;
  readonly movedByName: string | null;
  readonly reason: string | null;
  readonly movedAt: Date;
}

/**
 * How many cards each column returns.
 *
 * A board is read, not paged through. Twenty-five is enough to see the shape
 * of a column and short enough to render; the count beside it is the real
 * total, so nothing is hidden, and a column that needs more than this is a
 * column that needs filtering rather than scrolling.
 */
const COLUMN_LIMIT = 25;

@Injectable()
export class LeadsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  /** The whole board: five columns, each with its count. */
  async board(stageLimit = COLUMN_LIMIT): Promise<BoardColumn[]> {
    return this.db.tenant(async (tx) => {
      const counts = await tx.execute<{ stage: LeadStage; total: string }>(sql`
        SELECT stage, count(*)::text AS total FROM lead GROUP BY stage
      `);
      const totals = new Map(counts.rows.map((row) => [row.stage, Number(row.total)]));

      const columns: BoardColumn[] = [];
      for (const stage of LEAD_STAGES) {
        const rows = await this.readLeads(tx, eq(schema.lead.stage, stage), stageLimit);
        columns.push({ stage, total: totals.get(stage) ?? 0, leads: rows });
      }
      return columns;
    });
  }

  async read(leadId: string): Promise<LeadView> {
    return this.db.tenant(async (tx) => {
      const [lead] = await this.readLeads(tx, eq(schema.lead.id, leadId), 1);
      if (!lead) throw notFound('lead');
      return lead;
    });
  }

  async history(leadId: string): Promise<StageChangeView[]> {
    return this.db.tenant(async (tx) => {
      // The lead is read first so a request for another workspace's lead
      // gets "not found" from the same place as everywhere else, rather
      // than an empty history that reads as "no moves yet".
      const [lead] = await tx
        .select({ id: schema.lead.id })
        .from(schema.lead)
        .where(eq(schema.lead.id, leadId))
        .limit(1);
      if (!lead) throw notFound('lead');

      const rows = await tx.execute<{
        from_stage: LeadStage | null;
        to_stage: LeadStage;
        moved_by: string | null;
        moved_by_name: string | null;
        reason: string | null;
        /**
         * A string, not a Date, however much the column says otherwise.
         *
         * `tx.execute` runs raw SQL and hands back whatever the driver
         * parsed; the query builder's timestamp handling never sees it. So
         * this arrives as Postgres's own text, `2026-12-26 16:16:45.7+00`,
         * which `JSON.stringify` passes through untouched while every other
         * date in this API is serialised as ISO by `Date.toJSON`.
         *
         * That difference reaches the browser. V8 happens to parse the
         * Postgres spelling, but it is not ISO 8601 and Safari rejects it,
         * so on an iPhone every timestamp in a lead's history would quietly
         * render blank — the dashboard's date helpers return '' rather than
         * showing "Invalid Date". Normalised below instead.
         */
        moved_at: string | Date;
      }>(sql`
        SELECT h.from_stage, h.to_stage, h.moved_by, u.name AS moved_by_name,
               h.reason, h.moved_at
          FROM lead_stage_change h
          LEFT JOIN app_user u ON u.id = h.moved_by
         WHERE h.lead_id = ${leadId}::uuid
         ORDER BY h.moved_at ASC
      `);

      return rows.rows.map((row) => ({
        fromStage: row.from_stage,
        toStage: row.to_stage,
        movedBy: row.moved_by,
        movedByName: row.moved_by_name,
        reason: row.reason,
        movedAt: row.moved_at instanceof Date ? row.moved_at : new Date(row.moved_at),
      }));
    });
  }

  /**
   * Moves a lead, or explains why it cannot move.
   *
   * The reason requirement for 'lost' is checked here and again by a
   * constraint in 0014. Both, because this layer can say something useful
   * and the constraint cannot be forgotten.
   */
  async move(
    ctx: TenantContext,
    leadId: string,
    to: LeadStage,
    reason: string | null,
  ): Promise<LeadView> {
    return this.db.tenant(async (tx) => {
      const [current] = await tx
        .select({ id: schema.lead.id, stage: schema.lead.stage })
        .from(schema.lead)
        .where(eq(schema.lead.id, leadId))
        .limit(1);
      if (!current) throw notFound('lead');

      const review = reviewStageMove(current.stage, to);
      if (!review.allowed) {
        throw conflict(review.because);
      }
      if (review.needsReason && !reason) {
        throw validationFailed('Say why this lead was lost, so the pattern can be read later.');
      }

      await tx
        .update(schema.lead)
        .set({
          stage: to,
          stageChangedAt: new Date(),
          // The constraint in 0014 holds both directions: a lost lead has a
          // reason, and a lead that is not lost has none. Clearing it on the
          // way out of 'lost' is what keeps a returning lead from carrying
          // "went with a competitor" into its next conversation.
          lostReason: to === 'lost' ? reason : null,
        })
        .where(eq(schema.lead.id, leadId));

      await tx.insert(schema.leadStageChange).values({
        workspaceId: ctx.workspaceId,
        leadId,
        fromStage: current.stage,
        toStage: to,
        movedBy: ctx.userId,
        reason,
      });

      await this.audit.record(tx, ctx, {
        action: 'lead.moved',
        targetType: 'lead',
        targetId: leadId,
        oldValue: { stage: current.stage },
        newValue: { stage: to, reason },
      });

      const [moved] = await this.readLeads(tx, eq(schema.lead.id, leadId), 1);
      if (!moved) throw notFound('lead');
      return moved;
    });
  }

  /** Gives a lead to a member of staff, or takes it back to unassigned. */
  async assign(ctx: TenantContext, leadId: string, userId: string | null): Promise<LeadView> {
    return this.db.tenant(async (tx) => {
      const [current] = await tx
        .select({ id: schema.lead.id, assignedTo: schema.lead.assignedTo })
        .from(schema.lead)
        .where(eq(schema.lead.id, leadId))
        .limit(1);
      if (!current) throw notFound('lead');

      if (userId) {
        // Row-level security already confines this to the workspace; the
        // read is here so assigning to a stranger's id answers "no such
        // person" rather than succeeding against a null join. Deactivated
        // staff are excluded: a lead parked on somebody who has left the
        // business is a lead nobody is working.
        const [assignee] = await tx
          .select({ id: schema.appUser.id })
          .from(schema.appUser)
          .where(and(eq(schema.appUser.id, userId), isNull(schema.appUser.deactivatedAt)))
          .limit(1);
        if (!assignee) throw notFound('user');
      }

      await tx.update(schema.lead).set({ assignedTo: userId }).where(eq(schema.lead.id, leadId));

      await this.audit.record(tx, ctx, {
        action: 'lead.assigned',
        targetType: 'lead',
        targetId: leadId,
        oldValue: { assignedTo: current.assignedTo },
        newValue: { assignedTo: userId },
      });

      const [updated] = await this.readLeads(tx, eq(schema.lead.id, leadId), 1);
      if (!updated) throw notFound('lead');
      return updated;
    });
  }

  /**
   * Creates a lead by hand.
   *
   * Capture handles the conversations; this is for the walk-in and the
   * phone call, which is most of a small business's work and none of its
   * chat history. Recorded with captured_automatically false and the author
   * on the row, so the board can tell the two apart.
   */
  async create(
    ctx: TenantContext,
    input: { contactId: string; need: string | null; source: string | null },
  ): Promise<LeadView> {
    return this.db.tenant(async (tx) => {
      const [contact] = await tx
        .select({ id: schema.contact.id })
        .from(schema.contact)
        .where(eq(schema.contact.id, input.contactId))
        .limit(1);
      if (!contact) throw notFound('contact');

      const [created] = await tx
        .insert(schema.lead)
        .values({
          workspaceId: ctx.workspaceId,
          contactId: input.contactId,
          conversationId: null,
          need: input.need,
          source: input.source ?? 'manual',
          capturedBy: ctx.userId,
          capturedAutomatically: false,
        })
        .returning({ id: schema.lead.id });

      if (!created) throw conflict('That lead could not be created.');

      await tx.insert(schema.leadStageChange).values({
        workspaceId: ctx.workspaceId,
        leadId: created.id,
        fromStage: null,
        toStage: 'new',
        movedBy: ctx.userId,
        reason: null,
      });

      await this.audit.record(tx, ctx, {
        action: 'lead.created',
        targetType: 'lead',
        targetId: created.id,
        newValue: { contactId: input.contactId, need: input.need },
      });

      const [lead] = await this.readLeads(tx, eq(schema.lead.id, created.id), 1);
      if (!lead) throw notFound('lead');
      return lead;
    });
  }

  /**
   * One shape for a lead, read in one place.
   *
   * Written as SQL because of the joins for the contact's name and the
   * assignee's, which the board shows on every card and which would
   * otherwise be a query per row.
   */
  private async readLeads(
    tx: Parameters<Parameters<DatabaseService['tenant']>[0]>[0],
    where: ReturnType<typeof eq>,
    limit: number,
  ): Promise<LeadView[]> {
    const rows = await tx
      .select({
        id: schema.lead.id,
        stage: schema.lead.stage,
        score: schema.lead.score,
        scoreReason: schema.lead.scoreReason,
        scoreWeight: schema.lead.scoreWeight,
        signals: schema.lead.signals,
        need: schema.lead.need,
        source: schema.lead.source,
        lostReason: schema.lead.lostReason,
        assignedTo: schema.lead.assignedTo,
        contactId: schema.lead.contactId,
        conversationId: schema.lead.conversationId,
        capturedAutomatically: schema.lead.capturedAutomatically,
        stageChangedAt: schema.lead.stageChangedAt,
        createdAt: schema.lead.createdAt,
        updatedAt: schema.lead.updatedAt,
        contactName: schema.contact.name,
      })
      .from(schema.lead)
      .leftJoin(schema.contact, eq(schema.contact.id, schema.lead.contactId))
      .where(where)
      .orderBy(desc(schema.lead.updatedAt))
      .limit(limit);

    const assigneeIds = [...new Set(rows.map((row) => row.assignedTo).filter(isId))];
    const names = new Map<string, string | null>();
    if (assigneeIds.length > 0) {
      const people = await tx
        .select({ id: schema.appUser.id, name: schema.appUser.name })
        .from(schema.appUser)
        .where(inArray(schema.appUser.id, assigneeIds));
      for (const person of people) names.set(person.id, person.name);
    }

    return rows.map((row) => ({
      id: row.id,
      stage: row.stage,
      score: row.score,
      scoreReason: row.scoreReason,
      scoreWeight: row.scoreWeight,
      signals: asSignals(row.signals),
      need: row.need,
      source: row.source,
      lostReason: row.lostReason,
      assignedTo: row.assignedTo,
      assignedToName: row.assignedTo ? (names.get(row.assignedTo) ?? null) : null,
      contactId: row.contactId,
      contactName: row.contactName,
      conversationId: row.conversationId,
      capturedAutomatically: row.capturedAutomatically,
      stageChangedAt: row.stageChangedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  }
}

function isId(value: string | null): value is string {
  return typeof value === 'string';
}

/**
 * Reads the signals column defensively.
 *
 * It is jsonb with only an "is an array" check on it, so the shape is not
 * guaranteed by the database. Anything that does not look like a signal is
 * dropped rather than rendered: a board is not the place to find out that a
 * migration wrote a different shape.
 */
function asSignals(value: unknown): LeadSignal[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const record = entry as Record<string, unknown>;
    if (typeof record['kind'] !== 'string' || typeof record['quote'] !== 'string') return [];
    return [
      {
        kind: record['kind'] as LeadSignal['kind'],
        weight: typeof record['weight'] === 'number' ? record['weight'] : 0,
        quote: record['quote'].slice(0, 200),
      },
    ];
  });
}
