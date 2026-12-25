import { z } from 'zod';

/**
 * Inbound WhatsApp Cloud API payloads.
 *
 * Everything in this file treats the request body as hostile input, even
 * though the signature has already been verified. A valid signature proves
 * the bytes came from Meta; it says nothing about their shape, and Meta adds
 * fields and event types without notice.
 *
 * Three habits here, each guarding a real failure:
 *
 *  1. Parse, do not validate-and-reuse. The controller receives a narrow,
 *     typed value and never touches the raw object, so a field nobody
 *     modelled cannot reach a query or a prompt.
 *  2. Bound every string. Text bodies are capped well above WhatsApp's own
 *     4096-character limit and well below anything that would be worth
 *     storing, so an oversized field is rejected rather than written.
 *  3. Unknown event types are skipped, not failed. Meta retries a 5xx, so
 *     returning an error for a message type we do not yet handle would make
 *     Meta redeliver it until it gave up and disabled the subscription.
 */

/** WhatsApp ids are opaque digit strings; nothing is inferred from them. */
const externalId = z.string().min(1).max(200);
const phoneNumber = z.string().min(5).max(20);

const textMessage = z.object({
  type: z.literal('text'),
  text: z.object({ body: z.string().max(8_000) }),
});

const mediaBody = z.object({
  id: externalId,
  mime_type: z.string().max(200).optional(),
  sha256: z.string().max(200).optional(),
  caption: z.string().max(4_000).optional(),
  voice: z.boolean().optional(),
});

const imageMessage = z.object({ type: z.literal('image'), image: mediaBody });
const audioMessage = z.object({ type: z.literal('audio'), audio: mediaBody });
const documentMessage = z.object({
  type: z.literal('document'),
  document: mediaBody.extend({ filename: z.string().max(300).optional() }),
});
const videoMessage = z.object({ type: z.literal('video'), video: mediaBody });

const MODELLED_TYPES = new Set(['text', 'image', 'audio', 'document', 'video']);

/**
 * Anything else: stickers, locations, contacts, reactions, system notices,
 * and whatever Meta ships next. Captured so the conversation still shows that
 * something arrived, rather than appearing to have a gap.
 *
 * The refinement matters. Without it this branch also accepts a *malformed*
 * message of a type we do model — an oversized text body, say — and the
 * payload would quietly degrade to "unsupported" instead of being rejected.
 * A silent downgrade is worse than a loud failure: the customer's message
 * would sit in the inbox as an empty placeholder and nobody would know why.
 */
const otherMessage = z.object({
  type: z
    .string()
    .max(60)
    .refine((value) => !MODELLED_TYPES.has(value), {
      message: 'modelled message type must match its own schema',
    }),
});

const messageEnvelope = z
  .object({
    id: externalId,
    from: phoneNumber,
    timestamp: z.string().max(20),
    context: z.object({ id: externalId.optional() }).optional(),
  })
  .and(
    z.union([textMessage, imageMessage, audioMessage, documentMessage, videoMessage, otherMessage]),
  );

const statusEnvelope = z.object({
  id: externalId,
  status: z.string().max(40),
  timestamp: z.string().max(20),
  recipient_id: phoneNumber.optional(),
  errors: z
    .array(
      z.object({
        code: z.number().int().optional(),
        title: z.string().max(500).optional(),
        message: z.string().max(1_000).optional(),
      }),
    )
    .max(20)
    .optional(),
});

const changeValue = z.object({
  messaging_product: z.string().max(40).optional(),
  metadata: z
    .object({
      display_phone_number: phoneNumber.optional(),
      /** The routing key: which of our connected numbers this is for. */
      phone_number_id: externalId,
    })
    .optional(),
  contacts: z
    .array(
      z.object({
        wa_id: phoneNumber,
        profile: z.object({ name: z.string().max(300).optional() }).optional(),
      }),
    )
    .max(100)
    .optional(),
  messages: z.array(messageEnvelope).max(100).optional(),
  statuses: z.array(statusEnvelope).max(100).optional(),
});

export const metaWebhookSchema = z.object({
  object: z.string().max(60),
  entry: z
    .array(
      z.object({
        id: z.string().max(200).optional(),
        changes: z
          .array(z.object({ field: z.string().max(60), value: changeValue }))
          .max(50)
          .optional(),
      }),
    )
    .max(50),
});

export type MetaWebhookBody = z.infer<typeof metaWebhookSchema>;

// --- Normalised shapes the rest of the system works with --------------------

export type InboundKind = 'text' | 'image' | 'audio' | 'document' | 'video' | 'unsupported';

export interface InboundMessage {
  /** Meta's message id. The idempotency key for "save once". */
  readonly externalId: string;
  /** The phone number id of OUR number — never taken from the body elsewhere. */
  readonly phoneNumberId: string;
  readonly fromPhone: string;
  readonly profileName: string | null;
  readonly kind: InboundKind;
  readonly text: string | null;
  readonly mediaId: string | null;
  readonly mediaMime: string | null;
  readonly isVoiceNote: boolean;
  readonly sentAt: Date;
  /** The message this one replies to, when the customer used the reply gesture. */
  readonly replyToExternalId: string | null;
}

export type DeliveryState = 'sent' | 'delivered' | 'read' | 'failed';

