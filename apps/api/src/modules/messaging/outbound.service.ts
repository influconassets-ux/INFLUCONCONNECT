import { randomUUID } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';

import { schema, type Database } from '@influcon/db';
import {
  canSend,
  conflict,
  notFound,
  serviceWindow,
  validationFailed,
  type TenantContext,
} from '@influcon/shared';
import { and, eq, sql } from 'drizzle-orm';

import { DatabaseService } from '../database/database.service';
import { QueueService } from '../queue/queue.service';

/**
 * Queuing an outbound message (tasks 1.2.2 and 1.2.3).
 *
 * Nothing in this service talks to a provider. It writes the message, checks
 * the rules, and hands the delivery to the worker — which is what keeps a
 * slow or broken Meta from blocking a staff member's browser, and what makes
 * retries possible at all.
 *
 * The two rules enforced here:
 *
 *  1. The 24-hour service window. Checked here so the caller gets a clear
 *     error and the inbox can grey out the compose box, and checked again by
 *     a database trigger so no other code path can bypass it.
 *  2. One send per intent. The caller supplies an idempotency key; a unique
 *     index on (workspace_id, idempotency_key) means a double-clicked Send or
 *     a replayed job produces one message, not two.
 */

export type OutboundKind = 'ai_reply' | 'staff_reply' | 'template' | 'system';

export interface QueueMessageInput {
  readonly conversationId: string;
  readonly kind: OutboundKind;
  readonly body?: string;
  /** Required when kind is 'template'. */
  readonly templateId?: string;
  readonly templateParameters?: readonly string[];
  /** Provenance, required for an AI reply (AI-03). */
  readonly confidence?: number;
  readonly modelUsed?: string;
  readonly sourceChunkIds?: readonly string[];
  readonly approvedBy?: string;
  /** Stable across retries of the same intent. Generated if absent. */
  readonly idempotencyKey?: string;
}

export interface QueuedMessage {
  readonly messageId: string;
  readonly deduplicated: boolean;
}

export interface WindowStatus {
  readonly applies: boolean;
  readonly open: boolean;
  readonly expiresAt: Date | null;
  readonly closingSoon: boolean;
}

const MAX_BODY_LENGTH = 4_000;

@Injectable()
export class OutboundService {
  private readonly logger = new Logger(OutboundService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly queue: QueueService,
  ) {}

  /**
   * The compose-box state for a conversation.
   *
   * The inbox calls this to show the countdown and to disable free text once
   * the window has shut — a staff member should see why, not discover it
   * when the send fails.
   */
  async windowStatus(ctx: TenantContext, conversationId: string): Promise<WindowStatus> {
    const row = await this.db.tenant(async (tx) => this.loadConversation(tx, conversationId), ctx);

    const state = serviceWindow({
      channelKind: row.channelKind,
      lastCustomerMessageAt: row.lastCustomerMessageAt,
      now: new Date(),
    });

    return {
      applies: state.applies,
      open: state.open,
      expiresAt: state.expiresAt,
      closingSoon: state.closingSoon,
    };
  }

