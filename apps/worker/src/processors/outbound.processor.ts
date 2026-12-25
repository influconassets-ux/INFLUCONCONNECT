import { createDatabase, schema, sql, withTenant, type Database } from '@influcon/db';
import { WhatsAppClient, WhatsAppError } from '@influcon/providers';
import { canSend, openEnvelope } from '@influcon/shared';
import { and, eq } from 'drizzle-orm';
import type { Job } from 'bullmq';

import type { Logger } from 'pino';

/**
 * Delivering an outbound message (task 1.2.2).
 *
 * The message row already exists — the API wrote it and queued this job — so
 * this processor's whole responsibility is: send it, record what happened,
 * and decide whether failing is worth another attempt.
 *
 * Properties that matter under retry:
 *
 *  - A message already carrying a provider id is never sent again. BullMQ
 *    can hand the same job to a second worker after a stall, and without
 *    this check that customer gets the reply twice.
 *  - The 24-hour rule is re-checked at send time, not only at queue time. A
 *    job can sit in the backoff schedule for ten minutes, and the window can
 *    shut in between — sending then would be a policy violation against the
 *    business's number.
 *  - Permanent failures are not retried. Burning four attempts on a message
 *    Meta has already rejected delays every real message behind it.
 */

export interface OutboundJobData {
  readonly workspaceId: string;
  readonly conversationId: string;
  readonly messageId: string;
  readonly requestId: string;
}

export interface OutboundDeps {
  readonly pool: Parameters<typeof createDatabase>[0];
  /** The encryption key ring, for opening a channel's access token. */
  readonly keys: ReadonlyMap<string, Buffer>;
  readonly logger: Logger;
  /** Injected in tests. */
  readonly makeClient?: (options: {
    phoneNumberId: string;
    accessToken: string;
  }) => Pick<WhatsAppClient, 'sendText' | 'sendTemplate'>;
}

export function createOutboundProcessor(deps: OutboundDeps) {
  const db = createDatabase(deps.pool);

  return async function processOutbound(job: Job<OutboundJobData>): Promise<void> {
    const { workspaceId, messageId, requestId } = job.data;
    const log = deps.logger.child({ job: job.id, messageId, requestId });

    const ctx = {
      workspaceId,
      userId: null,
      role: 'owner' as const,
      hasSupportGrant: false,
      requestId,
    };

    const prepared = await withTenant(db, ctx, async (tx) => loadForSend(tx, messageId));

    if (!prepared) {
      // The row is gone or already sent. Both are terminal, and neither is
      // an error worth waking anybody for.
      log.info('Nothing to send');
      return;
    }

    if (prepared.channelKind !== 'whatsapp') {
      // The website widget has no outbound provider: the visitor's browser
      // polls for the reply, so writing the row was the delivery.
      await withTenant(db, ctx, async (tx) => {
        await markSent(tx, messageId, null);
      });
      return;
    }

    // --- The 24-hour rule, re-checked at the moment of sending -------------
    const permission = canSend(
      {
        channelKind: prepared.channelKind,
        lastCustomerMessageAt: prepared.lastCustomerMessageAt,
        now: new Date(),
      },
      prepared.templateName ? 'template' : 'free_form',
    );

    if (!permission.allowed) {
      await withTenant(db, ctx, async (tx) => {
        await markFailed(
          tx,
          messageId,
          'service_window_closed',
          'The 24-hour reply window closed before this message was sent',
        );
      });
      log.warn('Dropped a queued reply: the service window shut while it waited');
      return;
    }

    const accessToken = openChannelToken(prepared, deps.keys, log);

    if (!accessToken) {
      // Disconnected or undecryptable. Retrying will not fix either, and the
      // channel's health view already shows the owner what to do.
      await withTenant(db, ctx, async (tx) => {
        await markFailed(
          tx,
          messageId,
          'channel_disconnected',
          'The channel has no usable credentials',
        );
      });
      log.error({ channelId: prepared.channelId }, 'Channel has no usable credentials');
      return;
    }

    const client =
      deps.makeClient?.({
        phoneNumberId: prepared.phoneNumberId,
        accessToken,
      }) ??
      new WhatsAppClient({
        phoneNumberId: prepared.phoneNumberId,
        accessToken,
      });

    try {
      const result = prepared.templateName
        ? await client.sendTemplate(
            prepared.toPhone,
            { name: prepared.templateName, language: prepared.templateLanguage ?? 'en' },
            [],
          )
        : await client.sendText(prepared.toPhone, prepared.body);

      await withTenant(db, ctx, async (tx) => {
        await markSent(tx, messageId, result.externalId);
        await recordChannelSuccess(tx, prepared.channelId);
      });

      log.info({ externalId: result.externalId }, 'Message sent');
    } catch (error) {
      const retryable = error instanceof WhatsAppError ? error.retryable : true;
      const code = error instanceof WhatsAppError ? (error.options.code ?? null) : null;
      const detail = error instanceof WhatsAppError ? (error.options.detail ?? null) : null;

      await withTenant(db, ctx, async (tx) => {
        await bumpAttempts(tx, messageId);
        await recordChannelFailure(tx, prepared.channelId, detail ?? 'send failed');
        if (!retryable) {
          await markFailed(tx, messageId, code ?? 'provider_rejected', detail);
        }
      });

      if (retryable) {
        // Rethrown so BullMQ applies the backoff schedule.
        log.warn({ err: error, code }, 'Send failed; will retry');
        throw error;
      }

      // Swallowed: the job is complete, the message is marked failed, and
      // the operator sees it in the inbox rather than in a retry loop.
      log.error({ err: error, code }, 'Send rejected permanently');
    }
  };
}

