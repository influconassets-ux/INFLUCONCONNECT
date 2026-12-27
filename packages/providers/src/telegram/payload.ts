import { z } from 'zod';

/**
 * Reading a Telegram update (work package 1.2, third channel).
 *
 * Telegram's webhook posts an "update" — one envelope for every kind of
 * event the bot can see. Almost all of them are not a customer writing to
 * us: edits, reactions, members joining, polls, callback buttons. This
 * reads the one case that matters and ignores the rest by name rather than
 * failing on it, because a bot that 500s on an unexpected update makes
 * Telegram retry it forever.
 *
 * What is deliberately not trusted here:
 *
 *  - The bot token never appears in an update, so which workspace this
 *    belongs to is decided by the route, not by anything in the body.
 *  - `chat.id` is the only identity taken from the payload. A Telegram
 *    display name is chosen by the sender and is treated as a label, never
 *    as a key.
 *  - Ids are kept as text. Telegram's are signed 64-bit and `JSON.parse`
 *    has already rounded anything past 2^53 by the time this runs, so they
 *    are read with a schema that accepts the number Telegram sent and
 *    stringifies it, and nothing does arithmetic on one.
 */

/** What arrived, in our own words rather than Telegram's. */
export type TelegramInboundKind = 'text' | 'photo' | 'voice' | 'document' | 'other';

export interface TelegramInbound {
  /** `${chatId}:${messageId}` — unique per bot, and our "save once" key. */
  readonly externalId: string;
  readonly chatId: string;
  readonly messageId: string;
  /** Whatever the sender currently calls themselves. A label, not a key. */
  readonly senderName: string | null;
  readonly kind: TelegramInboundKind;
  readonly text: string | null;
  /** Telegram's file id, for media we have not fetched yet. */
  readonly fileId: string | null;
  readonly sentAt: Date;
}

/**
 * An id as text.
 *
 * Telegram sends ids as JSON numbers. Accepting a string too costs nothing
 * and means a proxy that has already normalised the body does not break us.
 */
const idAsText = z.union([z.number(), z.string()]).transform((value) => String(value));

const fromSchema = z
  .object({
    first_name: z.string().optional(),
    last_name: z.string().optional(),
    username: z.string().optional(),
    is_bot: z.boolean().optional(),
  })
  .partial();

const messageSchema = z.object({
  message_id: idAsText,
  /** Unix seconds. Telegram's own clock, which is what the 24-hour-style
   *  timers elsewhere in this product are measured against. */
  date: z.number(),
  chat: z.object({ id: idAsText, type: z.string().optional() }),
  from: fromSchema.optional(),
  text: z.string().optional(),
  caption: z.string().optional(),
  voice: z.object({ file_id: z.string() }).optional(),
  photo: z.array(z.object({ file_id: z.string() })).optional(),
  document: z.object({ file_id: z.string() }).optional(),
});

const updateSchema = z.object({
  update_id: z.union([z.number(), z.string()]).optional(),
  message: messageSchema.optional(),
  edited_message: messageSchema.optional(),
});

/**
 * The customer's message in an update, or null if there is not one.
 *
 * Null is the ordinary case, not an error. An edited message is ignored on
 * purpose: rewriting what a customer already said would change what the
 * assistant answered and what the transcript shows a colleague, and the
 * transcript is a record.
 */
export function readTelegramUpdate(body: unknown): TelegramInbound | null {
  const parsed = updateSchema.safeParse(body);
  if (!parsed.success) return null;

  const message = parsed.data.message;
  if (!message) return null;

  // A bot talking to our bot is not a customer, and answering one is how
  // two bots end up in a loop that neither stops.
  if (message.from?.is_bot === true) return null;

  const { kind, fileId } = classify(message);
  const text = message.text ?? message.caption ?? null;

  // Nothing readable and nothing to fetch: there is no message here worth
  // storing, and storing an empty one would show a colleague a blank line.
  if (kind === 'other' && !text) return null;

  return {
    externalId: `${message.chat.id}:${message.message_id}`,
    chatId: message.chat.id,
    messageId: message.message_id,
    senderName: nameOf(message.from),
    kind,
    text,
    fileId,
    sentAt: new Date(message.date * 1000),
  };
}

function classify(message: z.infer<typeof messageSchema>): {
  kind: TelegramInboundKind;
  fileId: string | null;
} {
  if (message.text !== undefined) return { kind: 'text', fileId: null };
  if (message.voice) return { kind: 'voice', fileId: message.voice.file_id };
  if (message.photo && message.photo.length > 0) {
    // Telegram sends the same photo at several sizes, smallest first. The
    // last is the largest, which is the one worth keeping.
    const largest = message.photo[message.photo.length - 1];
    return { kind: 'photo', fileId: largest?.file_id ?? null };
  }
  if (message.document) return { kind: 'document', fileId: message.document.file_id };
  return { kind: 'other', fileId: null };
}

/** A display name, or null rather than an empty string. */
function nameOf(from: z.infer<typeof fromSchema> | undefined): string | null {
  if (!from) return null;
  const full = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
  if (full) return full;
  return from.username ? `@${from.username}` : null;
}
