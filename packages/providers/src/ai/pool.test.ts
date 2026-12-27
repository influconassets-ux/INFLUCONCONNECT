import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ExtractiveChatProvider } from './extractive.ts';
import { ModelPool } from './pool.ts';
import { chatProviderFor, defaultModel } from './select.ts';
import { buildSourceBlock, buildSystemPrompt, buildUserPrompt } from './prompt.ts';
import type { ChatProvider, Completion, CompletionRequest } from './types.ts';

function request(overrides: Partial<CompletionRequest> = {}): CompletionRequest {
  return {
    question: 'How much is the signature package?',
    sources: [
      {
        chunkId: 'c1',
        content: 'Signature package: Rs 1200, including tax. Takes about ninety minutes.',
        sourceTitle: 'Price list',
        locator: 'page 1',
        score: 0.8,
      },
    ],
    history: [],
    language: 'en',
    tone: 'warm and brief',
    systemRules: '',
    maxChars: 900,
    ...overrides,
  };
}

class Stub implements ChatProvider {
  readonly name: string;
  readonly configured: boolean;
  private readonly behaviour: 'answer' | 'decline' | 'throw';

  constructor(name: string, configured: boolean, behaviour: 'answer' | 'decline' | 'throw') {
    this.name = name;
    this.configured = configured;
    this.behaviour = behaviour;
  }

  complete(): Promise<Completion> {
    if (this.behaviour === 'throw') return Promise.reject(new Error('down'));
    return Promise.resolve({
      text: this.behaviour === 'answer' ? `answer from ${this.name}` : null,
      confidence: this.behaviour === 'answer' ? 0.9 : 0,
      model: this.name,
    });
  }
}

const signal = new AbortController().signal;

describe('ModelPool', () => {
  it('uses the first provider that answers', async () => {
    const pool = new ModelPool([
      new Stub('primary', true, 'answer'),
      new Stub('backup', true, 'answer'),
    ]);
    const result = await pool.complete(request(), signal);

    assert.equal(result.text, 'answer from primary');
    assert.equal(result.available, true);
    assert.equal(result.attempts.length, 1);
  });

  it('falls back to the backup when the main model is off', async () => {
    const pool = new ModelPool([
      new Stub('primary', true, 'throw'),
      new Stub('backup', true, 'answer'),
    ]);
    const result = await pool.complete(request(), signal);

    assert.equal(result.text, 'answer from backup');
    assert.deepEqual(
      result.attempts.map((attempt) => attempt.outcome),
      ['failed', 'answered'],
    );
  });

  it('skips an unconfigured provider without calling it', async () => {
    const pool = new ModelPool([
      new Stub('primary', false, 'answer'),
      new Stub('backup', true, 'answer'),
    ]);
    const result = await pool.complete(request(), signal);

    assert.equal(result.text, 'answer from backup');
    assert.equal(result.attempts[0]?.outcome, 'skipped');
  });

  it('reports unavailable when every provider failed', async () => {
    const pool = new ModelPool([
      new Stub('primary', true, 'throw'),
      new Stub('backup', true, 'throw'),
    ]);
    const result = await pool.complete(request(), signal);

    assert.equal(result.text, null);
    assert.equal(result.available, false);
  });

  it('does not report an outage when a provider simply declined', async () => {
    const pool = new ModelPool([new Stub('only', true, 'decline')]);
    const result = await pool.complete(request(), signal);

    assert.equal(result.text, null);
    assert.equal(result.available, true);
  });

  it('answers from approved content with no model at all', async () => {
    const pool = new ModelPool([
      new Stub('primary', false, 'answer'),
      new ExtractiveChatProvider(),
    ]);
    const result = await pool.complete(request(), signal);

    assert.equal(result.model, 'extractive');
    assert.match(result.text ?? '', /Rs 1200/);
    // Capped, so an extractive answer waits for a person by default.
    assert.ok(result.confidence <= 0.7);
  });
});

