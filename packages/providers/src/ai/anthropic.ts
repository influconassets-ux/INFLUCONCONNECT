import { z } from 'zod';

import { buildSystemPrompt, buildUserPrompt } from './prompt.js';
import type { ChatProvider, Completion, CompletionRequest } from './types.js';

/**
 * Claude, through the Messages API (task 1.4.4).
 *
 * Same constraints as the WhatsApp client, for the same reasons: a fixed
 * base URL so a tampered row cannot redirect a request carrying our key, a
 * timeout on every call, and errors split into retryable and permanent.
 *
 * The model asked for is passed in rather than hard-coded, because 0.2.3
 * ("confirm the final AI models") is still open and the answer will change
 * again after that.
 */

const API_BASE_URL = 'https://api.anthropic.com';
const API_VERSION = '2023-06-01';

export class ModelError extends Error {
  readonly retryable: boolean;
  readonly status: number | undefined;

  constructor(message: string, retryable: boolean, status?: number) {
    super(message);
    this.name = 'ModelError';
    this.retryable = retryable;
    this.status = status;
  }
}

const responseSchema = z.object({
  model: z.string().max(200).optional(),
  stop_reason: z.string().max(100).nullish(),
  content: z
    .array(z.object({ type: z.string().max(50), text: z.string().max(100_000).optional() }))
    .default([]),
});

export interface AnthropicOptions {
  readonly apiKey: string | undefined;
  readonly model: string;
  readonly timeoutMs: number;
  /** Overridable only in tests. Never from configuration or a database row. */
  readonly baseUrl?: string;
}

export class AnthropicChatProvider implements ChatProvider {
  readonly name: string;
  private readonly options: AnthropicOptions;

  constructor(options: AnthropicOptions) {
    this.name = options.model;
    this.options = options;
  }

  get configured(): boolean {
    return Boolean(this.options.apiKey);
  }

  async complete(request: CompletionRequest, signal: AbortSignal): Promise<Completion> {
    const apiKey = this.options.apiKey;
    if (!apiKey) throw new ModelError('No API key configured', false);

    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const response = await fetch(`${this.options.baseUrl ?? API_BASE_URL}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': API_VERSION,
      },
      body: JSON.stringify({
        model: this.options.model,
        // Characters, not tokens — so convert generously and let the
        // decision layer trim. Cutting a reply mid-sentence is worse than
        // paying for a few tokens we discard.
        max_tokens: Math.ceil(request.maxChars / 2),
        temperature: 0.2,
        system: buildSystemPrompt(request),
        messages: [{ role: 'user', content: buildUserPrompt(request) }],
      }),
      signal: AbortSignal.any([signal, timeout]),
    }).catch(() => {
      // A network failure or a timeout. Both are worth the backup model.
      throw new ModelError('The model could not be reached', true);
    });

    if (!response.ok) {
      // 429 and 5xx are worth retrying or failing over; 4xx is our mistake
      // and retrying it just burns the queue's attempts.
      const retryable = response.status === 429 || response.status >= 500;
      throw new ModelError('The model refused the request', retryable, response.status);
    }

    const parsed = responseSchema.safeParse(await response.json());
    if (!parsed.success) {
      throw new ModelError('The model returned something unreadable', true, response.status);
    }

    const text = parsed.data.content
      .filter((block) => block.type === 'text' && block.text)
      .map((block) => block.text ?? '')
      .join('')
      .trim();

    return {
      text: text.length > 0 ? text.slice(0, request.maxChars) : null,
      // The model is not asked to score itself: self-reported confidence is
      // not worth the tokens. Retrieval scores the answer instead, in the
      // reply pipeline, where the source quality is actually known.
      confidence: text.length > 0 ? 1 : 0,
      model: parsed.data.model ?? this.options.model,
    };
  }
}
