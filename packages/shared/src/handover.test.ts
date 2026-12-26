import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  DEFAULT_INBOX_SETTINGS,
  isSensitive,
  readInboxSettings,
  reviewTakeover,
  waitingTooLong,
  type HeldConversation,
  type InboxSettings,
} from './handover.ts';

const NOW = new Date('2026-12-25T12:00:00.000Z');

function minutesAgo(minutes: number): Date {
  return new Date(NOW.getTime() - minutes * 60_000);
}

function held(overrides: Partial<HeldConversation> = {}): HeldConversation {
  return {
    staffHandling: true,
    aiDisabled: true,
    handoverReason: 'staff_initiated',
    staffLastActivityAt: minutesAgo(1),
    awaitingReplySince: minutesAgo(1),
    ...overrides,
  };
}

const settings: InboxSettings = DEFAULT_INBOX_SETTINGS;

describe('reviewTakeover', () => {
  it('leaves an attentive staff member alone', () => {
    assert.deepEqual(reviewTakeover(held(), settings, NOW), { kind: 'none' });
  });

  it('does nothing when no reply is owed, however long the holder is idle', () => {
    // The commonest real state: the conversation is finished and nobody
    // closed it. Returning it to the AI would make the AI speak last, to
    // nobody, for no reason.
    const conversation = held({
      awaitingReplySince: null,
      staffLastActivityAt: minutesAgo(600),
    });

    assert.deepEqual(reviewTakeover(conversation, settings, NOW), { kind: 'none' });
  });

  it('alerts once the holder has been idle past the alert window', () => {
    const conversation = held({ staffLastActivityAt: minutesAgo(6) });

    assert.deepEqual(reviewTakeover(conversation, settings, NOW), {
      kind: 'alert-staff-idle',
      idleMinutes: 6,
    });
  });

  it('returns the conversation to the AI once the return window passes', () => {
    const conversation = held({ staffLastActivityAt: minutesAgo(15) });

    assert.deepEqual(reviewTakeover(conversation, settings, NOW), {
      kind: 'return-to-ai',
      idleMinutes: 15,
    });
  });

  it('treats the return boundary as inclusive', () => {
    // A customer waiting exactly as long as the configured limit is waiting
    // too long. Erring the other way means the limit never quite fires.
    const atBoundary = reviewTakeover(held({ staffLastActivityAt: minutesAgo(15) }), settings, NOW);
    const justInside = reviewTakeover(
      held({ staffLastActivityAt: minutesAgo(14.9) }),
      settings,
      NOW,
    );

    assert.equal(atBoundary.kind, 'return-to-ai');
    assert.equal(justInside.kind, 'alert-staff-idle');
  });

  it('never returns a complaint to the AI, however long it waits', () => {
    const conversation = held({
      handoverReason: 'refund_or_complaint',
      staffLastActivityAt: minutesAgo(600),
    });

    assert.deepEqual(reviewTakeover(conversation, settings, NOW), {
      kind: 'escalate-to-owner',
      idleMinutes: 600,
    });
  });

  it('never returns a safety risk to the AI', () => {
    const conversation = held({
      handoverReason: 'safety_risk',
      staffLastActivityAt: minutesAgo(90),
    });

    assert.deepEqual(reviewTakeover(conversation, settings, NOW).kind, 'escalate-to-owner');
  });

  it('never returns a conversation where the customer asked for a human', () => {
    const conversation = held({
      handoverReason: 'customer_requested',
      staffLastActivityAt: minutesAgo(90),
    });

    assert.equal(reviewTakeover(conversation, settings, NOW).kind, 'escalate-to-owner');
  });

  it('does return a low-confidence handover: the AI was unsure, not unwelcome', () => {
    const conversation = held({
      handoverReason: 'low_confidence',
      staffLastActivityAt: minutesAgo(20),
    });

    assert.equal(reviewTakeover(conversation, settings, NOW).kind, 'return-to-ai');
  });

  it('only alerts when the business has turned auto-return off', () => {
    const conversation = held({ staffLastActivityAt: minutesAgo(600) });
    const manual: InboxSettings = { ...settings, autoReturnToAi: false };

    assert.deepEqual(reviewTakeover(conversation, manual, NOW), {
      kind: 'alert-staff-idle',
      idleMinutes: 600,
    });
  });

  it('ignores a conversation nobody is holding and the assistant still has', () => {
    // aiDisabled false is the point: no person holds it and the assistant
    // has not given up either, so there is nothing to hand back.
    const conversation = held({
      staffHandling: false,
      aiDisabled: false,
      staffLastActivityAt: minutesAgo(600),
    });

    assert.deepEqual(reviewTakeover(conversation, settings, NOW), { kind: 'none' });
  });

  it('measures idleness from the wait when no activity was recorded', () => {
    const conversation = held({
      staffLastActivityAt: null,
      awaitingReplySince: minutesAgo(30),
    });

    assert.deepEqual(reviewTakeover(conversation, settings, NOW), {
      kind: 'return-to-ai',
      idleMinutes: 30,
    });
  });
});