describe('ExtractiveChatProvider', () => {
  const provider = new ExtractiveChatProvider();

  it('declines when retrieval found nothing worth quoting', async () => {
    const weak = await provider.complete(
      request({ sources: [{ ...request().sources[0]!, score: 0.1 }] }),
    );
    assert.equal(weak.text, null);
  });

  it('declines when there is no source at all', async () => {
    const none = await provider.complete(request({ sources: [] }));
    assert.equal(none.text, null);
  });

  it('answers in the language of the question', async () => {
    const hinglish = await provider.complete(request({ language: 'hi-en' }));
    assert.match(hinglish.text ?? '', /^Is baare mein/);
  });

  it('never ends mid-sentence', async () => {
    const long = await provider.complete(
      request({
        maxChars: 230,
        sources: [
          {
            ...request().sources[0]!,
            content:
              'The signature package is Rs 1200. It takes ninety minutes. Booking ahead is advised on weekends. Parking is free behind the building and the entrance is on 4th Cross.',
          },
        ],
      }),
    );

    assert.ok((long.text ?? '').length <= 230);
    assert.match(long.text ?? '', /[.!?]$/);
  });

  it('says nothing rather than half a condition it cannot fit', async () => {
    const tiny = await provider.complete(
      request({
        maxChars: 210,
        sources: [
          {
            ...request().sources[0]!,
            content: `Refunds are given only in the circumstances set out in full here: ${'x'.repeat(400)}.`,
          },
        ],
      }),
    );

    // Nothing at all, rather than a lead-in with no answer after it.
    assert.equal(tiny.text, null);
  });
});

describe('the prompt', () => {
  it('numbers the sources so a reply can cite them', () => {
    const block = buildSourceBlock(request());
    assert.match(block, /^\[1\] Price list \(page 1\)/);
  });

  it('says so plainly when nothing matched', () => {
    assert.match(buildSourceBlock(request({ sources: [] })), /no approved content/);
  });

  it('holds the source block to a budget, keeping the best first', () => {
    const many = Array.from({ length: 40 }, (_, index) => ({
      chunkId: `c${String(index)}`,
      content: 'y'.repeat(500),
      sourceTitle: `Source ${String(index)}`,
      locator: null,
      score: 1 - index / 100,
    }));

    const block = buildSourceBlock(request({ sources: many }));
    assert.ok(block.length <= 6_200, `source block was ${String(block.length)} characters`);
    assert.match(block, /\[1\] Source 0/);
  });

  it('asks for the right script for each language', () => {
    assert.match(buildSystemPrompt(request({ language: 'hi' })), /Devanagari/);
    assert.match(buildSystemPrompt(request({ language: 'hi-en' })), /Latin alphabet/);
    assert.match(buildSystemPrompt(request({ language: 'en' })), /Reply in English/);
  });

  it('forbids unsourced prices in the instructions as well as in the rules', () => {
    assert.match(buildSystemPrompt(request()), /Never state a price/);
  });

  it('carries the business tone and its own rules', () => {
    const prompt = buildSystemPrompt(request({ systemRules: 'Never discuss other salons.' }));
    assert.match(prompt, /warm and brief/);
    assert.match(prompt, /Never discuss other salons/);
  });

  it('includes recent turns but not the whole history', () => {
    const history = Array.from({ length: 12 }, (_, index) => ({
      who: index % 2 === 0 ? ('customer' as const) : ('business' as const),
      text: `turn ${String(index)}`,
    }));

    const prompt = buildUserPrompt(request({ history }));
    assert.match(prompt, /turn 11/);
    assert.doesNotMatch(prompt, /turn 0\b/);
  });
});

describe('defaultModel', () => {
  it('names Anthropic when that key is present', () => {
    assert.equal(defaultModel({ anthropicApiKey: 'k', timeoutMs: 1 }), 'claude-sonnet-5-6');
  });

  it('names Anthropic when both keys are present', () => {
    assert.equal(
      defaultModel({ anthropicApiKey: 'k', googleAiApiKey: 'g', timeoutMs: 1 }),
      'claude-sonnet-5-6',
    );
  });

  /**
   * The bug this prevents: a deployment holding only a Google key would
   * default every new workspace to a vendor it has no key for, the pool
   * would skip it, and every customer would be answered by the extractive
   * provider quoting source text back at them.
   */
  it('names Gemini when only the Google key is present', () => {
    assert.equal(defaultModel({ googleAiApiKey: 'g', timeoutMs: 1 }), 'gemini-3.5-flash');
  });

  it('routes its own answer to a configured provider', () => {
    const keys = { googleAiApiKey: 'g', timeoutMs: 1 };
    assert.equal(chatProviderFor(defaultModel(keys), keys).configured, true);
  });
});
