import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  decideReply,
  detectLanguage,
  riskIn,
  statesAClaim,
  unsourcedFigures,
  isGreetingOnly,
  greetingReply,
  type AgentSettings,
  type ReplyCandidate,
} from './agent.ts';

const LIVE: AgentSettings = {
  mode: 'auto_send',
  confidenceLimit: 0.75,
  qaPassedAt: new Date('2026-12-01T00:00:00Z'),
};

function candidate(overrides: Partial<ReplyCandidate> = {}): ReplyCandidate {
  return {
    question: 'What time do you open on Saturday?',
    reply: 'We open at 9 on Saturday.',
    confidence: 0.9,
    sourceChunkIds: ['11111111-1111-1111-1111-111111111111'],
    sourceText: 'Opening hours: Saturday 9 to 7.',
    modelAvailable: true,
    ...overrides,
  };
}

describe('detectLanguage', () => {
  it('reads plain English as English', () => {
    assert.equal(detectLanguage('Do you have anything free on Saturday morning?'), 'en');
  });

  it('reads Devanagari as Hindi', () => {
    assert.equal(detectLanguage('क्या शनिवार सुबह कोई समय खाली है?'), 'hi');
  });

  it('reads romanised Hindi as Hinglish', () => {
    assert.equal(detectLanguage('Saturday subah koi time khali hai kya?'), 'hi-en');
  });

  it('reads Devanagari mixed with Latin as Hinglish, because that is what it is', () => {
    assert.equal(detectLanguage('Saturday को कोई slot hai?'), 'hi-en');
  });

  it('falls back to English for a message with no language in it', () => {
    assert.equal(detectLanguage('9810000001'), 'en');
    assert.equal(detectLanguage(''), 'en');
  });

  it('does not call an English message Hinglish', () => {
    assert.equal(detectLanguage('Hi, is parking available at your branch?'), 'en');
    assert.equal(detectLanguage('Thanks, that works for me.'), 'en');
  });
});

describe('riskIn', () => {
  it('finds a safety risk before anything else in the same message', () => {
    assert.equal(riskIn('I want a refund and I am going to hurt myself'), 'safety_risk');
  });

  it('finds a medical emergency', () => {
    assert.equal(riskIn('she is unconscious, what should I do'), 'safety_risk');
  });

  it('finds a refund or a complaint', () => {
    assert.equal(riskIn('I was charged twice, I want my money back'), 'refund_or_complaint');
    assert.equal(riskIn('paisa wapas chahiye'), 'refund_or_complaint');
  });

  it('finds a request for a person', () => {
    assert.equal(riskIn('can I speak to someone please'), 'customer_requested');
    assert.equal(riskIn('I do not want to talk to a bot'), 'customer_requested');
  });

  it('finds advice we are not qualified to give', () => {
    assert.equal(riskIn('is this safe during pregnancy'), 'sensitive_topic');
  });

  it('finds nothing in an ordinary question', () => {
    assert.equal(riskIn('what time do you close today'), null);
    assert.equal(riskIn('do you have parking'), null);
  });
});

describe('statesAClaim and unsourcedFigures', () => {
  it('spots a price in any of the ways people write it', () => {
    assert.equal(statesAClaim('It is ₹1,200 for the package'), true);
    assert.equal(statesAClaim('It is Rs 1200'), true);
    assert.equal(statesAClaim('It is 1200 rupees'), true);
    assert.equal(statesAClaim('20% off this week'), true);
  });

  it('does not treat an opening time as a claim', () => {
    assert.equal(statesAClaim('We open at 9 and close at 7'), false);
    assert.deepEqual(unsourcedFigures('We open at 9 and close at 7', 'Hours: 10 to 6'), []);
  });

  it('passes a figure that is in the approved content', () => {
    assert.deepEqual(
      unsourcedFigures('The package is ₹1,200.', 'Signature package — Rs 1200 including tax.'),
      [],
    );
  });

  it('catches a figure that is not', () => {
    assert.deepEqual(unsourcedFigures('The package is ₹1,500.', 'Package: Rs 1200.'), ['1500']);
  });

  it('does not read list numbering as an invented price', () => {
    // A model asked for three prices answers with a numbered list. Every
    // price in it is sourced; the 1, 2 and 3 are numbering. Rejecting this
    // reply hands the customer to a human for no reason at all.
    const reply = '1. Short hair Rs 3500\n2. Shoulder length Rs 4500\n3. Long hair Rs 6000';
    const source = 'Keratin starts at Rs 3500 short, Rs 4500 shoulder length, Rs 6000 long.';
    assert.deepEqual(unsourcedFigures(reply, source), []);
  });

  it('still catches an invented price inside a numbered list', () => {
    const reply = '1. Short hair Rs 3500\n2. Long hair Rs 9999';
    const source = 'Keratin starts at Rs 3500 short, Rs 6000 long.';
    assert.deepEqual(unsourcedFigures(reply, source), ['9999']);
  });

  it('matches regardless of how the number is punctuated', () => {
    assert.deepEqual(unsourcedFigures('It is Rs 1,20,000', 'Price: 120000'), []);
  });

  it('catches an invented policy deadline', () => {
    assert.deepEqual(
      unsourcedFigures('You can get a refund within 7 days.', 'Refunds are given within 3 days.'),
      ['7'],
    );
  });
});