// --- Database helpers --------------------------------------------------------

interface Prepared {
  readonly channelId: string;
  readonly channelKind: string;
  readonly phoneNumberId: string;
  /** Still sealed. Opened once, at the moment of sending, and never logged. */
  readonly credentialsEnc: string | null;
  readonly toPhone: string;
  readonly body: string;
  readonly templateName: string | null;
  readonly templateLanguage: string | null;
  readonly lastCustomerMessageAt: Date | null;
}

async function loadForSend(tx: Database, messageId: string): Promise<Prepared | null> {
  const [row] = await tx
    .select({
      body: schema.message.body,
      externalId: schema.message.externalId,
      deliveryStatus: schema.message.deliveryStatus,
      channelId: schema.channel.id,
      channelKind: schema.channel.kind,
      phoneNumberId: schema.channel.externalAccountId,
      credentialsEnc: schema.channel.credentialsEnc,
      toPhone: schema.contact.phone,
      lastCustomerMessageAt: schema.conversation.lastCustomerMessageAt,
      templateName: schema.messageTemplate.name,
      templateLanguage: schema.messageTemplate.language,
    })
    .from(schema.message)
    .innerJoin(schema.conversation, eq(schema.conversation.id, schema.message.conversationId))
    .innerJoin(schema.channel, eq(schema.channel.id, schema.conversation.channelId))
    .innerJoin(schema.contact, eq(schema.contact.id, schema.conversation.contactId))
    .leftJoin(schema.messageTemplate, eq(schema.messageTemplate.id, schema.message.templateId))
    .where(and(eq(schema.message.id, messageId), eq(schema.message.direction, 'outbound')))
    .limit(1);

  if (!row) return null;

  // Already delivered to the provider. A duplicate job must stop here: this
  // is the check that keeps a stalled-and-reclaimed job from sending twice.
  if (row.externalId !== null || row.deliveryStatus !== 'pending') return null;

  return {
    channelId: row.channelId,
    channelKind: row.channelKind,
    phoneNumberId: row.phoneNumberId,
    credentialsEnc: row.credentialsEnc,
    toPhone: row.toPhone ?? '',
    body: row.body ?? '',
    templateName: row.templateName,
    templateLanguage: row.templateLanguage,
    lastCustomerMessageAt: row.lastCustomerMessageAt,
  };
}

async function markSent(tx: Database, messageId: string, externalId: string | null): Promise<void> {
  await tx
    .update(schema.message)
    .set({
      externalId,
      deliveryStatus: 'sent',
      sentAt: new Date(),
      sendAttempts: sql`${schema.message.sendAttempts} + 1`,
    })
    .where(eq(schema.message.id, messageId));
}

async function markFailed(
  tx: Database,
  messageId: string,
  code: string,
  detail: string | null,
): Promise<void> {
  await tx
    .update(schema.message)
    .set({
      deliveryStatus: 'failed',
      failedAt: new Date(),
      failureCode: code.slice(0, 100),
      deliveryError: detail?.slice(0, 500) ?? null,
    })
    .where(eq(schema.message.id, messageId));
}

async function bumpAttempts(tx: Database, messageId: string): Promise<void> {
  await tx
    .update(schema.message)
    .set({ sendAttempts: sql`${schema.message.sendAttempts} + 1` })
    .where(eq(schema.message.id, messageId));
}

async function recordChannelSuccess(tx: Database, channelId: string): Promise<void> {
  const now = new Date();
  await tx
    .update(schema.channel)
    .set({ lastOutboundAt: now, lastHealthyAt: now, failureStreak: 0, lastError: null })
    .where(eq(schema.channel.id, channelId));
}

async function recordChannelFailure(
  tx: Database,
  channelId: string,
  reason: string,
): Promise<void> {
  await tx
    .update(schema.channel)
    .set({
      failureStreak: sql`${schema.channel.failureStreak} + 1`,
      lastError: reason.slice(0, 500),
      status: sql`CASE WHEN ${schema.channel.failureStreak} + 1 >= 5
                       THEN 'error'::channel_status ELSE ${schema.channel.status} END`,
    })
    .where(eq(schema.channel.id, channelId));
}

/**
 * Open a channel's access token.
 *
 * Returns null rather than throwing, because every failure mode here —
 * no credentials, a key we no longer hold, a tampered row — is terminal for
 * this message and none of them should be retried four times. The envelope
 * is bound to the channel row by its AAD, so a token copied from another
 * workspace's channel will not open here.
 */
function openChannelToken(
  prepared: Prepared,
  keys: ReadonlyMap<string, Buffer>,
  log: Logger,
): string | null {
  if (!prepared.credentialsEnc) return null;

  try {
    return openEnvelope(prepared.credentialsEnc, keys, {
      purpose: 'channel.credentials',
      recordId: prepared.channelId,
    });
  } catch (error) {
    // The message says nothing about key material, so it is safe to log.
    log.error({ err: error, channelId: prepared.channelId }, 'Channel token did not decrypt');
    return null;
  }
}
