import { Injectable, Logger } from '@nestjs/common';

import { schema, type Database } from '@influcon/db';
import type { InboundMessage, TelegramInbound } from '@influcon/providers';
import type { TenantContext } from '@influcon/shared';
import { and, eq, sql } from 'drizzle-orm';

import { ChannelService } from '../channels/channel.service';
import { DatabaseService } from '../database/database.service';
import { HashService } from '../crypto/hash.service';
import { InboxEventsService } from '../inbox/inbox-events.service';
import { QueueService } from '../queue/queue.service';

/**
 * Turning an inbound message into records (task 1.2.1).
 *
 * The acceptance test for this task is "message is saved once, even if sent
 * twice", and Meta's delivery is explicitly at-least-once: a webhook that is
 * not acknowledged within seconds is redelivered, and sometimes one is
 * redelivered anyway. So every write here is idempotent, and idempotent at
 * the database rather than by checking first and writing after — a
 * read-then-write races itself the moment two deliveries arrive together.
 *
 * The mechanism is `ON CONFLICT DO NOTHING` against unique constraints that
 * already exist in the schema:
 *
 *   contact      → (workspace_id, phone)
 *   conversation → (contact_id, channel_id)
 *   message      → (workspace_id, external_id)
 *
 * A duplicate delivery therefore produces no second row, no second queue job
 * and no second reply to the customer.
 */

/**
 * Telegram's kinds in the inbox's vocabulary.
 *
 * `voice` becomes `audio` and keeps `isVoiceNote`, which is what 1.4.6 will
 * look for when voice notes are transcribed. Anything else the bot can be
 * sent — a sticker, a location, a contact card — is `unsupported`, so the
 * transcript shows a colleague that something arrived rather than a blank.
 */
const TELEGRAM_KIND: Record<TelegramInbound['kind'], InboundMessage['kind']> = {
  text: 'text',
  photo: 'image',
  voice: 'audio',
  document: 'document',
  other: 'unsupported',
};

export interface IngestResult {
  readonly messageId: string;
  readonly conversationId: string;
  readonly contactId: string;
  /** False when this exact provider message had already been stored. */
  readonly created: boolean;
}

@Injectable()
export class IngestService {
  private readonly logger = new Logger(IngestService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly channels: ChannelService,
    private readonly queue: QueueService,
    private readonly hashes: HashService,
    private readonly events: InboxEventsService,
  ) {}

  /**
   * Persist one inbound WhatsApp message and queue it for a reply.
   *
   * Runs inside a single transaction so a crash halfway cannot leave a
   * conversation with no message, or a message with no contact. The queue
   * job is added after the transaction commits — enqueuing inside it would
   * let a worker pick up a job for a row that then rolled back.
   */
  async ingestWhatsApp(
    ctx: TenantContext,
    channelId: string,
    inbound: InboundMessage,
  ): Promise<IngestResult> {
    const result = await this.db.tenant(async (tx) => {
      const contactId = await this.upsertContact(tx, ctx.workspaceId, {
        phone: inbound.fromPhone,
        name: inbound.profileName,
      });

      const conversationId = await this.upsertConversation(
        tx,
        ctx.workspaceId,
        contactId,
        channelId,
      );

      const stored = await this.insertInboundMessage(tx, ctx.workspaceId, conversationId, inbound);

      if (stored.created) {
        // The service window runs from the customer's last message, so this
        // timestamp is what the 24-hour rule is measured against. It is set
        // from the provider's own time, not ours.
        await tx
          .update(schema.conversation)
          .set({
            lastCustomerMessageAt: inbound.sentAt,
            lastMessageAt: inbound.sentAt,
            // The waiting clock (IN-04) starts at the FIRST unanswered
            // message and is not restarted by the follow-ups an impatient
            // customer sends. Restarting it would hide exactly the
            // conversations that need attention most.
            awaitingReplySince: sql`COALESCE(${schema.conversation.awaitingReplySince}, ${inbound.sentAt})`,
            // A closed conversation reopens when the customer writes again.
            state: sql`CASE WHEN ${schema.conversation.state} = 'closed'
                            THEN 'ai_active'::conversation_state
                            ELSE ${schema.conversation.state} END`,
            closedAt: sql`CASE WHEN ${schema.conversation.state} = 'closed'
                               THEN NULL ELSE ${schema.conversation.closedAt} END`,
          })
          .where(eq(schema.conversation.id, conversationId));

        await this.channels.recordSuccess(tx, channelId, 'inbound');
      }

      return {
        messageId: stored.id,
        conversationId,
        contactId,
        created: stored.created,
      };
    }, ctx);

    if (result.created) {
      await this.queue.enqueueInbound({
        workspaceId: ctx.workspaceId,
        conversationId: result.conversationId,
        messageId: result.messageId,
        requestId: ctx.requestId,
      });

      // Nudge every open inbox. Without this a customer's message only
      // surfaced on the thirty-second fallback poll, so the screen a
      // receptionist is standing in front of looked half a minute behind
      // the conversation they were having.
      this.events.publish(ctx.workspaceId, {
        type: 'message',
        conversationId: result.conversationId,
      });
    } else {
      this.logger.debug(
        { externalId: inbound.externalId },
        'Duplicate delivery ignored; message already stored',
      );
    }

    return result;
  }