export interface DeliveryUpdate {
  readonly externalId: string;
  readonly phoneNumberId: string;
  readonly state: DeliveryState;
  readonly occurredAt: Date;
  readonly errorCode: string | null;
  /** Provider wording, for the failed-jobs list. Never shown to a customer. */
  readonly errorDetail: string | null;
}

export interface NormalisedWebhook {
  readonly messages: readonly InboundMessage[];
  readonly statuses: readonly DeliveryUpdate[];
  /** Entries we understood the shape of but do not act on. Counted, not dropped silently. */
  readonly skipped: number;
}

/**
 * Meta sends seconds since the epoch as a string. A malformed or absurd value
 * falls back to the receive time rather than producing an Invalid Date that
 * would later be written to a timestamp column.
 */
function parseTimestamp(value: string, receivedAt: Date): Date {
  const seconds = Number.parseInt(value, 10);
  if (!Number.isFinite(seconds) || seconds <= 0) return receivedAt;

  const date = new Date(seconds * 1000);
  const year = date.getUTCFullYear();
  // Guard against both a millisecond value sent as seconds and a stale clock.
  return year >= 2020 && year <= 2100 ? date : receivedAt;
}

function deliveryStateOf(status: string): DeliveryState | null {
  switch (status) {
    case 'sent':
      return 'sent';
    case 'delivered':
      return 'delivered';
    case 'read':
      return 'read';
    case 'failed':
      return 'failed';
    // 'deleted', 'warning' and future values are not delivery outcomes.
    default:
      return null;
  }
}

/**
 * Turn a verified Meta payload into our own shapes.
 *
 * Never throws on unexpected content: a webhook we cannot interpret is
 * counted as skipped and acknowledged, because the alternative — a 5xx — makes
 * Meta redeliver the same payload until the subscription is disabled.
 */
export function normaliseMetaWebhook(body: MetaWebhookBody, receivedAt: Date): NormalisedWebhook {
  const messages: InboundMessage[] = [];
  const statuses: DeliveryUpdate[] = [];
  let skipped = 0;

  for (const entry of body.entry) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      const phoneNumberId = value.metadata?.phone_number_id;

      // Without the routing key we cannot attribute this to a workspace, and
      // guessing is exactly the bug that leaks one business's chat into
      // another's inbox.
      if (!phoneNumberId) {
        skipped += (value.messages?.length ?? 0) + (value.statuses?.length ?? 0) || 1;
        continue;
      }

      const profileByPhone = new Map<string, string | null>();
      for (const contact of value.contacts ?? []) {
        profileByPhone.set(contact.wa_id, contact.profile?.name ?? null);
      }

      for (const raw of value.messages ?? []) {
        messages.push(toInboundMessage(raw, phoneNumberId, profileByPhone, receivedAt));
      }

      for (const raw of value.statuses ?? []) {
        const state = deliveryStateOf(raw.status);
        if (!state) {
          skipped += 1;
          continue;
        }
        const firstError = raw.errors?.[0];
        statuses.push({
          externalId: raw.id,
          phoneNumberId,
          state,
          occurredAt: parseTimestamp(raw.timestamp, receivedAt),
          errorCode: firstError?.code === undefined ? null : String(firstError.code),
          errorDetail: firstError?.title ?? firstError?.message ?? null,
        });
      }

      if (!value.messages?.length && !value.statuses?.length) {
        skipped += 1;
      }
    }
  }

  return { messages, statuses, skipped };
}

type RawMessage = z.infer<typeof messageEnvelope>;

function toInboundMessage(
  raw: RawMessage,
  phoneNumberId: string,
  profileByPhone: Map<string, string | null>,
  receivedAt: Date,
): InboundMessage {
  const base = {
    externalId: raw.id,
    phoneNumberId,
    fromPhone: normalisePhone(raw.from),
    profileName: profileByPhone.get(raw.from) ?? null,
    sentAt: parseTimestamp(raw.timestamp, receivedAt),
    replyToExternalId: raw.context?.id ?? null,
  };

  if ('text' in raw && raw.type === 'text') {
    return {
      ...base,
      kind: 'text',
      text: raw.text.body,
      mediaId: null,
      mediaMime: null,
      isVoiceNote: false,
    };
  }

  const media =
    'image' in raw
      ? { kind: 'image' as const, body: raw.image }
      : 'audio' in raw
        ? { kind: 'audio' as const, body: raw.audio }
        : 'document' in raw
          ? { kind: 'document' as const, body: raw.document }
          : 'video' in raw
            ? { kind: 'video' as const, body: raw.video }
            : null;

  if (media) {
    return {
      ...base,
      kind: media.kind,
      text: media.body.caption ?? null,
      mediaId: media.body.id,
      mediaMime: media.body.mime_type ?? null,
      isVoiceNote: media.kind === 'audio' && media.body.voice === true,
    };
  }

  return {
    ...base,
    kind: 'unsupported',
    text: null,
    mediaId: null,
    mediaMime: null,
    isVoiceNote: false,
  };
}

/**
 * WhatsApp sends numbers without a plus. The contact table stores E.164 and
 * the database enforces it, so the conversion happens once, here.
 */
export function normalisePhone(waId: string): string {
  const digits = waId.replace(/[^0-9]/g, '');
  return `+${digits}`;
}
