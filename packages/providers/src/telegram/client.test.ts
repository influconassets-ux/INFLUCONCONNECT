import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { TelegramClient, TelegramError } from './client.ts';

/**
 * Talking to Telegram.
 *
 * These tests exist because of one bug that reached a demo: `setWebhook`
 * was routed through the same response parser as `sendMessage`, which
 * insists the result carries a message id and a chat. Telegram answers
 * `{"ok": true, "result": true}`, so a webhook Telegram had *accepted* was
 * reported as a response we could not read — and the channel sat in error
 * with a message nobody could act on.
 *
 * Every method here is checked against the shape Telegram actually
 * returns, which differs per method, and every refusal is checked for
 * whether it carries Telegram's own words back to whoever has to read them.
 */

/** A fetch that answers once with the given status and JSON body. */
function stubFetch(status: number, body: unknown): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
}

/** A token shaped the way BotFather issues them. Not a real one. */
const TOKEN = '1234567890:AAEtesttokentestokentesttoken1234567';

describe('setWebhook', () => {
  it('accepts the shape Telegram actually returns', async () => {
    const client = new TelegramClient({
      botToken: TOKEN,
      fetchImpl: stubFetch(200, { ok: true, result: true, description: 'Webhook was set' }),
    });

    // The assertion is that this does not throw. Before the fix it threw
    // 'Telegram sent a response we could not read' on a successful call.
    await client.setWebhook('https://example.test/webhooks/telegram/1', 'a'.repeat(32));
  });

  it('carries Telegram’s own words back on a refusal', async () => {
    const client = new TelegramClient({
      botToken: TOKEN,
      fetchImpl: stubFetch(400, {
        ok: false,
        error_code: 400,
        description: 'Bad Request: bad webhook: An HTTPS URL must be provided for webhook',
      }),
    });

    await assert.rejects(
      () => client.setWebhook('http://localhost:4000/webhooks/telegram/1', 'a'.repeat(32)),
      (error: unknown) => {
        assert.ok(error instanceof TelegramError);
        // The detail is the whole point: "Telegram refused the request" is
        // not something an operator can act on, and this is.
        assert.match(error.options.detail ?? '', /An HTTPS URL must be provided/);
        assert.equal(error.retryable, false);
        return true;
      },
    );
  });

  it('does not retry a refusal Telegram will refuse again', async () => {
    const client = new TelegramClient({
      botToken: TOKEN,
      fetchImpl: stubFetch(403, { ok: false, error_code: 403, description: 'Forbidden' }),
    });

    await assert.rejects(
      () => client.setWebhook('https://example.test/hook', 'a'.repeat(32)),
      (error: unknown) => error instanceof TelegramError && error.retryable === false,
    );
  });

  it('retries when the failure is Telegram’s own', async () => {
    const client = new TelegramClient({
      botToken: TOKEN,
      fetchImpl: stubFetch(503, { ok: false, description: 'Service Unavailable' }),
    });

    await assert.rejects(
      () => client.setWebhook('https://example.test/hook', 'a'.repeat(32)),
      (error: unknown) => error instanceof TelegramError && error.retryable === true,
    );
  });
});

describe('getMe', () => {
  it('reads the bot id and username', async () => {
    const client = new TelegramClient({
      botToken: TOKEN,
      fetchImpl: stubFetch(200, {
        ok: true,
        result: { id: 7845120931, is_bot: true, username: 'Anorasaloon_bot' },
      }),
    });

    const me = await client.getMe();

    // Kept as text: Telegram's ids are signed 64-bit and already past what
    // a browser parses exactly.
    assert.equal(me.id, '7845120931');
    assert.equal(typeof me.id, 'string');
    assert.equal(me.username, 'Anorasaloon_bot');
  });

  it('refuses a token Telegram does not recognise', async () => {
    const client = new TelegramClient({
      botToken: TOKEN,
      fetchImpl: stubFetch(401, { ok: false, error_code: 401, description: 'Unauthorized' }),
    });

    await assert.rejects(() => client.getMe(), TelegramError);
  });
});

describe('sendText', () => {
  it('returns an id matching how inbound ids are formed', async () => {
    const client = new TelegramClient({
      botToken: TOKEN,
      fetchImpl: stubFetch(200, {
        ok: true,
        result: { message_id: 55, chat: { id: 123456789 } },
      }),
    });

    const result = await client.sendText('123456789', 'We open at nine.');

    assert.equal(result.externalId, '123456789:55');
  });

  it('says how long to wait when Telegram rate-limits us', async () => {
    const client = new TelegramClient({
      botToken: TOKEN,
      fetchImpl: stubFetch(429, {
        ok: false,
        error_code: 429,
        description: 'Too Many Requests: retry after 30',
        parameters: { retry_after: 30 },
      }),
    });

    await assert.rejects(
      () => client.sendText('123', 'hello'),
      (error: unknown) => {
        assert.ok(error instanceof TelegramError);
        assert.equal(error.retryable, true);
        assert.equal(error.options.retryAfterSeconds, 30);
        return true;
      },
    );
  });
});
