import { Injectable } from '@nestjs/common';

import { schema, sql } from '@influcon/db';
import { conflict, notFound, validationFailed, type TenantContext } from '@influcon/shared';
import { and, desc, eq } from 'drizzle-orm';

import { AuditService } from '../audit/audit.service';
import { DatabaseService } from '../database/database.service';
import { OutboundService } from '../messaging/outbound.service';
import { InboxEventsService } from './inbox-events.service';

/**
 * Drafts: approve, edit, reject (task 1.3.3, PRD AI-03 and AI-04).
 *
 * A draft is what the AI proposes while the business is in draft-only mode,
 * which is how every pilot starts. Three rules shape this service:
 *
 *  - A draft is never shown without its source and confidence. The acceptance
 *    test for 1.3.3 is exactly that, and the view type here has no variant
 *    that omits them.
 *  - Approving a draft sends the conversation's reply through the ordinary
 *    outbound path. It does not write to `message` itself: the 24-hour rule,
 *    idempotency, queueing and delivery status all live there, and a second
 *    way to send would be a second way to get those wrong.
 *  - Deciding a draft is conditional on it still being pending. Two staff
 *    members approving the same draft must send one message.
 *
 * The draft is kept after it is decided, with what the human actually sent.
 * That is what makes "how often do staff rewrite the AI?" answerable during
 * the pilot, which is the number that decides when auto-send is turned on.
 */

export interface DraftView {
  readonly id: string;
  readonly conversationId: string;
  readonly state: string;
  readonly body: string;
  readonly editedBody: string | null;
  /** AI-03: shown with the draft, always. */
  readonly confidence: number | null;
  readonly modelUsed: string | null;
  readonly sourceChunkIds: readonly string[];
  readonly createdAt: Date;
}

export interface DecisionResult {
  readonly draft: DraftView;
  readonly messageId: string | null;
}

const MAX_BODY = 4_000;

@Injectable()
export class DraftService {
  constructor(
    private readonly db: DatabaseService,
    private readonly outbound: OutboundService,
    private readonly audit: AuditService,
    private readonly events: InboxEventsService,
  ) {}

  /** The pending draft for a conversation, if there is one. */
  async pending(ctx: TenantContext, conversationId: string): Promise<DraftView | null> {
    return this.db.tenant(async (tx) => {
      const [row] = await tx
        .select(DRAFT_COLUMNS)
        .from(schema.draftReply)
        .where(
          and(
            eq(schema.draftReply.conversationId, conversationId),
            eq(schema.draftReply.state, 'pending'),
          ),
        )
        .limit(1);

      return row ? toView(row) : null;
    }, ctx);
  }

  /** Every draft waiting for a human, oldest first. The approval queue. */
  async queue(ctx: TenantContext, limit = 50): Promise<DraftView[]> {
    const capped = Math.min(Math.max(limit, 1), 100);

    return this.db.tenant(async (tx) => {
      const rows = await tx
        .select(DRAFT_COLUMNS)
        .from(schema.draftReply)
        .where(eq(schema.draftReply.state, 'pending'))
        .orderBy(desc(schema.draftReply.createdAt))
        .limit(capped);

      return rows.map(toView);
    }, ctx);
  }