describe('waitingTooLong', () => {
  it('is false when nobody is waiting', () => {
    assert.deepEqual(waitingTooLong(null, settings, NOW), false);
  });

  it('is false inside the window', () => {
    assert.equal(waitingTooLong(minutesAgo(4), settings, NOW), false);
  });

  it('is true at the window', () => {
    assert.equal(waitingTooLong(minutesAgo(5), settings, NOW), true);
  });
});

describe('isSensitive', () => {
  it('has no opinion about an absent reason', () => {
    assert.equal(isSensitive(null), false);
  });

  it('protects complaints, safety risks and explicit requests for a human', () => {
    assert.equal(isSensitive('refund_or_complaint'), true);
    assert.equal(isSensitive('safety_risk'), true);
    assert.equal(isSensitive('customer_requested'), true);
  });

  it('does not protect the AI simply being unsure', () => {
    assert.equal(isSensitive('low_confidence'), false);
    assert.equal(isSensitive('no_source'), false);
    assert.equal(isSensitive('model_unavailable'), false);
  });
});

describe('readInboxSettings', () => {
  it('falls back completely for a missing value', () => {
    assert.deepEqual(readInboxSettings(undefined), DEFAULT_INBOX_SETTINGS);
    assert.deepEqual(readInboxSettings(null), DEFAULT_INBOX_SETTINGS);
    assert.deepEqual(readInboxSettings('nonsense'), DEFAULT_INBOX_SETTINGS);
  });

  it('keeps valid stored values', () => {
    assert.deepEqual(
      readInboxSettings({
        waitingAlertMinutes: 2,
        staffIdleAlertMinutes: 10,
        autoReturnToAi: false,
        autoReturnMinutes: 45,
      }),
      {
        waitingAlertMinutes: 2,
        staffIdleAlertMinutes: 10,
        autoReturnToAi: false,
        autoReturnMinutes: 45,
      },
    );
  });

  it('refuses a zero return window rather than releasing every takeover at once', () => {
    const result = readInboxSettings({ autoReturnMinutes: 0 });

    assert.equal(result.autoReturnMinutes, DEFAULT_INBOX_SETTINGS.autoReturnMinutes);
  });

  it('keeps the return window later than the alert', () => {
    const result = readInboxSettings({ staffIdleAlertMinutes: 30, autoReturnMinutes: 10 });

    assert.ok(result.autoReturnMinutes > result.staffIdleAlertMinutes);
  });

  it('rejects an absurd window rather than trusting it', () => {
    assert.equal(
      readInboxSettings({ waitingAlertMinutes: 100_000 }).waitingAlertMinutes,
      DEFAULT_INBOX_SETTINGS.waitingAlertMinutes,
    );
  });
});

describe('reviewTakeover: a handover nobody picked up', () => {
  // The assistant handing over on its own cannot set staff_handling —
  // conversation_takeover_shape needs a named holder — so it leaves the
  // state alone and switches itself off. Nothing was watching for that,
  // and the assistant stayed off for good.
  function unclaimed(overrides: Partial<HeldConversation> = {}): HeldConversation {
    return {
      staffHandling: false,
      aiDisabled: true,
      handoverReason: 'no_source',
      staffLastActivityAt: null,
      awaitingReplySince: minutesAgo(1),
      ...overrides,
    };
  }

  it('leaves it alone while it is still fresh', () => {
    assert.deepEqual(reviewTakeover(unclaimed(), settings, NOW), { kind: 'none' });
  });

  it('hands it back to the assistant once the return window passes', () => {
    const conversation = unclaimed({
      awaitingReplySince: minutesAgo(settings.autoReturnMinutes + 1),
    });
    assert.equal(reviewTakeover(conversation, settings, NOW).kind, 'return-to-ai');
  });

  it('never hands back a conversation the customer asked a human for', () => {
    const conversation = unclaimed({
      handoverReason: 'customer_requested',
      awaitingReplySince: minutesAgo(settings.autoReturnMinutes + 1),
    });
    assert.notEqual(reviewTakeover(conversation, settings, NOW).kind, 'return-to-ai');
  });

  it('ignores a healthy conversation the assistant is still handling', () => {
    const conversation = unclaimed({
      aiDisabled: false,
      awaitingReplySince: minutesAgo(settings.autoReturnMinutes + 1),
    });
    assert.deepEqual(reviewTakeover(conversation, settings, NOW), { kind: 'none' });
  });
});
