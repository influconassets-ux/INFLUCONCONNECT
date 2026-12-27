import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { GeminiChatProvider, isGeminiModel } from './gemini.ts';
import { ModelError } from './anthropic.ts';
import type { CompletionRequest } from './types.ts';

const BASE = 'https://gemini.test';

const request: CompletionRequest = {
  question: 'what time do you open?',
  sources: [
    {
      chunkId: 'c1',
      content: 'We are open 9am to 7pm every day.',
      sourceTitle: 'Hours',
      locator: null,
      score: 0.9,
    },
  ],
  history: [],
  language: 'en',
  tone: 'warm and brief',
  systemRules: 'Never quote a price that is not in the sources.',
  maxChars: 600,
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Capture the one request the provider makes, and answer it. */
function stub(answer: { status?: number; body?: unknown }): { calls: Request[] } {
  const calls: Request[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(new Request(input as string, init));
    return new Response(JSON.stringify(answer.body ?? {}), {
      status: answer.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { calls };
}

function provider(apiKey: string | undefined): GeminiChatProvider {
  return new GeminiChatProvider({
    apiKey,
    model: 'gemini-2.5-flash',
    timeoutMs: 5_000,
    baseUrl: BASE,
  });
}

describe('isGeminiModel', () => {
  it('recognises Gemini model names whatever their case', () => {
    assert.equal(isGeminiModel('gemini-2.5-flash'), true);
    assert.equal(isGeminiModel('Gemini-2.5-Pro'), true);
  });

  it('does not claim another vendor’s models', () => {
    assert.equal(isGeminiModel('claude-haiku-5-5'), false);
    assert.equal(isGeminiModel('extractive'), false);
    // A name that merely contains "gemini" is not a Gemini model: routing
    // on a substring would send another vendor's traffic to Google.
    assert.equal(isGeminiModel('not-gemini-at-all'), false);
  });
});

describe('GeminiChatProvider', () => {
  it('is not configured without a key, and refuses without calling out', async () => {
    const { calls } = stub({});
    const p = provider(undefined);

    assert.equal(p.configured, false);
    await assert.rejects(
      () => p.complete(request, new AbortController().signal),
      (error: unknown) => error instanceof ModelError && error.retryable === false,
    );
    // The point of `configured` is to skip the provider without paying for
    // a round trip, so a keyless call must not reach the network at all.
    assert.equal(calls.length, 0);
  });

  it('sends the key as a header and the model in the path', async () => {
    const { calls } = stub({
      body: { candidates: [{ content: { parts: [{ text: 'We open at 9am.' }] } }] },
    });

    await provider('k').complete(request, new AbortController().signal);

    const [call] = calls;
    assert.ok(call);
    assert.equal(call.method, 'POST');
    assert.equal(call.url, `${BASE}/v1beta/models/gemini-2.5-flash:generateContent`);
    assert.equal(call.headers.get('x-goog-api-key'), 'k');
    // A key in the URL ends up in logs. It must not be there.
    assert.ok(!call.url.includes('k'), 'the key must not travel in the URL');
  });

  it('sends the system prompt separately from the question', async () => {
    const { calls } = stub({
      body: { candidates: [{ content: { parts: [{ text: 'ok' }] } }] },
    });

    await provider('k').complete(request, new AbortController().signal);

    const body = (await calls[0]?.json()) as {
      system_instruction: { parts: { text: string }[] };
      contents: { role: string; parts: { text: string }[] }[];
      generationConfig: { temperature: number; maxOutputTokens: number };
    };

    assert.match(body.system_instruction.parts[0]?.text ?? '', /price/i);
    assert.equal(body.contents[0]?.role, 'user');
    assert.match(body.contents[0]?.parts[0]?.text ?? '', /what time do you open/i);
    assert.equal(body.generationConfig.temperature, 0.2);
    assert.equal(body.generationConfig.maxOutputTokens, 300);
  });

  it('joins every part of the answer', async () => {
    stub({
      body: {
        modelVersion: 'gemini-2.5-flash-001',
        candidates: [{ content: { parts: [{ text: 'We open ' }, { text: 'at 9am.' }] } }],
      },
    });

    const completion = await provider('k').complete(request, new AbortController().signal);

    assert.equal(completion.text, 'We open at 9am.');
    assert.equal(completion.confidence, 1);
    // The version the API reports, not the one we asked for: the audit
    // trail should record which model actually answered.
    assert.equal(completion.model, 'gemini-2.5-flash-001');
  });

  it('trims a reply to the character ceiling', async () => {
    stub({ body: { candidates: [{ content: { parts: [{ text: 'x'.repeat(900) }] } }] } });

    const completion = await provider('k').complete(
      { ...request, maxChars: 50 },
      new AbortController().signal,
    );

    assert.equal(completion.text?.length, 50);
  });

  it('reports a decline, not a failure, when a safety filter removes the answer', async () => {
    // Gemini drops `candidates` entirely rather than returning an error.
    stub({ body: { modelVersion: 'gemini-2.5-flash' } });

    const completion = await provider('k').complete(request, new AbortController().signal);

    assert.equal(completion.text, null);
    assert.equal(completion.confidence, 0);
  });

  it('treats 429 as retryable, so the pool fails over on the free tier', async () => {
    stub({ status: 429, body: { error: { message: 'quota' } } });

    await assert.rejects(
      () => provider('k').complete(request, new AbortController().signal),
      (error: unknown) =>
        error instanceof ModelError && error.retryable === true && error.status === 429,
    );
  });

  it('treats 500 as retryable and 400 as ours to fix', async () => {
    stub({ status: 503, body: {} });
    await assert.rejects(
      () => provider('k').complete(request, new AbortController().signal),
      (error: unknown) => error instanceof ModelError && error.retryable === true,
    );

    stub({ status: 400, body: {} });
    await assert.rejects(
      () => provider('k').complete(request, new AbortController().signal),
      (error: unknown) => error instanceof ModelError && error.retryable === false,
    );
  });

  it('treats an unreadable body as retryable', async () => {
    stub({ body: { candidates: 'not an array' } });

    await assert.rejects(
      () => provider('k').complete(request, new AbortController().signal),
      (error: unknown) => error instanceof ModelError && error.retryable === true,
    );
  });

  it('turns a network failure into a retryable error', async () => {
    globalThis.fetch = (() => Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof fetch;

    await assert.rejects(
      () => provider('k').complete(request, new AbortController().signal),
      (error: unknown) => error instanceof ModelError && error.retryable === true,
    );
  });
});

/**
 * Gemini 2.5 and 3.x reason before answering out of `maxOutputTokens`.
 * Measured against the live API on gemini-3.5-flash with a 450-token
 * budget: 433 thinking, 12 answer, finishReason MAX_TOKENS, and the reply
 * reaching the customer was "A haircut and styling for women is Rs 800.
 * Please".
 */
describe('thinking budget', () => {
  async function configSentFor(model: string): Promise<Record<string, unknown>> {
    const { calls } = stub({
      body: { candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] },
    });
    await new GeminiChatProvider({
      apiKey: 'k',
      model,
      timeoutMs: 5_000,
      baseUrl: BASE,
    }).complete(request, AbortSignal.timeout(5_000));
    const body = JSON.parse(await calls[0]!.text()) as {
      generationConfig: Record<string, unknown>;
    };
    return body.generationConfig;
  }

  it('turns thinking off for a 3.x model, so the budget pays for the answer', async () => {
    const config = await configSentFor('gemini-3.5-flash');
    assert.deepEqual(config.thinkingConfig, { thinkingBudget: 0 });
  });

  it('turns thinking off for a 2.5 model', async () => {
    const config = await configSentFor('gemini-2.5-flash');
    assert.deepEqual(config.thinkingConfig, { thinkingBudget: 0 });
  });

  /** Older models reject the field, and a 400 fails the whole reply over. */
  it('does not send the field to a model that would reject it', async () => {
    const config = await configSentFor('gemini-1.5-flash');
    assert.equal('thinkingConfig' in config, false);
  });

  /**
   * Measured against the live API: gemini-3.5-flash-lite answers "Request
   * contains an invalid argument" when sent this field, and spends 0
   * thinking tokens when it is left out. Lite is the usual choice for a
   * backup model, so getting this wrong kills the fallback on every call
   * and shows only once the primary is already failing.
   */
  it('does not send the field to a lite model, which refuses it', async () => {
    const config = await configSentFor('gemini-3.5-flash-lite');
    assert.equal('thinkingConfig' in config, false);
  });

  it('does not send it to a 2.5 lite model either', async () => {
    const config = await configSentFor('gemini-2.5-flash-lite');
    assert.equal('thinkingConfig' in config, false);
  });

  it('still asks for the character budget it was given', async () => {
    const config = await configSentFor('gemini-3.5-flash');
    assert.equal(config.maxOutputTokens, Math.ceil(request.maxChars / 2));
  });
});
