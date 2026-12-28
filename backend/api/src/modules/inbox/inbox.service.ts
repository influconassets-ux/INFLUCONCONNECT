import { Injectable, Logger } from '@nestjs/common';

import { schema, sql, type Database } from '@influcon/db';
import {
  conflict,
  forbidden,
  isSensitive,
  notFound,
  readInboxSettings,
  validationFailed,
  type HandoverReason,
  type InboxSettings,
  type TenantContext,
} from '@influcon/shared';
import { and, asc, desc, eq, isNull, lt, or, sql as raw } from 'drizzle-orm';

import { AuditService } from '../audit/audit.service';
import { DatabaseService } from '../database/database.service';
import { InboxEventsService } from './inbox-events.service';

/**
 * The team inbox (tasks 1.3.1, 1.3.2, 1.3.4).
 *
 * Two rules live here, and both have a second enforcement behind them:
 *
 *  - IN-02, the AI is silent once a staff member takes over. Enforced in
 *    the sending transaction by re-reading `ai_enabled`, and again by a
 *    database trigger, so a job queued before the takeover cannot land
 *    after it.
 *  - A takeover is held, not owned. It ends on a hand-back, or when the
 *    holder goes idle while a customer waits. Without that second path a
 *    staff member who takes over and then goes home leaves the customer
 *    with nobody answering and the AI locked out — the takeover becomes
 *    silence. The sweep in the worker applies it; the rules are in
 *    `@influcon/shared`.
 *
 * Staff visibility: a staff member sees unassigned conversations and their
 * own. They do not see a conversation assigned to a colleague. That is
 * narrower than "everything in the workspace" and wider than "only mine" —
 * the first makes the permission meaningless, the second makes an inbox
 * nobody can pick work out of. Owners see everything.
 */

export interface ConversationSummaryView {
  readonly id: string;
  readonly contactName: string | null;
  readonly channelKind: string;
  readonly state: string;
  readonly aiEnabled: boolean;
  readonly assignedTo: string | null;
  readonly takenOverBy: string | null;
  readonly handoverReason: string | null;
  /** True when only a person may release this takeover. */
  readonly releaseNeedsPerson: boolean;
  readonly lastMessageAt: Date | null;
  readonly lastCustomerMessageAt: Date | null;
  readonly awaitingReplySince: Date | null;
  readonly summary: string | null;
  /**
   * The last thing said, for the queue line.
   *
   * Separate from `summary` because they answer different questions. The
   * summary is a briefing for somebody about to take a conversation over:
   * how many messages, how it opened, what was last asked. The queue line
   * is a glance across twenty rows deciding which one to open, and for
   * that the only useful thing is the last thing said — which is what
   * every messaging app a salon owner already uses puts there.
   *
   * Showing the summary in both places was worse than showing it in
   * neither: the list filled with sentences that read alike at a glance
   * ("3 recent messages, 2 from the customer...") and the panel repeated
   * what the row above it had just said.
   */
  readonly preview: string | null;
  /** Whether the previewed message came from the customer or from us. */
  readonly previewFromCustomer: boolean;
  readonly openAlerts: number;
  readonly hasPendingDraft: boolean;
}

export interface TranscriptMessage {
  readonly id: string;
  readonly direction: string;
  readonly kind: string;
  readonly body: string | null;
  readonly deliveryStatus: string;
  readonly confidence: number | null;
  readonly modelUsed: string | null;
  readonly approvedBy: string | null;
  readonly createdAt: Date;
}

export interface NoteView {
  readonly id: string;
  readonly authorId: string | null;
  readonly body: string;
  readonly createdAt: Date;
}

export interface ListFilters {
  readonly state?: 'ai_active' | 'draft_waiting' | 'staff_handling' | 'closed';
  readonly assignedToMe?: boolean;
  readonly unassigned?: boolean;
  readonly waiting?: boolean;
  readonly limit: number;
  readonly before?: Date;
}

const MAX_PAGE = 100;
const MAX_TRANSCRIPT = 200;

