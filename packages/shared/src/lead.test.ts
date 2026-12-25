import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  HOT_THRESHOLD,
  LEAD_SCORES,
  LEAD_STAGES,
  LEAD_THRESHOLD,
  STALE_DAYS,
  readIntent,
  reviewStageMove,
  scoreLead,
  type IntentReading,
} from './lead.ts';

describe('reading buying intent', () => {
  it('finds nothing in an empty message', () => {
    const reading = readIntent('   ');
    assert.equal(reading.isLead, false);
    assert.equal(reading.need, null);
    assert.deepEqual(reading.signals, []);
  });

  it('does not make a lead out of a question about hours', () => {
    const reading = readIntent('what time do you close on saturday');
    assert.equal(reading.isLead, false);
  });

  it('makes a lead of somebody asking to book', () => {
    const reading = readIntent('can I book an appointment for tomorrow evening?');
    assert.equal(reading.isLead, true);
    assert.ok(reading.signals.some((s) => s.kind === 'asked_to_book'));
    assert.ok(reading.signals.some((s) => s.kind === 'gave_a_date'));
  });

  it('makes a lead of somebody asking to be called', () => {
    assert.equal(readIntent('please call me back in the morning').isLead, true);
  });

  it('reads romanised Hindi', () => {
    const reading = readIntent('kal ke liye booking kar sakte hain kya');
    assert.equal(reading.isLead, true);
  });

  it('reads Devanagari', () => {
    const reading = readIntent('कल के लिए बुक करना है, कितना लगेगा?');
    assert.equal(reading.isLead, true);
  });

  it('treats a bare price question as below the lead threshold on its own', () => {
    const reading = readIntent('how much is a haircut');
    assert.equal(reading.weight, LEAD_THRESHOLD);
    assert.equal(reading.isLead, true);
  });

  it('carries the sentence the match sat in, not the matched word', () => {
    const reading = readIntent('Hi. Can I book for Friday? Thanks.');
    const booked = reading.signals.find((s) => s.kind === 'asked_to_book');
    assert.ok(booked);
    assert.equal(booked.quote, 'Can I book for Friday?');
  });

  it('caps a quote so one long paragraph cannot fill the board', () => {
    const long = `${'please '.repeat(60)}call me`;
    const reading = readIntent(long);
    const signal = reading.signals.find((s) => s.kind === 'asked_to_be_called');
    assert.ok(signal);
    assert.ok(signal.quote.length <= 200);
  });

  it('records a cooling signal', () => {
    const reading = readIntent('that is too expensive for me');
    assert.ok(reading.signals.some((s) => s.kind === 'said_too_expensive'));
    assert.ok(reading.weight < 0);
  });

  it('still counts a lead when the customer is negotiating', () => {
    // The hole worth guarding: a cooling word must not erase real intent.
    const reading = readIntent('I want to book for tomorrow but that is too expensive');
    assert.equal(reading.isLead, true);
  });

  it('does not make a lead out of a cooling signal alone', () => {
    assert.equal(readIntent('just looking for now, thanks').isLead, false);
  });

  it('orders signals strongest first', () => {
    const reading = readIntent('can I book tomorrow, how much is it?');
    const weights = reading.signals.map((s) => s.weight);
    assert.deepEqual(
      weights,
      [...weights].sort((a, b) => b - a),
    );
  });
});

describe('moving a lead between stages', () => {
  it('refuses a move to the stage it is already in', () => {
    const move = reviewStageMove('new', 'new');
    assert.equal(move.allowed, false);
    assert.match(move.because, /already there/);
  });

  it('allows the ordinary walk down the board', () => {
    assert.equal(reviewStageMove('new', 'interested').allowed, true);
    assert.equal(reviewStageMove('interested', 'booked').allowed, true);
    assert.equal(reviewStageMove('booked', 'completed').allowed, true);
  });

  it('allows going backwards, because people misread messages', () => {
    assert.equal(reviewStageMove('interested', 'new').allowed, true);
    assert.equal(reviewStageMove('booked', 'interested').allowed, true);
  });

  it('refuses to move anything out of completed, and says why', () => {
    const move = reviewStageMove('completed', 'booked');
    assert.equal(move.allowed, false);
    assert.match(move.because, /reports count/);
  });

  it('lets a lost lead come back', () => {
    assert.equal(reviewStageMove('lost', 'interested').allowed, true);
  });

  it('demands a reason before marking a lead lost', () => {
    const move = reviewStageMove('interested', 'lost');
    assert.equal(move.allowed, true);
    assert.equal(move.needsReason, true);
  });

  it('demands no reason for any other move', () => {
    for (const to of LEAD_STAGES) {
      if (to === 'lost' || to === 'new') continue;
      assert.equal(reviewStageMove('new', to).needsReason, false);
    }
  });
});

