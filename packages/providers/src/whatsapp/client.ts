import { z } from 'zod';

/**
 * WhatsApp Cloud API client.
 *
 * PRD CH-01 is explicit that this is the official Cloud API, and the Scope of
 * Work lists "unofficial WhatsApp tools" as out of scope — using one gets the
 * business's number banned, so there is no fallback transport here by design.
 *
 * Constraints this client holds to:
 *
 *  - The base URL is fixed. It is never taken from the database or from a
 *    webhook, so a tampered channel row cannot redirect a send — with its
 *    access token attached — to an attacker's host.
 *  - Every request has a timeout. A provider that accepts a connection and
 *    then stalls would otherwise hold a worker slot until the process dies.
 *  - Errors are classified into retryable and permanent. Retrying a
 *    permanent failure burns the queue's attempts and delays every other
 *    message behind it; not retrying a transient one loses a customer reply.
 *  - Nothing in here logs or returns the access token, and error text from
 *    Meta is kept for operators rather than passed to a customer.
 */

const GRAPH_BASE_URL = 'https://graph.facebook.com';
const GRAPH_VERSION = 'v21.0';
const DEFAULT_TIMEOUT_MS = 10_000;

export interface WhatsAppErrorOptions {
  readonly retryable: boolean;
  readonly status?: number;
  readonly code?: string;
  /** Meta's own wording. For logs and the failed-jobs list only. */
  readonly detail?: string;
}

export class WhatsAppError extends Error {
  // Assigned in the body, not declared as a constructor parameter property:
  // Node's type stripping rejects that shorthand, so the first test to
  // import this file would fail to load it at all. The Telegram client had
  // exactly this and it cost a debugging session.
  readonly options: WhatsAppErrorOptions;

  constructor(message: string, options: WhatsAppErrorOptions) {
    super(message);
    this.name = 'WhatsAppError';
    this.options = options;
  }

  get retryable(): boolean {
    return this.options.retryable;
  }
}

const sendResponseSchema = z.object({
  messages: z.array(z.object({ id: z.string().min(1).max(200) })).min(1),
});

const errorResponseSchema = z.object({
  error: z.object({
    message: z.string().max(2_000).optional(),
    type: z.string().max(200).optional(),
    code: z.number().int().optional(),
    error_subcode: z.number().int().optional(),
    error_data: z.object({ details: z.string().max(2_000).optional() }).optional(),
  }),
});

const mediaUrlSchema = z.object({
  url: z.string().url().max(2_000),
  mime_type: z.string().max(200).optional(),
  file_size: z.number().int().nonnegative().optional(),
  sha256: z.string().max(200).optional(),
});

export interface WhatsAppClientOptions {
  /** The phone number id this client sends from. */
  readonly phoneNumberId: string;
  /** A short-lived access token, decrypted immediately before use. */
  readonly accessToken: string;
  readonly timeoutMs?: number;
  /** Injected in tests; defaults to the global fetch. */
  readonly fetchImpl?: typeof fetch;
}

export interface TemplateParameter {
  readonly text: string;
}

export interface SendResult {
  /** Meta's message id, stored so delivery receipts can be matched back. */
  readonly externalId: string;
}