/**
 * The last message in a conversation, for the queue line.
 *
 * Two scalar subqueries rather than one lateral join: it matches the two
 * already in these selects, and both ride the same
 * (conversation_id, created_at) index the transcript reads.
 *
 * Clipped in SQL rather than in the browser. A queue line shows two lines
 * of text, so sending two thousand characters to discard all but eighty of
 * them is waste on every row of every poll, and the list polls.
 */
const PREVIEW_BODY = raw<string | null>`(
  SELECT left(m.body, 160) FROM message m
   WHERE m.conversation_id = ${schema.conversation.id}
     AND m.body IS NOT NULL AND m.body <> ''
   ORDER BY m.created_at DESC
   LIMIT 1
)`;

/** Whether that message came from the customer, so the line can say so. */
const PREVIEW_FROM_CUSTOMER = raw<boolean>`COALESCE((
  SELECT m.direction = 'inbound' FROM message m
   WHERE m.conversation_id = ${schema.conversation.id}
     AND m.body IS NOT NULL AND m.body <> ''
   ORDER BY m.created_at DESC
   LIMIT 1
), false)`;

@Injectable()
export class InboxService {
  private readonly logger = new Logger(InboxService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly events: InboxEventsService,
  ) {}

  // --- Reading ---------------------------------------------------------------

  /** The conversation list (task 1.3.1). Every channel, one list. */
  async list(ctx: TenantContext, filters: ListFilters): Promise<ConversationSummaryView[]> {
    const limit = Math.min(Math.max(filters.limit, 1), MAX_PAGE);

    return this.db.tenant(async (tx) => {
      const conditions = [this.visibilityCondition(ctx)];

      if (filters.state) {
        conditions.push(eq(schema.conversation.state, filters.state));
      } else {
        // The default list is work, not history.
        conditions.push(raw`${schema.conversation.state} <> 'closed'`);
      }
      if (filters.assignedToMe && ctx.userId) {
        conditions.push(eq(schema.conversation.assignedTo, ctx.userId));
      }
      if (filters.unassigned) {
        conditions.push(isNull(schema.conversation.assignedTo));
      }
      if (filters.waiting) {
        conditions.push(raw`${schema.conversation.awaitingReplySince} IS NOT NULL`);
      }
      if (filters.before) {
        conditions.push(lt(schema.conversation.lastMessageAt, filters.before));
      }

      const rows = await tx
        .select({
          id: schema.conversation.id,
          contactName: schema.contact.name,
          channelKind: schema.channel.kind,
          state: schema.conversation.state,
          aiEnabled: schema.conversation.aiEnabled,
          assignedTo: schema.conversation.assignedTo,
          takenOverBy: schema.conversation.takenOverBy,
          handoverReason: schema.conversation.handoverReason,
          lastMessageAt: schema.conversation.lastMessageAt,
          lastCustomerMessageAt: schema.conversation.lastCustomerMessageAt,
          awaitingReplySince: schema.conversation.awaitingReplySince,
          summary: schema.conversation.summary,
          preview: PREVIEW_BODY,
          previewFromCustomer: PREVIEW_FROM_CUSTOMER,
          openAlerts: raw<number>`(
            SELECT count(*)::int FROM conversation_alert a
             WHERE a.conversation_id = ${schema.conversation.id} AND a.state = 'open'
          )`,
          hasPendingDraft: raw<boolean>`EXISTS (
            SELECT 1 FROM draft_reply d
             WHERE d.conversation_id = ${schema.conversation.id} AND d.state = 'pending'
          )`,
        })
        .from(schema.conversation)
        .innerJoin(schema.contact, eq(schema.contact.id, schema.conversation.contactId))
        .innerJoin(schema.channel, eq(schema.channel.id, schema.conversation.channelId))
        .where(and(...conditions))
        // Waiting customers first, then most recent. A list ordered purely
        // by time buries the person who has been waiting longest.
        .orderBy(
          raw`${schema.conversation.awaitingReplySince} ASC NULLS LAST`,
          desc(schema.conversation.lastMessageAt),
        )
        .limit(limit);

      return rows.map((row) => ({
        ...row,
        releaseNeedsPerson: isSensitive(row.handoverReason),
      }));
    }, ctx);
  }

