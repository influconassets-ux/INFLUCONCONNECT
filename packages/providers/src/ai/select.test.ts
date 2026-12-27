import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { chatProviderFor } from './select.ts';
import { AnthropicChatProvider } from './anthropic.ts';
import { GeminiChatProvider } from './gemini.ts';

const keys = { anthropicApiKey: 'a', googleAiApiKey: 'g', timeoutMs: 1_000 };

describe('chatProviderFor', () => {
  it('routes a Gemini model to Google', () => {
    const provider = chatProviderFor('gemini-2.5-flash', keys);
    assert.ok(provider instanceof GeminiChatProvider);
    assert.equal(provider.name, 'gemini-2.5-flash');
  });

  it('routes everything else to Anthropic', () => {
    const provider = chatProviderFor('claude-haiku-5-5', keys);
    assert.ok(provider instanceof AnthropicChatProvider);
    assert.equal(provider.name, 'claude-haiku-5-5');
  });

  it('gives each vendor only its own key', () => {
    // A provider reports itself configured from the key it was handed, so
    // this is how we can tell the wrong key was not passed along.
    assert.equal(
      chatProviderFor('gemini-2.5-flash', { anthropicApiKey: 'a', timeoutMs: 1_000 }).configured,
      false,
      'Gemini must not be configured by an Anthropic key',
    );
    assert.equal(
      chatProviderFor('claude-haiku-5-5', { googleAiApiKey: 'g', timeoutMs: 1_000 }).configured,
      false,
      'Anthropic must not be configured by a Google key',
    );
  });

  it('reports configured when the matching key is present', () => {
    assert.equal(chatProviderFor('gemini-2.5-flash', keys).configured, true);
    assert.equal(chatProviderFor('claude-haiku-5-5', keys).configured, true);
  });
});