  /**
   * Write an outbound message and queue it for delivery.
   *
   * Returns `deduplicated: true` when the idempotency key has been seen
   * before, in which case nothing new was written and nothing new was queued.
   */
  async queueMessage(ctx: TenantContext, input: QueueMessageInput): Promise<QueuedMessage> {
    const idempotencyKey = input.idempotencyKey ?? randomUUID();

    const outcome = await this.db.tenant(async (tx) => {
      const conversation = await this.loadConversation(tx, input.conversationId);

      // IN-02: once a staff member takes over, the AI is silent. Re-read
      // inside the transaction rather than trusting a value the caller read
      // a moment ago, because takeover is exactly the race that matters.
      if (input.kind === 'ai_reply' && !conversation.aiEnabled) {
        throw conflict('A staff member has taken over this conversation');
      }

      const template = input.templateId
        ? await this.loadApprovedTemplate(tx, input.templateId, conversation.channelId)
        : null;

      if (input.kind === 'template' && !template) {
        throw validationFailed('A template message needs an approved templateId');
      }
      if (template && input.kind !== 'template') {
        throw validationFailed('templateId is only valid with kind "template"');
      }

      const body = this.resolveBody(input, template);

      // --- The 24-hour rule (CH-01) -----------------------------------------
      const permission = canSend(
        {
          channelKind: conversation.channelKind,
          lastCustomerMessageAt: conversation.lastCustomerMessageAt,
          now: new Date(),
        },
        template ? 'template' : 'free_form',
      );

      if (!permission.allowed) {
        throw conflict(
          'This conversation is outside the 24-hour reply window; send an approved template instead',
          { conversationId: input.conversationId, reason: permission.reason },
        );
      }

      const inserted = await tx
        .insert(schema.message)
        .values({
          workspaceId: ctx.workspaceId,
          conversationId: input.conversationId,
          direction: 'outbound',
          kind: input.kind,
          body,
          templateId: template?.id ?? null,
          idempotencyKey,
          confidence: input.confidence === undefined ? null : input.confidence.toFixed(3),
          modelUsed: input.modelUsed ?? null,
          sourceChunkIds: input.sourceChunkIds ? [...input.sourceChunkIds] : [],
          approvedBy: input.approvedBy ?? null,
          approvedAt: input.approvedBy ? new Date() : null,
          deliveryStatus: 'pending',
        })
        .onConflictDoNothing({
          target: [schema.message.workspaceId, schema.message.idempotencyKey],
        })
        .returning({ id: schema.message.id });

      const messageId = inserted[0]?.id;
      if (!messageId) {
        const [existing] = await tx
          .select({ id: schema.message.id })
          .from(schema.message)
          .where(
            and(
              eq(schema.message.workspaceId, ctx.workspaceId),
              eq(schema.message.idempotencyKey, idempotencyKey),
            ),
          )
          .limit(1);

        if (!existing) throw new Error('Outbound insert found no row after conflict');
        return { messageId: existing.id, deduplicated: true };
      }

      await tx
        .update(schema.conversation)
        .set({
          lastMessageAt: sql`now()`,
          // Somebody answered, so the customer is no longer waiting and the
          // IN-04 alert sweep should stop considering this conversation.
          awaitingReplySince: null,
          // A reply from a person counts as attending to the conversation,
          // which is what the staff-idle sweep measures. Writing it here
          // rather than in the inbox means it is true however the reply was
          // sent, including from a future mobile app.
          staffLastActivityAt:
            input.kind === 'staff_reply'
              ? sql`now()`
              : sql`${schema.conversation.staffLastActivityAt}`,
        })
        .where(eq(schema.conversation.id, input.conversationId));

      return { messageId, deduplicated: false };
    }, ctx);

    if (!outcome.deduplicated) {
      await this.queue.enqueueOutbound({
        workspaceId: ctx.workspaceId,
        conversationId: input.conversationId,
        messageId: outcome.messageId,
        requestId: ctx.requestId,
      });
    } else {
      this.logger.debug({ idempotencyKey }, 'Duplicate send suppressed');
    }

    return outcome;
  }

  // --- Helpers ---------------------------------------------------------------

  private resolveBody(
    input: QueueMessageInput,
    template: { body: string; variableCount: number } | null,
  ): string {
    if (template) {
      const parameters = input.templateParameters ?? [];

      // A template sent with the wrong number of parameters is rejected by
      // Meta, but it would already have been written here and shown in the
      // transcript as if it went out. Catch it before that.
      if (parameters.length !== template.variableCount) {
        throw validationFailed(
          `This template takes ${String(template.variableCount)} parameter(s)`,
          { provided: parameters.length },
        );
      }

      return renderTemplate(template.body, parameters);
    }

    const body = input.body?.trim();
    if (!body) {
      throw validationFailed('A message needs a body');
    }
    if (body.length > MAX_BODY_LENGTH) {
      throw validationFailed(`A message may be at most ${String(MAX_BODY_LENGTH)} characters`);
    }
    return body;
  }

  private async loadConversation(tx: Database, conversationId: string) {
    const [row] = await tx
      .select({
        id: schema.conversation.id,
        channelId: schema.conversation.channelId,
        channelKind: schema.channel.kind,
        aiEnabled: schema.conversation.aiEnabled,
        lastCustomerMessageAt: schema.conversation.lastCustomerMessageAt,
      })
      .from(schema.conversation)
      .innerJoin(schema.channel, eq(schema.channel.id, schema.conversation.channelId))
      .where(eq(schema.conversation.id, conversationId))
      .limit(1);

    // Row-level security already hid anything outside this workspace, so an
    // absent row is the same answer for "does not exist" and "belongs to
    // someone else". That is the point.
    if (!row) throw notFound('Conversation');
    return row;
  }

  private async loadApprovedTemplate(tx: Database, templateId: string, channelId: string) {
    const [row] = await tx
      .select({
        id: schema.messageTemplate.id,
        body: schema.messageTemplate.body,
        variableCount: schema.messageTemplate.variableCount,
      })
      .from(schema.messageTemplate)
      .where(
        and(
          eq(schema.messageTemplate.id, templateId),
          // A template belongs to the channel it was approved on; sending a
          // template from another number is rejected by Meta anyway, and
          // this stops it being written as if it had gone.
          eq(schema.messageTemplate.channelId, channelId),
          eq(schema.messageTemplate.status, 'approved'),
        ),
      )
      .limit(1);

    if (!row) throw notFound('Approved template');
    return row;
  }
}

/**
 * Fill {{1}}, {{2}} … with the supplied parameters.
 *
 * Positional substitution only, with no expression evaluation of any kind:
 * the stored copy must match what Meta approved, and a template language
 * here would be a template-injection surface with staff-supplied input.
 */
export function renderTemplate(body: string, parameters: readonly string[]): string {
  return body.replace(/\{\{(\d{1,2})\}\}/g, (match, index: string) => {
    const value = parameters[Number.parseInt(index, 10) - 1];
    return value ?? match;
  });
}