  /** The transcript for one conversation. */
  async transcript(
    ctx: TenantContext,
    conversationId: string,
    limit = 50,
  ): Promise<TranscriptMessage[]> {
    const capped = Math.min(Math.max(limit, 1), MAX_TRANSCRIPT);

    return this.db.tenant(async (tx) => {
      await this.loadVisible(tx, ctx, conversationId);

      const rows = await tx
        .select({
          id: schema.message.id,
          direction: schema.message.direction,
          kind: schema.message.kind,
          body: schema.message.body,
          deliveryStatus: schema.message.deliveryStatus,
          confidence: schema.message.confidence,
          modelUsed: schema.message.modelUsed,
          approvedBy: schema.message.approvedBy,
          createdAt: schema.message.createdAt,
        })
        .from(schema.message)
        .where(eq(schema.message.conversationId, conversationId))
        .orderBy(desc(schema.message.createdAt))
        .limit(capped);

      return rows
        .map((row) => ({
          ...row,
          confidence: row.confidence === null ? null : Number(row.confidence),
        }))
        .reverse();
    }, ctx);
  }

  async notes(ctx: TenantContext, conversationId: string): Promise<NoteView[]> {
    return this.db.tenant(async (tx) => {
      await this.loadVisible(tx, ctx, conversationId);

      return tx
        .select({
          id: schema.conversationNote.id,
          authorId: schema.conversationNote.authorId,
          body: schema.conversationNote.body,
          createdAt: schema.conversationNote.createdAt,
        })
        .from(schema.conversationNote)
        .where(eq(schema.conversationNote.conversationId, conversationId))
        .orderBy(asc(schema.conversationNote.createdAt))
        .limit(200);
    }, ctx);
  }

  // --- Takeover and hand-back (task 1.3.2) -----------------------------------

  /**
   * Take a conversation over. From this moment the AI may not send on it.
   *
   * Conditional on the current state inside the transaction, so two staff
   * members clicking at the same moment produce one holder and one clear
   * error, not a conversation with two owners.
   */
  async takeOver(
    ctx: TenantContext,
    conversationId: string,
    reason: HandoverReason = 'staff_initiated',
  ): Promise<ConversationSummaryView> {
    if (!ctx.userId) {
      throw forbidden('Only a signed-in person can take over a conversation');
    }
    const userId = ctx.userId;

    await this.db.tenant(async (tx) => {
      const current = await this.loadVisible(tx, ctx, conversationId);

      if (current.state === 'closed') {
        throw conflict('This conversation is closed; reopen it before taking it over');
      }
      if (current.state === 'staff_handling') {
        throw current.takenOverBy === userId
          ? conflict('You are already handling this conversation')
          : conflict('Another staff member is handling this conversation');
      }

      const updated = await tx
        .update(schema.conversation)
        .set({
          state: 'staff_handling',
          aiEnabled: false,
          takenOverAt: sql`now()`,
          takenOverBy: userId,
          handoverReason: reason,
          staffLastActivityAt: sql`now()`,
          returnedToAiAt: null,
          returnReason: null,
          handoverCount: sql`${schema.conversation.handoverCount} + 1`,
          // Taking over is also claiming the work. Leaving it unassigned
          // would hide it from the "mine" filter the person is about to use.
          assignedTo: current.assignedTo ?? userId,
        })
        .where(
          and(
            eq(schema.conversation.id, conversationId),
            // The guard against the race: only an unheld conversation can
            // be taken over, decided by the database, not by the read above.
            raw`${schema.conversation.state} <> 'staff_handling'`,
          ),
        )
        .returning({ id: schema.conversation.id });

      if (updated.length === 0) {
        throw conflict('Another staff member took this conversation first');
      }

      await this.supersedePendingDrafts(tx, conversationId);

      await this.audit.record(tx, ctx, {
        action: 'conversation.takeover',
        targetType: 'conversation',
        targetId: conversationId,
        oldValue: { state: current.state, aiEnabled: current.aiEnabled },
        newValue: { state: 'staff_handling', aiEnabled: false, reason },
      });
    }, ctx);

    this.events.publish(ctx.workspaceId, { type: 'takeover', conversationId });
    return this.readOne(ctx, conversationId);
  }

