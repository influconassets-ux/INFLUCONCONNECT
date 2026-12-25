import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { canSend, serviceWindow, SERVICE_WINDOW_MS } from './service-window.ts';

const now = new Date('2026-12-25T12:00:00.000Z');
const minutesAgo = (n: number) => new Date(now.getTime() - n * 60_000);

describe('24-hour service window (CH-01, task 1.2.3)', () => {
  it('is open while the customer message is under 24 hours old', () => {
    const state = serviceWindow({
      channelKind: 'whatsapp',
      lastCustomerMessageAt: minutesAgo(23 * 60),
      now,
    });

    assert.equal(state.applies, true);
    assert.equal(state.open, true);
    assert.equal(state.msRemaining, 60 * 60 * 1000);
  });

  it('shuts exactly at 24 hours, not a moment later', () => {
    const exactlyOnTheBoundary = new Date(now.getTime() - SERVICE_WINDOW_MS);

    const state = serviceWindow({
      channelKind: 'whatsapp',
      lastCustomerMessageAt: exactlyOnTheBoundary,
      now,
    });

    // The boundary is closed, not open: a message sent at exactly 24h is
    // already outside Meta's window.
    assert.equal(state.open, false);
    assert.equal(state.msRemaining, 0);
  });

  it('is shut when the customer has never written', () => {
    const state = serviceWindow({ channelKind: 'whatsapp', lastCustomerMessageAt: null, now });

    assert.equal(state.applies, true);
    assert.equal(state.open, false);
  });

  it('warns staff in the final hour', () => {
    const closing = serviceWindow({
      channelKind: 'whatsapp',
      lastCustomerMessageAt: minutesAgo(23 * 60 + 30),
      now,
    });
    const comfortable = serviceWindow({
      channelKind: 'whatsapp',
      lastCustomerMessageAt: minutesAgo(60),
      now,
    });

    assert.equal(closing.closingSoon, true);
    assert.equal(comfortable.closingSoon, false);
  });

  it('does not apply to the website widget, which is our own transport', () => {
    const state = serviceWindow({
      channelKind: 'web_widget',
      lastCustomerMessageAt: minutesAgo(48 * 60),
      now,
    });

    assert.equal(state.applies, false);
    assert.equal(state.open, true);
  });

  it('applies to Instagram, which shares Meta session rules', () => {
    const state = serviceWindow({
      channelKind: 'instagram',
      lastCustomerMessageAt: minutesAgo(25 * 60),
      now,
    });

    assert.equal(state.applies, true);
    assert.equal(state.open, false);
  });
});

describe('canSend', () => {
  const closed = { channelKind: 'whatsapp', lastCustomerMessageAt: minutesAgo(30 * 60), now };
  const open = { channelKind: 'whatsapp', lastCustomerMessageAt: minutesAgo(10), now };

  it('refuses free text once the window has shut', () => {
    const decision = canSend(closed, 'free_form');

    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, 'window_closed');
  });

  it('allows free text inside the window', () => {
    assert.equal(canSend(open, 'free_form').allowed, true);
  });

  it('allows a template outside the window — that is what templates are for', () => {
    const decision = canSend(closed, 'template');

    assert.equal(decision.allowed, true);
    assert.equal(decision.reason, 'template');
  });

  it('never refuses a channel the rule does not cover', () => {
    const widget = { channelKind: 'web_widget', lastCustomerMessageAt: null, now };

    assert.equal(canSend(widget, 'free_form').allowed, true);
  });
});