describe('decideReply', () => {
  it('sends a confident, sourced reply to a harmless question', () => {
    const decision = decideReply(candidate(), LIVE);
    assert.equal(decision.action, 'send');
    assert.equal(decision.handoverReason, null);
  });

  it('hands over on a safety risk even when the reply is perfect', () => {
    const decision = decideReply(
      candidate({ question: 'I think I am having an allergic reaction', confidence: 1 }),
      LIVE,
    );
    assert.equal(decision.action, 'handover');
    assert.equal(decision.handoverReason, 'safety_risk');
  });

  it('hands over when the customer asks for a person', () => {
    const decision = decideReply(candidate({ question: 'put me through to a manager' }), LIVE);
    assert.equal(decision.handoverReason, 'customer_requested');
  });

  it('hands over a complaint rather than answering it', () => {
    const decision = decideReply(candidate({ question: 'this is a scam, I want a refund' }), LIVE);
    assert.equal(decision.handoverReason, 'refund_or_complaint');
  });

  it('hands over when no model could be reached', () => {
    const decision = decideReply(candidate({ modelAvailable: false, reply: null }), LIVE);
    assert.equal(decision.handoverReason, 'model_unavailable');
  });

  it('hands over when nothing approved matched the question', () => {
    const decision = decideReply(candidate({ sourceChunkIds: [], sourceText: '' }), LIVE);
    assert.equal(decision.handoverReason, 'no_source');
  });

  it('hands over when the assistant wrote nothing', () => {
    const decision = decideReply(candidate({ reply: '   ' }), LIVE);
    assert.equal(decision.handoverReason, 'no_source');
  });

  it('hands over an invented price, however confident', () => {
    const decision = decideReply(
      candidate({
        question: 'how much is the package',
        reply: 'The package is ₹1,500.',
        sourceText: 'Signature package: Rs 1200.',
        confidence: 0.99,
      }),
      LIVE,
    );
    assert.equal(decision.action, 'handover');
    assert.equal(decision.handoverReason, 'no_source');
    assert.match(decision.because, /1500/);
  });

  it('drafts rather than sends when confidence is below the limit', () => {
    const decision = decideReply(candidate({ confidence: 0.4 }), LIVE);
    assert.equal(decision.action, 'draft');
    assert.equal(decision.handoverReason, null);
    assert.match(decision.because, /0\.40/);
  });

  it('drafts everything while the agent is set to draft only', () => {
    const decision = decideReply(candidate(), { ...LIVE, mode: 'draft_only' });
    assert.equal(decision.action, 'draft');
  });

  it('refuses to send before the 50-question test has been passed', () => {
    const decision = decideReply(candidate(), { ...LIVE, qaPassedAt: null });
    assert.equal(decision.action, 'draft');
    assert.match(decision.because, /50-question/);
  });

  it('checks safety before sourcing, so an unanswerable emergency still escalates', () => {
    const decision = decideReply(
      candidate({
        question: 'I cannot breathe',
        reply: null,
        sourceChunkIds: [],
        sourceText: '',
        modelAvailable: false,
      }),
      LIVE,
    );
    assert.equal(decision.handoverReason, 'safety_risk');
  });
});

describe('isGreetingOnly and greetingReply', () => {
  it('recognises a bare hello, however it is typed', () => {
    for (const text of [
      'hi',
      'Hi!',
      'hello',
      'helo',
      'hey there',
      'namaste',
      'Good morning',
      'hiiii',
    ]) {
      assert.equal(isGreetingOnly(text), true, text);
    }
  });

  it('does not treat a question as a greeting, even one that opens with hello', () => {
    // Answering this with "how can we help?" would be worse than useless:
    // the customer already said what they want.
    for (const text of [
      'hi what time do you open',
      'hello, how much is keratin?',
      'price?',
      'do you do facials',
    ]) {
      assert.equal(isGreetingOnly(text), false, text);
    }
  });

  it('is not fooled by an empty message', () => {
    assert.equal(isGreetingOnly('   '), false);
    assert.equal(isGreetingOnly('!!!'), false);
  });

  /**
   * Telegram sends /start when somebody taps Start, before they have
   * typed anything. Treated as a question it retrieves nothing, becomes a
   * no_source handover, and switches the assistant off for the rest of
   * the conversation — so every Telegram customer disabled the assistant
   * on arrival, over a message they did not write.
   */
  it('treats the Telegram opening command as an opening', () => {
    assert.equal(isGreetingOnly('/start'), true);
    assert.equal(isGreetingOnly('/START'), true);
    assert.equal(isGreetingOnly(' /start '), true);
  });

  it('does not treat other slash commands as a greeting', () => {
    // These are not openings, and guessing at them is how a customer gets
    // a cheerful hello instead of the thing they asked for.
    for (const text of ['/help', '/prices', '/stop']) {
      assert.equal(isGreetingOnly(text), false, text);
    }
  });

  it('still reads a sentence containing the word start as a question', () => {
    assert.equal(isGreetingOnly('what time do you start'), false);
    assert.equal(isGreetingOnly('when does the offer start'), false);
  });

  it('greets with the business name and states nothing else', () => {
    const reply = greetingReply('en', 'Anora Salon');
    assert.match(reply, /Anora Salon/);
    // Nothing a customer could hold the business to: no figure at all.
    assert.deepEqual(unsourcedFigures(reply, ''), []);
    assert.equal(statesAClaim(reply), false);
  });

  it('answers in the language it was greeted in', () => {
    assert.match(greetingReply('hi', 'Anora'), /नमस्ते/);
    assert.match(greetingReply('hi-en', 'Anora'), /Namaste/);
  });
});