export class WhatsAppClient {
  private readonly phoneNumberId: string;
  private readonly accessToken: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: WhatsAppClientOptions) {
    this.phoneNumberId = options.phoneNumberId;
    this.accessToken = options.accessToken;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  /** Free-form text. Only valid inside the 24-hour service window. */
  async sendText(to: string, body: string): Promise<SendResult> {
    return this.send({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      // Link previews are disabled: they make Meta fetch any URL the AI or a
      // staff member put in the message, which is an easy way to turn our
      // sends into a scanner for somebody else.
      text: { body, preview_url: false },
    });
  }

  /** An approved template. The only thing that may go out after 24 hours. */
  async sendTemplate(
    to: string,
    template: { name: string; language: string },
    parameters: readonly TemplateParameter[] = [],
  ): Promise<SendResult> {
    return this.send({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'template',
      template: {
        name: template.name,
        language: { code: template.language },
        components:
          parameters.length === 0
            ? []
            : [
                {
                  type: 'body',
                  parameters: parameters.map((p) => ({ type: 'text', text: p.text })),
                },
              ],
      },
    });
  }

  /**
   * Resolve a media id to a short-lived download URL.
   *
   * Returned rather than fetched, so the caller decides whether to download —
   * and the download itself goes through a host-checked helper, because a URL
   * returned by a third party is still a URL an attacker might influence.
   */
  async mediaUrl(mediaId: string): Promise<{ url: string; mime: string | null; bytes: number }> {
    const response = await this.request('GET', `/${encodeURIComponent(mediaId)}`);
    const parsed = mediaUrlSchema.safeParse(response);

    if (!parsed.success) {
      throw new WhatsAppError('Media lookup returned an unexpected shape', { retryable: false });
    }

    assertGraphHost(parsed.data.url);

    return {
      url: parsed.data.url,
      mime: parsed.data.mime_type ?? null,
      bytes: parsed.data.file_size ?? 0,
    };
  }

  /** Mark the customer's message as read, so they see the blue ticks. */
  async markRead(externalMessageId: string): Promise<void> {
    await this.request('POST', `/${encodeURIComponent(this.phoneNumberId)}/messages`, {
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: externalMessageId,
    });
  }

  // --- Internals -------------------------------------------------------------

  private async send(payload: Record<string, unknown>): Promise<SendResult> {
    const response = await this.request(
      'POST',
      `/${encodeURIComponent(this.phoneNumberId)}/messages`,
      payload,
    );
    const parsed = sendResponseSchema.safeParse(response);

    if (!parsed.success || !parsed.data.messages[0]) {
      // Accepted but unparseable: treat as retryable, because the alternative
      // is losing track of a message that may well have been sent. The
      // idempotency key on our side stops a retry from double-sending.
      throw new WhatsAppError('Send returned an unexpected shape', { retryable: true });
    }

    return { externalId: parsed.data.messages[0].id };
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const url = `${GRAPH_BASE_URL}/${GRAPH_VERSION}${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          authorization: `Bearer ${this.accessToken}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
        redirect: 'error',
      });
    } catch (cause) {
      // Network failure, DNS, TLS or our own timeout: all worth retrying.
      throw new WhatsAppError('WhatsApp request did not complete', {
        retryable: true,
        detail: cause instanceof Error ? cause.message : undefined,
      });
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    const payload: unknown = text === '' ? {} : safeJsonParse(text);

    if (!response.ok) {
      throw toError(response.status, payload);
    }

    return payload;
  }
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/**
 * Classify a Graph API failure.
 *
 * The distinction that matters: a 400 for "message outside the 24-hour
 * window" must never be retried — retrying it four times is four more policy
 * violations against the business's number — while a 429 or a 5xx is exactly
 * what the backoff schedule exists for.
 */
function toError(status: number, payload: unknown): WhatsAppError {
  const parsed = errorResponseSchema.safeParse(payload);
  const error = parsed.success ? parsed.data.error : undefined;
  const code = error?.code === undefined ? undefined : String(error.code);

  // 429 and 5xx are transient by definition. 408 is a gateway timeout.
  const retryable = status === 408 || status === 429 || status >= 500;

  return new WhatsAppError(`WhatsApp API returned ${String(status)}`, {
    retryable,
    status,
    code,
    detail: error?.error_data?.details ?? error?.message,
  });
}

/**
 * Media download URLs must stay on Meta's own hosts.
 *
 * The URL comes from a third party's response, which makes following it
 * blindly a server-side request forgery: a compromised or spoofed response
 * could point at an internal address and have our worker fetch it with
 * network access the internet does not have.
 */
export function assertGraphHost(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new WhatsAppError('Media URL is not a URL', { retryable: false });
  }

  const allowed =
    url.protocol === 'https:' &&
    (url.hostname === 'lookaside.fbsbx.com' ||
      url.hostname.endsWith('.fbcdn.net') ||
      url.hostname === 'graph.facebook.com');

  if (!allowed) {
    throw new WhatsAppError('Media URL is not on an allowed host', {
      retryable: false,
      detail: url.hostname,
    });
  }

  return url;
}