  /**
   * Hand the conversation back to the AI.
   *
   * The answer to "what if the staff member becomes unavailable?" — the
   * person clicks this when they step away, and if they forget, the sweep
   * does it for them. Both paths land here.
   */
  async handBack(
    ctx: TenantContext,
    conversationId: string,
    reason: 'staff_handback' | 'owner_override' = 'staff_handback',
  ): Promise<ConversationSummaryView> {
    await this.db.tenant(async (tx) => {
      const current = await this.loadVisible(tx, ctx, conversationId);

      /*
       * Two different things end with the assistant silent, and both have
       * to be undoable here.
       *
       * A staff member took it over: state is 'staff_handling', somebody
       * holds it, and releasing it is this method's original job.
       *
       * Or the assistant paused itself — it found no approved content, or
       * the reply quoted a figure nobody approved. That sets ai_enabled to
       * false and raises an alert, and it cannot also set 'staff_handling',
       * because conversation_takeover_shape refuses that without a real
       * takeover (see migration 0022).
       *
       * Only the first case was handled, so the second had no way back.
       * The owner would add the missing page, and the assistant would stay
       * silent in that conversation for ever: handback refused it as "not
       * held by a staff member", the idle sweep only looks at takeovers,
       * and the one remaining path to ai_enabled = true was closing the
       * conversation — throwing away the thread to get the assistant back.
       *
       * Nobody would guess that. It presents as the assistant being broken.
       */
      const heldByPerson = current.state === 'staff_handling';
      const pausedItself = !heldByPerson && !current.aiEnabled;

      if (!heldByPerson && !pausedItself) {
        throw conflict('The assistant is already answering this conversation');
      }

      // An owner may release anyone's takeover; a staff member may release
      // only their own. Releasing a colleague's conversation without being
      // able to see it would be invisible interference. A conversation the
      // assistant paused is held by nobody, so there is nobody to protect.
      if (heldByPerson) {
        const ownsIt = current.takenOverBy === ctx.userId;
        if (!ownsIt && ctx.role !== 'owner') {
          throw forbidden(
            'Only the staff member holding this conversation, or an owner, can release it',
          );
        }
        await this.releaseToAi(tx, ctx, conversationId, ownsIt ? reason : 'owner_override');
      } else {
        await this.releaseToAi(tx, ctx, conversationId, reason, {
          state: current.state,
          aiEnabled: current.aiEnabled,
        });
      }

      /*
       * The alert that asked for a person is answered by this. Leaving it
       * open would keep a red mark on a conversation nobody needs to look
       * at, and the next real handover would find an alert already open
       * and be swallowed by the one-per-kind conflict rule.
       */
      await tx
        .update(schema.conversationAlert)
        .set({ state: 'resolved', resolvedAt: sql`now()` })
        .where(
          and(
            eq(schema.conversationAlert.conversationId, conversationId),
            eq(schema.conversationAlert.kind, 'handover_requested'),
            eq(schema.conversationAlert.state, 'open'),
          ),
        );
    }, ctx);

    this.events.publish(ctx.workspaceId, { type: 'handback', conversationId });
    return this.readOne(ctx, conversationId);
  }

