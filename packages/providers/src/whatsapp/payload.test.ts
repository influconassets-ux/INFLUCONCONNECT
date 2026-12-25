import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { metaWebhookSchema, normaliseMetaWebhook, normalisePhone } from './payload.ts';

const receivedAt = new Date('2026-12-25T12:00:00.000Z');

function parse(body: unknown) {
  const result = metaWebhookSchema.safeParse(body);
  assert.equal(result.success, true, 'payload should parse');
  return normaliseMetaWebhook(result.data!, receivedAt);
}

function envelope(value: Record<string, unknown>) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: '100', changes: [{ field: 'messages', value }] }],
  };
}

describe('WhatsApp inbound payloads (CH-01, task 1.2.1)', () => {
  it('normalises a text message', () => {
    const result = parse(
      envelope({
        messaging_product: 'whatsapp',
        metadata: { phone_number_id: '55501' },
        contacts: [{ wa_id: '919876543210', profile: { name: 'Riya' } }],
        messages: [
          {
            id: 'wamid.ABC',
            from: '919876543210',
            timestamp: '1766664000',
            type: 'text',
            text: { body: 'Kal appointment milega?' },
          },
        ],
      }),
    );

    assert.equal(result.messages.length, 1);
    const message = result.messages[0]!;
    assert.equal(message.externalId, 'wamid.ABC');
    assert.equal(message.phoneNumberId, '55501');
    assert.equal(message.fromPhone, '+919876543210');
    assert.equal(message.profileName, 'Riya');
    assert.equal(message.kind, 'text');
    assert.equal(message.text, 'Kal appointment milega?');
  });

  it('marks a voice note, which the AI reads through speech-to-text (AI-06)', () => {
    const result = parse(
      envelope({
        metadata: { phone_number_id: '55501' },
        messages: [
          {
            id: 'wamid.VOICE',
            from: '919876543210',
            timestamp: '1766664000',
            type: 'audio',
            audio: { id: 'media-1', mime_type: 'audio/ogg', voice: true },
          },
        ],
      }),
    );

    const message = result.messages[0]!;
    assert.equal(message.kind, 'audio');
    assert.equal(message.isVoiceNote, true);
    assert.equal(message.mediaId, 'media-1');
  });

  it('keeps an unsupported type rather than dropping it from the transcript', () => {
    const result = parse(
      envelope({
        metadata: { phone_number_id: '55501' },
        messages: [
          { id: 'wamid.STICKER', from: '919876543210', timestamp: '1766664000', type: 'sticker' },
        ],
      }),
    );

    assert.equal(result.messages[0]!.kind, 'unsupported');
  });

  it('refuses to attribute a message with no phone_number_id', () => {
    // Without the routing key there is no way to tell whose inbox this
    // belongs in, and guessing is how one business sees another's chats.
    const result = parse(
      envelope({
        messages: [
          {
            id: 'wamid.X',
            from: '919876543210',
            timestamp: '1766664000',
            type: 'text',
            text: { body: 'hi' },
          },
        ],
      }),
    );

    assert.equal(result.messages.length, 0);
    assert.ok(result.skipped > 0);
  });

  it('maps delivery receipts, including the failure detail', () => {
    const result = parse(
      envelope({
        metadata: { phone_number_id: '55501' },
        statuses: [
          { id: 'wamid.OUT1', status: 'delivered', timestamp: '1766664000' },
          {
            id: 'wamid.OUT2',
            status: 'failed',
            timestamp: '1766664060',
            errors: [{ code: 131_047, title: 'Re-engagement message' }],
          },
        ],
      }),
    );

    assert.equal(result.statuses.length, 2);
    assert.equal(result.statuses[0]!.state, 'delivered');
    assert.equal(result.statuses[1]!.state, 'failed');
    assert.equal(result.statuses[1]!.errorCode, '131047');
  });

  it('skips status values that are not delivery outcomes', () => {
    const result = parse(
      envelope({
        metadata: { phone_number_id: '55501' },
        statuses: [{ id: 'wamid.OUT3', status: 'warning', timestamp: '1766664000' }],
      }),
    );

    assert.equal(result.statuses.length, 0);
    assert.equal(result.skipped, 1);
  });

  it('falls back to the receive time for an absurd timestamp', () => {
    const result = parse(
      envelope({
        metadata: { phone_number_id: '55501' },
        messages: [
          {
            id: 'wamid.T',
            from: '919876543210',
            timestamp: '0',
            type: 'text',
            text: { body: 'hi' },
          },
        ],
      }),
    );

    // An Invalid Date here would be written straight into a timestamp column.
    assert.equal(result.messages[0]!.sentAt.getTime(), receivedAt.getTime());
  });

  it('rejects an oversized text body instead of storing it', () => {
    const tooLong = {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: '55501' },
                messages: [
                  {
                    id: 'wamid.BIG',
                    from: '919876543210',
                    timestamp: '1766664000',
                    type: 'text',
                    text: { body: 'x'.repeat(9_000) },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    assert.equal(metaWebhookSchema.safeParse(tooLong).success, false);
  });

  it('never throws on an empty or unfamiliar event', () => {
    const result = parse(envelope({ metadata: { phone_number_id: '55501' } }));

    assert.equal(result.messages.length, 0);
    assert.equal(result.skipped, 1);
  });

  it('converts a wa_id to E.164, which the contact table requires', () => {
    assert.equal(normalisePhone('919876543210'), '+919876543210');
    assert.equal(normalisePhone('+91 98765 43210'), '+919876543210');
  });
});