  /**
   * Persist one inbound Telegram message and queue it for a reply.
   *
   * The same shape as the WhatsApp path, and deliberately so: everything
   * after the contact is identified — the conversation, the message, the
   * service-window timestamp, the waiting clock, reopening a closed thread
   * — is not channel-specific and should not grow a second copy.
   *
   * What differs is only how the person is recognised. WhatsApp gives a
   * phone number; Telegram gives a chat id and usually no number at all.
   */
  async ingestTelegram(
    ctx: TenantContext,
    channelId: string,
    inbound: TelegramInbound,
  ): Promise<IngestResult> {
    const result = await this.db.tenant(async (tx) => {
      const contactId = await this.upsertTelegramContact(tx, ctx.workspaceId, {
        chatId: inbound.chatId,
        name: inbound.senderName,
      });

      const conversationId = await this.upsertConversation(
        tx,
        ctx.workspaceId,
        contactId,
        channelId,
      );

      const stored = await this.insertInboundMessage(tx, ctx.workspaceId, conversationId, {
        externalId: inbound.externalId,
        phoneNumberId: '',
        fromPhone: '',
        profileName: inbound.senderName,
        kind: TELEGRAM_KIND[inbound.kind],
        text: inbound.text,
        mediaId: inbound.fileId,
        mediaMime: null,
        isVoiceNote: inbound.kind === 'voice',
        sentAt: inbound.sentAt,
        replyToExternalId: null,
      });

      if (stored.created) {
        await tx
          .update(schema.conversation)
          .set({
            lastCustomerMessageAt: inbound.sentAt,
            lastMessageAt: inbound.sentAt,
            awaitingReplySince: sql`COALESCE(${schema.conversation.awaitingReplySince}, ${inbound.sentAt})`,
            state: sql`CASE WHEN ${schema.conversation.state} = 'closed'
                            THEN 'ai_active'::conversation_state
                            ELSE ${schema.conversation.state} END`,
            closedAt: sql`CASE WHEN ${schema.conversation.state} = 'closed'
                               THEN NULL ELSE ${schema.conversation.closedAt} END`,
          })
          .where(eq(schema.conversation.id, conversationId));

        await this.channels.recordSuccess(tx, channelId, 'inbound');
      }

      return {
        messageId: stored.id,
        conversationId,
        contactId,
        created: stored.created,
      };
    }, ctx);

    if (result.created) {
      await this.queue.enqueueInbound({
        workspaceId: ctx.workspaceId,
        conversationId: result.conversationId,
        messageId: result.messageId,
        requestId: ctx.requestId,
      });

      // Nudge every open inbox. Without this a customer's message only
      // surfaced on the thirty-second fallback poll, so the screen a
      // receptionist is standing in front of looked half a minute behind
      // the conversation they were having.
      this.events.publish(ctx.workspaceId, {
        type: 'message',
        conversationId: result.conversationId,
      });
    } else {
      this.logger.debug(
        { externalId: inbound.externalId },
        'Duplicate Telegram update ignored; message already stored',
      );
    }

    return result;
  }