  /**
   * Send a draft, as written or as edited.
   *
   * `edited` absent means approve as proposed. The draft is claimed first,
   * in its own transaction, so that two approvals cannot both reach the
   * send; the loser gets a conflict and no message goes out twice.
   */
  async send(ctx: TenantContext, draftId: string, edited?: string): Promise<DecisionResult> {
    const body = edited?.trim();
    if (edited !== undefined) {
      if (!body) throw validationFailed('An edited reply needs some text');
      if (body.length > MAX_BODY) {
        throw validationFailed(`A reply may be at most ${String(MAX_BODY)} characters`);
      }
    }

    // Step 1: claim it. The WHERE clause is the lock.
    const claimed = await this.db.tenant(async (tx) => {
      const [row] = await tx
        .update(schema.draftReply)
        .set({
          state: body ? 'edited' : 'approved',
          editedBody: body ?? null,
          decidedBy: ctx.userId ?? null,
          decidedAt: sql`now()`,
        })
        .where(and(eq(schema.draftReply.id, draftId), eq(schema.draftReply.state, 'pending')))
        .returning({
          id: schema.draftReply.id,
          conversationId: schema.draftReply.conversationId,
          body: schema.draftReply.body,
          confidence: schema.draftReply.confidence,
          modelUsed: schema.draftReply.modelUsed,
          sourceChunkIds: schema.draftReply.sourceChunkIds,
        });

      if (!row) {
        // Either it does not exist, it belongs to another workspace, or
        // somebody has already decided it. One answer for all three.
        const [exists] = await tx
          .select({ state: schema.draftReply.state })
          .from(schema.draftReply)
          .where(eq(schema.draftReply.id, draftId))
          .limit(1);

        throw exists ? conflict('This draft has already been decided') : notFound('Draft');
      }

      return row;
    }, ctx);

    // Step 2: send through the ordinary outbound path, which applies the
    // 24-hour rule and queues delivery. The idempotency key is the draft
    // id, so a retry of this step cannot produce a second message.
    let messageId: string;
    try {
      const queued = await this.outbound.queueMessage(ctx, {
        conversationId: claimed.conversationId,
        kind: 'ai_reply',
        body: body ?? claimed.body,
        confidence: claimed.confidence === null ? undefined : Number(claimed.confidence),
        modelUsed: claimed.modelUsed ?? undefined,
        sourceChunkIds: claimed.sourceChunkIds,
        approvedBy: ctx.userId ?? undefined,
        idempotencyKey: `draft:${draftId}`,
      });
      messageId = queued.messageId;
    } catch (error) {
      // The send was refused — most likely the 24-hour window shut between
      // the draft being written and a human getting to it. Put the draft
      // back so the work is not lost, and let the error surface.
      await this.db.tenant(async (tx) => {
        await tx
          .update(schema.draftReply)
          .set({ state: 'pending', editedBody: null, decidedBy: null, decidedAt: null })
          .where(eq(schema.draftReply.id, draftId));
      }, ctx);

      throw error;
    }

    // Step 3: record which message it became.
    const view = await this.db.tenant(async (tx) => {
      const [row] = await tx
        .update(schema.draftReply)
        .set({ messageId })
        .where(eq(schema.draftReply.id, draftId))
        .returning(DRAFT_COLUMNS);

      if (!row) throw notFound('Draft');

      await this.audit.record(tx, ctx, {
        action: body ? 'draft.edit' : 'draft.approve',
        targetType: 'draft_reply',
        targetId: draftId,
        newValue: { messageId, edited: Boolean(body) },
      });

      return toView(row);
    }, ctx);

    this.events.publish(ctx.workspaceId, {
      type: 'draft-decided',
      conversationId: claimed.conversationId,
    });

    return { draft: view, messageId };
  }

  /** Discard a draft with a reason. The reason is what trains 1.4. */
  async reject(ctx: TenantContext, draftId: string, reason?: string): Promise<DraftView> {
    const text = reason?.trim();
    if (text && text.length > 500) {
      throw validationFailed('A rejection reason may be at most 500 characters');
    }

    const view = await this.db.tenant(async (tx) => {
      const [row] = await tx
        .update(schema.draftReply)
        .set({
          state: 'rejected',
          rejectReason: text ?? null,
          decidedBy: ctx.userId ?? null,
          decidedAt: sql`now()`,
        })
        .where(and(eq(schema.draftReply.id, draftId), eq(schema.draftReply.state, 'pending')))
        .returning(DRAFT_COLUMNS);

      if (!row) throw conflict('This draft is not waiting for a decision');

      await this.audit.record(tx, ctx, {
        action: 'draft.reject',
        targetType: 'draft_reply',
        targetId: draftId,
        newValue: { hasReason: Boolean(text) },
      });

      return toView(row);
    }, ctx);

    this.events.publish(ctx.workspaceId, {
      type: 'draft-decided',
      conversationId: view.conversationId,
    });

    return view;
  }
}

const DRAFT_COLUMNS = {
  id: schema.draftReply.id,
  conversationId: schema.draftReply.conversationId,
  state: schema.draftReply.state,
  body: schema.draftReply.body,
  editedBody: schema.draftReply.editedBody,
  confidence: schema.draftReply.confidence,
  modelUsed: schema.draftReply.modelUsed,
  sourceChunkIds: schema.draftReply.sourceChunkIds,
  createdAt: schema.draftReply.createdAt,
};

function toView(row: {
  id: string;
  conversationId: string;
  state: string;
  body: string;
  editedBody: string | null;
  confidence: string | null;
  modelUsed: string | null;
  sourceChunkIds: string[];
  createdAt: Date;
}): DraftView {
  return {
    ...row,
    confidence: row.confidence === null ? null : Number(row.confidence),
  };
}