  /**
   * The write half of a hand-back, shared with the worker's sweep.
   *
   * Exported through the service rather than duplicated, so an automatic
   * release and a manual one leave the database in exactly the same shape.
   */
  async releaseToAi(
    tx: Database,
    ctx: TenantContext,
    conversationId: string,
    reason: 'staff_handback' | 'staff_idle' | 'staff_unavailable' | 'owner_override',
    /**
     * Where it is coming from, for the audit line.
     *
     * A release used to only ever follow a takeover, so the old value
     * could be written as a constant. It can now also follow the
     * assistant pausing itself, which is a different state, and an audit
     * log that records a state the row was never in is worse than one
     * that records nothing.
     */
    previous: { state: string; aiEnabled: boolean } = { state: 'staff_handling', aiEnabled: false },
  ): Promise<void> {
    await tx
      .update(schema.conversation)
      .set({
        state: 'ai_active',
        aiEnabled: true,
        takenOverAt: null,
        takenOverBy: null,
        handoverReason: null,
        returnedToAiAt: sql`now()`,
        returnReason: reason,
      })
      .where(eq(schema.conversation.id, conversationId));

    await this.audit.record(tx, ctx, {
      action: reason === 'staff_handback' ? 'conversation.handback' : 'conversation.auto_return',
      targetType: 'conversation',
      targetId: conversationId,
      oldValue: previous,
      newValue: { state: 'ai_active', aiEnabled: true, reason },
    });
  }

  // --- Assignment, notes, closing (task 1.3.4) -------------------------------

  async assign(
    ctx: TenantContext,
    conversationId: string,
    assigneeId: string | null,
  ): Promise<ConversationSummaryView> {
    await this.db.tenant(async (tx) => {
      const current = await this.loadVisible(tx, ctx, conversationId);

      if (assigneeId) {
        const [assignee] = await tx
          .select({ id: schema.appUser.id })
          .from(schema.appUser)
          .where(and(eq(schema.appUser.id, assigneeId), isNull(schema.appUser.deactivatedAt)))
          .limit(1);

        // RLS already scoped this to the workspace, so an absent row means
        // "not a usable colleague" without saying which reason applies.
        if (!assignee) throw notFound('Staff member');
      }

      await tx
        .update(schema.conversation)
        .set({ assignedTo: assigneeId, staffLastActivityAt: sql`now()` })
        .where(eq(schema.conversation.id, conversationId));

      await this.audit.record(tx, ctx, {
        action: 'conversation.assign',
        targetType: 'conversation',
        targetId: conversationId,
        oldValue: { assignedTo: current.assignedTo },
        newValue: { assignedTo: assigneeId },
      });
    }, ctx);

    this.events.publish(ctx.workspaceId, { type: 'assigned', conversationId });
    return this.readOne(ctx, conversationId);
  }

  async addNote(ctx: TenantContext, conversationId: string, body: string): Promise<NoteView> {
    const text = body.trim();
    if (!text) throw validationFailed('A note needs some text');
    if (text.length > 2_000) throw validationFailed('A note may be at most 2000 characters');

    return this.db.tenant(async (tx) => {
      await this.loadVisible(tx, ctx, conversationId);

      const [note] = await tx
        .insert(schema.conversationNote)
        .values({
          workspaceId: ctx.workspaceId,
          conversationId,
          authorId: ctx.userId ?? null,
          body: text,
        })
        .returning({
          id: schema.conversationNote.id,
          authorId: schema.conversationNote.authorId,
          body: schema.conversationNote.body,
          createdAt: schema.conversationNote.createdAt,
        });

      if (!note) throw new Error('Note insert returned no row');

      // Writing a note is attending to the conversation: it should hold off
      // the idle sweep exactly as a reply does.
      await tx
        .update(schema.conversation)
        .set({ staffLastActivityAt: sql`now()` })
        .where(eq(schema.conversation.id, conversationId));

      await this.audit.record(tx, ctx, {
        action: 'conversation.note',
        targetType: 'conversation',
        targetId: conversationId,
        // The note's text is not copied here: it already lives in a
        // tenant-scoped table, and the audit log is read by operators.
        newValue: { noteId: note.id },
      });

      return note;
    }, ctx);
  }

