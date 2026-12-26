import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { readTelegramUpdate } from './payload.ts';

/**
 * What the bot does with everything Telegram posts at it.
 *
 * Most of these cases are not a customer writing to us, and the point of
 * each is that the endpoint stays quiet rather than erroring. Telegram
 * retries an update until the webhook answers 2xx, so a parser that throws
 * on an unfamiliar event turns one unread reaction into an endless retry.
 */

function update(message: Record<string, unknown>): unknown {
  return { update_id: 1, message };
}

const BASE = {
  message_id: 42,
  date: 1798300000,
  chat: { id: 123456789, type: 'private' },
  from: { first_name: 'Riya', last_name: 'Sharma' },
};

describe('reading a Telegram update', () => {
  it('reads a plain text message', () => {
    const read = readTelegramUpdate(update({ ...BASE, text: 'Are you open on Sunday?' }));

    assert.ok(read);
    assert.equal(read.text, 'Are you open on Sunday?');
    assert.equal(read.kind, 'text');
    assert.equal(read.chatId, '123456789');
    assert.equal(read.senderName, 'Riya Sharma');
  });

  it('builds an id that is unique per chat, for saving once', () => {
    const read = readTelegramUpdate(update({ ...BASE, text: 'hello' }));
    assert.equal(read?.externalId, '123456789:42');
  });

  it('reads Telegram\u2019s own send time, not ours', () => {
    const read = readTelegramUpdate(update({ ...BASE, text: 'hello' }));
    assert.equal(read?.sentAt.toISOString(), new Date(1798300000 * 1000).toISOString());
  });

  it('keeps ids as text, because Telegram\u2019s exceed what a browser parses', () => {
    const read = readTelegramUpdate(
      update({ ...BASE, chat: { id: 7284639201847362, type: 'private' }, text: 'hi' }),
    );
    assert.equal(typeof read?.chatId, 'string');
  });

  it('falls back to the username when there is no name', () => {
    const read = readTelegramUpdate(update({ ...BASE, from: { username: 'riya' }, text: 'hi' }));
    assert.equal(read?.senderName, '@riya');
  });

  it('has no name rather than an empty one', () => {
    const read = readTelegramUpdate(update({ ...BASE, from: {}, text: 'hi' }));
    assert.equal(read?.senderName, null);
  });

  it('takes the caption as the text of a photo', () => {
    const read = readTelegramUpdate(
      update({
        ...BASE,
        photo: [{ file_id: 'small' }, { file_id: 'large' }],
        caption: 'Is this style possible?',
      }),
    );

    assert.equal(read?.kind, 'photo');
    assert.equal(read?.text, 'Is this style possible?');
    // The last size is the largest, which is the one worth keeping.
    assert.equal(read?.fileId, 'large');
  });

  it('reads a voice note as one, so 1.4.6 can find it later', () => {
    const read = readTelegramUpdate(update({ ...BASE, voice: { file_id: 'v1' } }));
    assert.equal(read?.kind, 'voice');
    assert.equal(read?.fileId, 'v1');
  });

  it('ignores another bot, so two bots cannot talk to each other forever', () => {
    const read = readTelegramUpdate(
      update({ ...BASE, from: { first_name: 'Helper', is_bot: true }, text: 'hello' }),
    );
    assert.equal(read, null);
  });

  it('ignores an edit, because the transcript is a record', () => {
    const read = readTelegramUpdate({
      update_id: 2,
      edited_message: { ...BASE, text: 'actually, Monday' },
    });
    assert.equal(read, null);
  });

  it('ignores an update with nothing readable and nothing to fetch', () => {
    const read = readTelegramUpdate(update({ ...BASE, poll: { id: '9' } }));
    assert.equal(read, null);
  });

  it('returns null for updates it does not handle, rather than throwing', () => {
    for (const body of [
      {},
      { update_id: 3 },
      { update_id: 4, my_chat_member: { chat: { id: 1 } } },
      { update_id: 5, callback_query: { id: 'cb' } },
      null,
      'not an object',
      [],
    ]) {
      assert.equal(readTelegramUpdate(body), null);
    }
  });

  it('survives a body missing the fields it needs', () => {
    assert.equal(readTelegramUpdate({ message: { text: 'no chat, no id' } }), null);
  });
});
