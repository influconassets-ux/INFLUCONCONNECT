import { z } from 'zod';

import { buildSystemPrompt, buildUserPrompt } from './prompt.ts';
import { ModelError } from './anthropic.ts';
import type { ChatProvider, Completion, CompletionRequest } from './types.ts';

/**
 * Gemini, through the Generative Language API.
 *
 * A second vendor behind the same small ChatProvider interface, for the
 * same reason 0.2.3 is still open: nothing above this layer names a
 * company, so which one answers stays a configuration detail.
 *
 * Same constraints as the Anthropic and WhatsApp clients, for the same
 * reasons: a fixed base URL so a tampered row cannot redirect a request
 * carrying our key, a timeout on every call, and errors split into
 * retryable and permanent.
 *
 * ModelError is shared with the Anthropic provider rather than duplicated:
 * the pool catches by message, and a caller has no business branching on
 * which vendor failed.
 *
 * A NOTE ON THE FREE TIER. Google uses free-tier traffic to improve their
 * models. That is acceptable for our own testing and is not acceptable for
 * a paying customer's conversations, which carry other people's names,
 * phone numbers and problems. Before a real workspace is pointed at
 * Gemini, the key behind it must be a paid one.
 */

const API_BASE_URL = 'https://generativelanguage.googleapis.com';

/** Reply to this when the model name says Gemini and nothing else does. */
export function isGeminiModel(model: string): boolean {
  return model.toLowerCase().startsWith('gemini');
}

/**
 * Whether this model reasons before answering, and so needs telling not to.
 *
 * Gemini 2.5 and 3.x spend thinking tokens out of `maxOutputTokens`, the
 * same budget the reply comes from. Measured against gemini-3.5-flash with
 * a 450-token budget: 433 tokens of thinking, 12 of answer, finishReason
 * MAX_TOKENS. What reached the customer was "A haircut and styling for
 * women is Rs 800. Please" — cut mid-sentence, and worse than no reply,
 * because it looks like the business is broken rather than busy.
 *
 * Answering from passages we retrieved is not a reasoning task. The
 * passages are already in the prompt; there is nothing to work out. So the
 * budget goes to the answer.
 *
 * Gated rather than always sent, because not every model accepts the
 * field and a 400 here throws the reply away.
 *
 * The lite models are the trap. They look like the models that need this
 * — same family, same version — and they are the ones that refuse it:
 * gemini-3.5-flash-lite answers "Request contains an invalid argument"
 * and nothing else. They also do not need it. Measured on the same
 * request that made 3.5-flash spend 433 tokens thinking, 3.5-flash-lite
 * spent 0 and finished with STOP.
 *
 * That matters more than it looks, because lite is what a backup model is
 * usually set to. Sending the field to everything in the family would
 * have left the primary working and the fallback dead on every call —
 * visible only when the primary was already failing.
 */
function thinks(model: string): boolean {
  const name = model.trim().toLowerCase();
  if (name.includes('-lite')) return false;
  return /^gemini-(2\.5|3)/.test(name);
}

const responseSchema = z.object({
  modelVersion: z.string().max(200).optional(),
  // Absent entirely when the request tripped a safety filter, which is a
  // decline rather than a failure: the array simply does not arrive.
  candidates: z
    .array(
      z.object({
        finishReason: z.string().max(100).nullish(),
        content: z
          .object({
            parts: z.array(z.object({ text: z.string().max(100_000).optional() })).default([]),
          })
          .optional(),
      }),
    )
    .default([]),
});

export interface GeminiOptions {
  readonly apiKey: string | undefined;
  readonly model: string;
  readonly timeoutMs: number;
  /** Overridable only in tests. Never from configuration or a database row. */
  readonly baseUrl?: string;
}

export class GeminiChatProvider implements ChatProvider {
  readonly name: string;
  private readonly options: GeminiOptions;

  constructor(options: GeminiOptions) {
    this.name = options.model;
    this.options = options;
  }

  get configured(): boolean {
    return Boolean(this.options.apiKey);
  }

  async complete(request: CompletionRequest, signal: AbortSignal): Promise<Completion> {
    const apiKey = this.options.apiKey;
    if (!apiKey) throw new ModelError('No API key configured', false);

    // The model name goes in the path. It comes from the agent row, so it
    // is encoded rather than trusted: a name carrying a slash would
    // otherwise address a different endpoint than the one intended.
    const model = encodeURIComponent(this.options.model);
    const url = `${this.options.baseUrl ?? API_BASE_URL}/v1beta/models/${model}:generateContent`;

    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // The key travels as a header, never as a query parameter: a URL
        // ends up in proxy logs and error reports, and a header does not.
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: buildSystemPrompt(request) }] },
        contents: [{ role: 'user', parts: [{ text: buildUserPrompt(request) }] }],
        generationConfig: {
          temperature: 0.2,
          // Characters, not tokens — so convert generously and let the
          // decision layer trim. Cutting a reply mid-sentence is worse
          // than paying for a few tokens we discard.
          maxOutputTokens: Math.ceil(request.maxChars / 2),
          ...(thinks(this.options.model) ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
        },
      }),
      signal: AbortSignal.any([signal, timeout]),
    }).catch(() => {
      // A network failure or a timeout. Both are worth the backup model.
      throw new ModelError('The model could not be reached', true);
    });

    if (!response.ok) {
      // 429 and 5xx are worth retrying or failing over; 4xx is our mistake
      // and retrying it just burns the queue's attempts. On the free tier
      // 429 is the common one — the per-minute allowance is small — and
      // failing over to the next provider is exactly the right answer.
      const retryable = response.status === 429 || response.status >= 500;
      throw new ModelError('The model refused the request', retryable, response.status);
    }

    const parsed = responseSchema.safeParse(await response.json());
    if (!parsed.success) {
      throw new ModelError('The model returned something unreadable', true, response.status);
    }

    const text = (parsed.data.candidates[0]?.content?.parts ?? [])
      .map((part) => part.text ?? '')
      .join('')
      .trim();

    return {
      text: text.length > 0 ? text.slice(0, request.maxChars) : null,
      // The model is not asked to score itself: self-reported confidence
      // is not worth the tokens. Retrieval scores the answer instead, in
      // the reply pipeline, where the source quality is actually known.
      confidence: text.length > 0 ? 1 : 0,
      model: parsed.data.modelVersion ?? this.options.model,
    };
  }
}