  /**
   * Find or create the contact behind a Telegram chat.
   *
   * Idempotent at the database, like its WhatsApp counterpart, against the
   * partial unique index on (workspace_id, telegram_chat_id). Telegram
   * redelivers an update until the webhook answers 2xx, so two deliveries
   * arriving together is ordinary rather than exceptional.
   *
   * No blind index here: there is no phone number to protect, and a chat id
   * is meaningless outside the bot that was given it.
   */
  private async upsertTelegramContact(
    tx: Database,
    workspaceId: string,
    input: { chatId: string; name: string | null },
  ): Promise<string> {
    const inserted = await tx
      .insert(schema.contact)
      .values({
        workspaceId,
        telegramChatId: input.chatId,
        name: input.name,
      })
      .onConflictDoNothing({
        // contact_telegram_chat_unique is a PARTIAL index. Postgres will not
        // infer a partial index from the column list alone, so the predicate
        // has to be repeated here verbatim -- without it every insert fails
        // with "no unique or exclusion constraint matching the ON CONFLICT
        // specification", and every inbound Telegram message is rejected.
        target: [schema.contact.workspaceId, schema.contact.telegramChatId],
        where: sql`${schema.contact.telegramChatId} is not null`,
      })
      .returning({ id: schema.contact.id });

    const createdId = inserted[0]?.id;
    if (createdId) return createdId;

    const [found] = await tx
      .select({ id: schema.contact.id, name: schema.contact.name })
      .from(schema.contact)
      .where(
        and(
          eq(schema.contact.workspaceId, workspaceId),
          eq(schema.contact.telegramChatId, input.chatId),
        ),
      )
      .limit(1);

    if (!found) {
      throw new Error('Telegram contact upsert found no row after conflict');
    }

    // Fill in a name we never had, but never overwrite one a colleague has
    // corrected with whatever the customer currently calls themselves.
    if (!found.name && input.name) {
      await tx
        .update(schema.contact)
        .set({ name: input.name })
        .where(eq(schema.contact.id, found.id));
    }

    return found.id;
  }

  /**
   * Apply a delivery receipt to an outbound message (task 1.2.2).
   *
   * Receipts arrive out of order — 'read' can land before 'delivered' — so
   * the status only ever moves forward through the lifecycle, never back.
   */
  async applyDeliveryUpdate(
    ctx: TenantContext,
    update: {
      externalId: string;
      state: 'sent' | 'delivered' | 'read' | 'failed';
      occurredAt: Date;
      errorCode: string | null;
      errorDetail: string | null;
    },
  ): Promise<boolean> {
    const rank: Record<string, number> = { pending: 0, sent: 1, delivered: 2, read: 3, failed: 4 };
    const incoming = rank[update.state] ?? 0;

    return this.db.tenant(async (tx) => {
      const updated = await tx
        .update(schema.message)
        .set({
          deliveryStatus: update.state,
          ...(update.state === 'delivered' ? { deliveredAt: update.occurredAt } : {}),
          ...(update.state === 'read' ? { readAt: update.occurredAt } : {}),
          ...(update.state === 'failed'
            ? {
                failedAt: update.occurredAt,
                failureCode: update.errorCode,
                deliveryError: update.errorDetail?.slice(0, 500) ?? null,
              }
            : {}),
        })
        .where(
          and(
            eq(schema.message.workspaceId, ctx.workspaceId),
            eq(schema.message.externalId, update.externalId),
            // Forward-only. Without this, a late 'sent' receipt would undo a
            // 'read' that already arrived.
            sql`CASE ${schema.message.deliveryStatus}
                  WHEN 'pending' THEN 0 WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2
                  WHEN 'read' THEN 3 WHEN 'failed' THEN 4 END < ${incoming}`,
          ),
        )
        .returning({ id: schema.message.id });

      return updated.length > 0;
    }, ctx);
  }

