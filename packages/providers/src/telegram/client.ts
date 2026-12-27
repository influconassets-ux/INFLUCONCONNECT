import { z } from 'zod';

/**
 * Telegram Bot API client.
 *
 * Held to the same constraints as the WhatsApp client next door, for the
 * same reasons:
 *
 *  - The base URL is fixed. It is never read from the database or from an
 *    update, so a tampered channel row cannot redirect a send — with the
 *    bot token in the path — to somebody else's host.
 *  - Every request has a timeout, or a stalled provider holds a worker slot
 *    until the process dies.
 *  - Failures are sorted into retryable and permanent. Telegram says which
 *    by status, and says how long to wait when it rate-limits.
 *
 * One difference from WhatsApp worth naming: Telegram puts the bot token in
 * the URL path. That makes it the kind of secret that leaks through an
 * error message or a log line of a failed request, so the token is never
 * interpolated into anything this class throws or logs.
 */

const API_BASE_URL = 'https://api.telegram.org';
const DEFAULT_TIMEOUT_MS = 10_000;

/** Telegram's limit for one text message. Longer is rejected outright. */
export const TELEGRAM_MAX_TEXT = 4096;

export interface TelegramErrorOptions {
  readonly retryable: boolean;
  readonly status?: number;
  readonly code?: string;
  /** Telegram's own wording. For operators, never for a customer. */
  readonly detail?: string;
  /** Seconds Telegram asked us to wait, when it rate-limited us. */
  readonly retryAfterSeconds?: number;
}

export class TelegramError extends Error {
  // Assigned in the body rather than declared as a constructor parameter
  // property. The tests import this file as TypeScript and run it under
  // Node's type stripping, which rejects that shorthand outright — and
  // because nothing had imported this file from a test before, the whole
  // suite failed to load the first time one did.
  readonly options: TelegramErrorOptions;

  constructor(message: string, options: TelegramErrorOptions) {
    super(message);
    this.name = 'TelegramError';
    this.options = options;
  }

  /** Whether another attempt could plausibly succeed. */
  get retryable(): boolean {
    return this.options.retryable;
  }
}

export interface TelegramSendResult {
  /** `${chatId}:${messageId}`, matching how inbound ids are formed. */
  readonly externalId: string;
}

const responseSchema = z.object({
  ok: z.boolean(),
  description: z.string().optional(),
  error_code: z.number().optional(),
  parameters: z.object({ retry_after: z.number().optional() }).optional(),
  result: z
    .object({
      message_id: z.union([z.number(), z.string()]),
      chat: z.object({ id: z.union([z.number(), z.string()]) }),
    })
    .optional(),
});

export interface TelegramClientOptions {
  readonly botToken: string;
  readonly timeoutMs?: number;
  /** Injected in tests. Defaults to global fetch. */
  readonly fetchImpl?: typeof fetch;
}

export class TelegramClient {
  private readonly botToken: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: TelegramClientOptions) {
    this.botToken = options.botToken;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /**
   * Send a message to a chat.
   *
   * Sent as plain text with no parse mode. Telegram's Markdown and HTML
   * modes reject a message outright when a stray underscore or asterisk
   * does not pair up, and the assistant writes prose that regularly
   * contains both — a reply refused by the formatter is worse than one
   * that arrives unstyled.
   */
  async sendText(chatId: string, body: string): Promise<TelegramSendResult> {
    const text = body.slice(0, TELEGRAM_MAX_TEXT);

    return this.call('sendMessage', {
      chat_id: chatId,
      text,
      // Telegram would otherwise fetch every URL in the message to build a
      // preview, which turns our sends into a scanner on somebody's behalf.
      link_preview_options: { is_disabled: true },
    });
  }

  /**
   * Point Telegram's webhook at a URL.
   *
   * The secret is echoed back on every update in a header, which is the
   * only thing standing between our endpoint and anyone who finds it.
   *
   * Deliberately not routed through `call`. That method exists for
   * sendMessage and insists the result carries a message id and a chat —
   * setWebhook answers `{"ok": true, "result": true}`, which fails that
   * shape, so a webhook that Telegram had accepted was reported as a
   * response we could not read. `request` already throws on a refusal;
   * what is left here is to check `ok` and believe it.
   */
  async setWebhook(url: string, secretToken: string): Promise<void> {
    const body = await this.request('setWebhook', {
      url,
      secret_token: secretToken,
      // Edits, reactions and member events are not customers writing to us.
      allowed_updates: ['message'],
      drop_pending_updates: true,
    });

    const parsed = z.object({ ok: z.boolean() }).safeParse(body);

    if (!parsed.success || !parsed.data.ok) {
      throw new TelegramError('Telegram did not accept the webhook', {
        retryable: false,
        code: 'webhook_rejected',
      });
    }
  }

  /** Who this token belongs to. Used to check a token before saving it. */
  async getMe(): Promise<{ id: string; username: string | null }> {
    const body = await this.request('getMe', {});
    const parsed = z
      .object({
        ok: z.boolean(),
        result: z
          .object({
            id: z.union([z.number(), z.string()]),
            username: z.string().optional(),
          })
          .optional(),
      })
      .safeParse(body);

    if (!parsed.success || !parsed.data.ok || !parsed.data.result) {
      throw new TelegramError('Telegram did not recognise that bot token', {
        retryable: false,
        code: 'invalid_token',
      });
    }

    return {
      id: String(parsed.data.result.id),
      username: parsed.data.result.username ?? null,
    };
  }

  private async call(method: string, payload: unknown): Promise<TelegramSendResult> {
    const body = await this.request(method, payload);
    const parsed = responseSchema.safeParse(body);

    if (!parsed.success) {
      throw new TelegramError('Telegram sent a response we could not read', {
        retryable: true,
      });
    }

    if (!parsed.data.ok || !parsed.data.result) {
      throw this.failure(parsed.data, undefined);
    }

    const result = parsed.data.result;
    return { externalId: `${String(result.chat.id)}:${String(result.message_id)}` };
  }

  private async request(method: string, payload: unknown): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchImpl(`${API_BASE_URL}/bot${this.botToken}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (error) {
      // A timeout or a dropped connection. The message may or may not have
      // been accepted, so this is retryable and the queue's idempotency is
      // what stops a double send.
      throw new TelegramError('Could not reach Telegram', {
        retryable: true,
        detail: error instanceof Error ? error.message : undefined,
      });
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    const parsedBody: unknown = text ? safeJson(text) : null;

    if (!response.ok) {
      const parsed = responseSchema.safeParse(parsedBody);
      throw this.failure(parsed.success ? parsed.data : null, response.status);
    }

    return parsedBody;
  }

  /**
   * Sort a refusal into retryable or not.
   *
   * 429 and 5xx are Telegram's problem and worth retrying; 429 says for how
   * long. 400 and 403 are ours — a blocked bot, a chat that no longer
   * exists, a message that breaks a rule — and retrying those just burns
   * the queue's attempts behind every other customer's reply.
   */
  private failure(
    body: z.infer<typeof responseSchema> | null,
    status: number | undefined,
  ): TelegramError {
    const detail = body?.description;
    const code = body?.error_code;
    const retryAfter = body?.parameters?.retry_after;

    const retryable = status === undefined ? true : status === 429 || status >= 500;

    return new TelegramError('Telegram refused the request', {
      retryable,
      ...(status === undefined ? {} : { status }),
      ...(code === undefined ? {} : { code: String(code) }),
      ...(detail === undefined ? {} : { detail }),
      ...(retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter }),
    });
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