  /** Close a conversation. A held one is released first, or the shape check refuses it. */
  async close(ctx: TenantContext, conversationId: string): Promise<ConversationSummaryView> {
    await this.db.tenant(async (tx) => {
      const current = await this.loadVisible(tx, ctx, conversationId);
      if (current.state === 'closed') return;

      await this.supersedePendingDrafts(tx, conversationId);

      await tx
        .update(schema.conversation)
        .set({
          state: 'closed',
          closedAt: sql`now()`,
          // A closed conversation is held by nobody. The database refuses
          // the combination outright, which is the point of the constraint.
          takenOverAt: null,
          takenOverBy: null,
          handoverReason: null,
          aiEnabled: true,
          awaitingReplySince: null,
        })
        .where(eq(schema.conversation.id, conversationId));

      // Alerts about a closed conversation are noise.
      await tx
        .update(schema.conversationAlert)
        .set({ state: 'resolved', resolvedAt: sql`now()` })
        .where(
          and(
            eq(schema.conversationAlert.conversationId, conversationId),
            eq(schema.conversationAlert.state, 'open'),
          ),
        );

      await this.audit.record(tx, ctx, {
        action: 'conversation.close',
        targetType: 'conversation',
        targetId: conversationId,
        oldValue: { state: current.state },
        newValue: { state: 'closed' },
      });
    }, ctx);

    this.events.publish(ctx.workspaceId, { type: 'closed', conversationId });
    return this.readOne(ctx, conversationId);
  }

  /**
   * A plain-language summary of the conversation (task 1.3.4).
   *
   * Composed from the transcript, deliberately without a model: the AI
   * agent arrives in 1.4, and a summary that is honest about being
   * mechanical is better than one that sounds written and is wrong. When
   * 1.4 lands it writes the same two columns and this becomes the fallback.
   */
  async refreshSummary(ctx: TenantContext, conversationId: string): Promise<string> {
    return this.db.tenant(async (tx) => {
      await this.loadVisible(tx, ctx, conversationId);

      const recent = await tx
        .select({
          direction: schema.message.direction,
          body: schema.message.body,
          createdAt: schema.message.createdAt,
        })
        .from(schema.message)
        .where(eq(schema.message.conversationId, conversationId))
        .orderBy(desc(schema.message.createdAt))
        .limit(20);

      const inbound = recent.filter((m) => m.direction === 'inbound');
      const first = inbound.at(-1)?.body?.trim();
      const last = inbound[0]?.body?.trim();

      const parts = [
        `${plural(recent.length, 'message')}, ${String(inbound.length)} from the customer.`,
        first ? `Opened with: "${clip(first, 160)}"` : null,
        last && last !== first ? `Last asked: "${clip(last, 160)}"` : null,
      ].filter((part): part is string => part !== null);

      const summary = clip(parts.join(' '), 2_000);

      await tx
        .update(schema.conversation)
        .set({ summary, summaryAt: sql`now()` })
        .where(eq(schema.conversation.id, conversationId));

      return summary;
    }, ctx);
  }

  // --- Settings ---------------------------------------------------------------

  async settings(ctx: TenantContext): Promise<InboxSettings> {
    return this.db.tenant(async (tx) => {
      const [row] = await tx
        .select({ settings: schema.workspace.inboxSettings })
        .from(schema.workspace)
        .where(eq(schema.workspace.id, ctx.workspaceId))
        .limit(1);

      return readInboxSettings(row?.settings);
    }, ctx);
  }

  async updateSettings(ctx: TenantContext, next: InboxSettings): Promise<InboxSettings> {
    // Normalising before the write means the invariant the database checks
    // is already true, so the caller gets a clear error from validation
    // rather than a constraint violation.
    const settings = readInboxSettings(next);

    return this.db.tenant(async (tx) => {
      const before = await tx
        .select({ settings: schema.workspace.inboxSettings })
        .from(schema.workspace)
        .where(eq(schema.workspace.id, ctx.workspaceId))
        .limit(1);

      await tx
        .update(schema.workspace)
        .set({ inboxSettings: settings })
        .where(eq(schema.workspace.id, ctx.workspaceId));

      await this.audit.record(tx, ctx, {
        action: 'inbox.settings',
        targetType: 'workspace',
        targetId: ctx.workspaceId,
        oldValue: readInboxSettings(before[0]?.settings) as unknown as Record<string, unknown>,
        newValue: settings as unknown as Record<string, unknown>,
      });

      return settings;
    }, ctx);
  }