  // --- Idempotent writes -----------------------------------------------------

  private async upsertContact(
    tx: Database,
    workspaceId: string,
    input: { phone: string; name: string | null },
  ): Promise<string> {
    // The blind index lets staff search by number without the plaintext
    // being the thing that is indexed and scanned.
    const phoneIndex = this.hashes.blindIndex('phone', input.phone);

    const inserted = await tx
      .insert(schema.contact)
      .values({
        workspaceId,
        phone: input.phone,
        phoneIndex,
        name: input.name,
      })
      .onConflictDoNothing({
        target: [schema.contact.workspaceId, schema.contact.phone],
      })
      .returning({ id: schema.contact.id });

    const existingId = inserted[0]?.id;
    if (existingId) return existingId;

    const [found] = await tx
      .select({ id: schema.contact.id, name: schema.contact.name })
      .from(schema.contact)
      .where(
        and(eq(schema.contact.workspaceId, workspaceId), eq(schema.contact.phone, input.phone)),
      )
      .limit(1);

    if (!found) {
      throw new Error('Contact upsert found no row after conflict');
    }

    // Fill in a name we did not have, but never overwrite one staff have
    // corrected with whatever the customer currently calls themselves.
    if (!found.name && input.name) {
      await tx
        .update(schema.contact)
        .set({ name: input.name })
        .where(eq(schema.contact.id, found.id));
    }

    return found.id;
  }

  private async upsertConversation(
    tx: Database,
    workspaceId: string,
    contactId: string,
    channelId: string,
  ): Promise<string> {
    const inserted = await tx
      .insert(schema.conversation)
      .values({ workspaceId, contactId, channelId })
      .onConflictDoNothing({
        target: [schema.conversation.contactId, schema.conversation.channelId],
      })
      .returning({ id: schema.conversation.id });

    const createdId = inserted[0]?.id;
    if (createdId) return createdId;

    const [found] = await tx
      .select({ id: schema.conversation.id })
      .from(schema.conversation)
      .where(
        and(
          eq(schema.conversation.contactId, contactId),
          eq(schema.conversation.channelId, channelId),
        ),
      )
      .limit(1);

    if (!found) {
      throw new Error('Conversation upsert found no row after conflict');
    }
    return found.id;
  }

  private async insertInboundMessage(
    tx: Database,
    workspaceId: string,
    conversationId: string,
    inbound: InboundMessage,
  ): Promise<{ id: string; created: boolean }> {
    // An unsupported type carries no text and no media, and the schema
    // requires one of them, so it gets a plain marker line. The transcript
    // showing "a sticker arrived" beats the transcript showing nothing.
    const body = inbound.text ?? (inbound.mediaId ? null : `[${inbound.kind} message]`);

    const inserted = await tx
      .insert(schema.message)
      .values({
        workspaceId,
        conversationId,
        direction: 'inbound',
        kind: 'customer',
        externalId: inbound.externalId,
        body,
        mediaKey: inbound.mediaId,
        mediaMime: inbound.mediaMime,
      })
      .onConflictDoNothing({
        target: [schema.message.workspaceId, schema.message.externalId],
      })
      .returning({ id: schema.message.id });

    const createdId = inserted[0]?.id;
    if (createdId) return { id: createdId, created: true };

    const [found] = await tx
      .select({ id: schema.message.id })
      .from(schema.message)
      .where(
        and(
          eq(schema.message.workspaceId, workspaceId),
          eq(schema.message.externalId, inbound.externalId),
        ),
      )
      .limit(1);

    if (!found) {
      throw new Error('Message upsert found no row after conflict');
    }
    return { id: found.id, created: false };
  }
}