const base = {
  customerMessages: 1,
  daysSinceCustomerMessage: 0,
  returning: false,
};

function readings(...texts: string[]): IntentReading[] {
  return texts.map((text) => readIntent(text));
}

describe('scoring a lead', () => {
  it('scores a silent conversation cold, and says nothing is known', () => {
    const scored = scoreLead({ ...base, readings: [] });
    assert.equal(scored.score, 'cold');
    assert.match(scored.reason, /nothing in the conversation/);
  });

  it('scores somebody who asked to book on a date as hot', () => {
    const scored = scoreLead({
      ...base,
      readings: readings('can I book for tomorrow?'),
    });
    assert.equal(scored.score, 'hot');
    assert.ok(scored.weight >= HOT_THRESHOLD);
  });

  it('scores a single price question as warm, not hot', () => {
    const scored = scoreLead({ ...base, readings: readings('how much for a facial') });
    assert.equal(scored.score, 'warm');
  });

  it('names the signals in the reason', () => {
    const scored = scoreLead({ ...base, readings: readings('can I book for tomorrow?') });
    assert.match(scored.reason, /asked to book/);
    assert.match(scored.reason, /named a date/);
  });

  it('never gives a score without a reason', () => {
    for (const texts of [[], ['how much'], ['book me in for friday please']]) {
      const scored = scoreLead({ ...base, readings: readings(...texts) });
      assert.ok(LEAD_SCORES.includes(scored.score));
      assert.ok(scored.reason.trim().length > 0);
    }
  });

  it('cools a lead that has gone quiet', () => {
    const hot = scoreLead({ ...base, readings: readings('can I book for tomorrow?') });
    const quiet = scoreLead({
      ...base,
      readings: readings('can I book for tomorrow?'),
      daysSinceCustomerMessage: STALE_DAYS,
    });
    assert.equal(hot.score, 'hot');
    assert.ok(quiet.weight < hot.weight);
    assert.match(quiet.reason, /gone quiet/);
  });

  it('does not cool a lead whose silence is not yet stale', () => {
    const scored = scoreLead({
      ...base,
      readings: readings('can I book for tomorrow?'),
      daysSinceCustomerMessage: STALE_DAYS - 1,
    });
    assert.equal(scored.score, 'hot');
  });

  it('does not cool a lead whose last message time is unknown', () => {
    const scored = scoreLead({
      ...base,
      readings: readings('can I book for tomorrow?'),
      daysSinceCustomerMessage: null,
    });
    assert.equal(scored.score, 'hot');
  });

  it('counts a returning contact', () => {
    const once = scoreLead({ ...base, readings: readings('how much for a facial') });
    const again = scoreLead({
      ...base,
      readings: readings('how much for a facial'),
      returning: true,
    });
    assert.equal(again.weight, once.weight + 2);
    assert.match(again.reason, /has asked before/);
  });

  it('counts a customer who keeps writing', () => {
    const scored = scoreLead({
      ...base,
      readings: readings('how much for a facial'),
      customerMessages: 4,
    });
    assert.match(scored.reason, /keeps replying/);
  });

  it('counts each kind of signal once however often it was said', () => {
    const once = scoreLead({ ...base, readings: readings('how much?') });
    const thrice = scoreLead({
      ...base,
      readings: readings('how much?', 'how much is it?', 'what is the price?'),
    });
    assert.equal(thrice.weight, once.weight);
  });

  it('mentions at most three signals, so the reason stays readable', () => {
    const scored = scoreLead({
      ...base,
      readings: readings(
        'can I book for tomorrow, how much is it, do you do balayage, call me back',
      ),
      customerMessages: 9,
      returning: true,
    });
    assert.ok(scored.signals.length > 3);
    assert.ok(scored.reason.split(',').length <= 3);
  });
});