  // --- Helpers ----------------------------------------------------------------

  /**
   * The staff visibility rule, as a SQL condition.
   *
   * Applied in addition to row-level security, never instead of it: RLS
   * decides which workspace, this decides which of that workspace's
   * conversations a staff member may work on.
   */
  private visibilityCondition(ctx: TenantContext) {
    if (ctx.role !== 'staff' || !ctx.userId) {
      return raw`true`;
    }

    return or(
      isNull(schema.conversation.assignedTo),
      eq(schema.conversation.assignedTo, ctx.userId),
    );
  }

  private async loadVisible(tx: Database, ctx: TenantContext, conversationId: string) {
    const [row] = await tx
      .select({
        id: schema.conversation.id,
        state: schema.conversation.state,
        aiEnabled: schema.conversation.aiEnabled,
        assignedTo: schema.conversation.assignedTo,
        takenOverBy: schema.conversation.takenOverBy,
        handoverReason: schema.conversation.handoverReason,
      })
      .from(schema.conversation)
      .where(and(eq(schema.conversation.id, conversationId), this.visibilityCondition(ctx)))
      .limit(1);

    // Same answer for "does not exist", "another workspace" and "assigned
    // to a colleague". Distinguishing them would leak the existence of
    // conversations the caller may not see.
    if (!row) throw notFound('Conversation');
    return row;
  }

  private async supersedePendingDrafts(tx: Database, conversationId: string): Promise<void> {
    await tx
      .update(schema.draftReply)
      .set({ state: 'superseded', decidedAt: sql`now()` })
      .where(
        and(
          eq(schema.draftReply.conversationId, conversationId),
          eq(schema.draftReply.state, 'pending'),
        ),
      );
  }

  private async readOne(
    ctx: TenantContext,
    conversationId: string,
  ): Promise<ConversationSummaryView> {
    return this.db.tenant(async (tx) => {
      const [row] = await tx
        .select({
          id: schema.conversation.id,
          contactName: schema.contact.name,
          channelKind: schema.channel.kind,
          state: schema.conversation.state,
          aiEnabled: schema.conversation.aiEnabled,
          assignedTo: schema.conversation.assignedTo,
          takenOverBy: schema.conversation.takenOverBy,
          handoverReason: schema.conversation.handoverReason,
          lastMessageAt: schema.conversation.lastMessageAt,
          lastCustomerMessageAt: schema.conversation.lastCustomerMessageAt,
          awaitingReplySince: schema.conversation.awaitingReplySince,
          summary: schema.conversation.summary,
          preview: PREVIEW_BODY,
          previewFromCustomer: PREVIEW_FROM_CUSTOMER,
          openAlerts: raw<number>`(
            SELECT count(*)::int FROM conversation_alert a
             WHERE a.conversation_id = ${schema.conversation.id} AND a.state = 'open'
          )`,
          hasPendingDraft: raw<boolean>`EXISTS (
            SELECT 1 FROM draft_reply d
             WHERE d.conversation_id = ${schema.conversation.id} AND d.state = 'pending'
          )`,
        })
        .from(schema.conversation)
        .innerJoin(schema.contact, eq(schema.contact.id, schema.conversation.contactId))
        .innerJoin(schema.channel, eq(schema.channel.id, schema.conversation.channelId))
        .where(and(eq(schema.conversation.id, conversationId), this.visibilityCondition(ctx)))
        .limit(1);

      if (!row) throw notFound('Conversation');

      return {
        ...row,
        releaseNeedsPerson: isSensitive(row.handoverReason),
      };
    }, ctx);
  }
}

function clip(value: string, max: number): string {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1)}…`;
}

/**
 * "1 message", "3 messages" — never "1 message(s)".
 *
 * This text is read by a salon owner, not by a developer, and "(s)" is
 * the sound a program makes when nobody decided. It is one line to do
 * properly and it appears at the top of a panel somebody reads before
 * taking over a conversation with a waiting customer.
 */
function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? '' : 's'}`;
}
