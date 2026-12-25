/**
 * Lead rules (tasks 1.5.1 and 1.5.3, PRD LD-01, LD-02 and LD-03).
 *
 * Three questions are answered here, all of them pure:
 *
 *   1. Is this conversation a lead yet? (LD-01)
 *   2. May this lead move from where it is to where somebody is dragging
 *      it? (LD-02)
 *   3. Is it hot, warm or cold, and why? (LD-03)
 *
 * Question 1 matters more than it looks. The tempting shortcut is to make a
 * lead out of every conversation, which turns the pipeline board into a
 * second inbox: a hundred rows, most of them "what are your hours", and an
 * owner who stops opening it by the second week. A lead is a conversation
 * where somebody said something that sounds like wanting to buy, book or be
 * called back. Everything else stays a conversation.
 *
 * Question 3 is rule-based, not a model, and that is deliberate. LD-03 asks
 * for a score *and its reason*. A model can produce a fluent reason that
 * does not describe why the number came out the way it did, which is worse
 * than no reason: an owner acts on it. These rules state the signals they
 * actually counted, so "hot" can always be read back to the words the
 * customer used. A model may later add signals; it may not replace the
 * explanation.
 *
 * No clock, no database, no network. The worker and the API ask this.
 */

/** Mirrors the lead_stage enum in the database; the drift test compares them. */
export const LEAD_STAGES = ['new', 'interested', 'booked', 'completed', 'lost'] as const;

export type LeadStage = (typeof LEAD_STAGES)[number];

/** Mirrors the lead_score enum in the database. */
export const LEAD_SCORES = ['hot', 'warm', 'cold'] as const;

export type LeadScore = (typeof LEAD_SCORES)[number];

/**
 * Stages a lead can no longer be worked from.
 *
 * 'completed' is the end of the road: the work was done and the money, if
 * any, was taken. Moving a completed lead back into the pipeline would
 * quietly change what the reports in 1.8 count, so it is refused and the
 * answer says to open a new lead instead.
 *
 * 'lost' is NOT terminal. People change their minds, and a customer who
 * comes back two months later should land on the record that already holds
 * their history rather than a fresh row that pretends they are new.
 */
export const TERMINAL_STAGES = ['completed'] as const satisfies readonly LeadStage[];

export interface StageMove {
  readonly allowed: boolean;
  /** Why not, in words an owner reads on a board that refused a drag. */
  readonly because: string;
  /** True when the move needs a reason typed before it is accepted. */
  readonly needsReason: boolean;
}

/**
 * Decides whether a lead may move from one stage to another.
 *
 * Deliberately permissive about going backwards. A board people drag things
 * on will see 'interested' dragged back to 'new' because somebody misread a
 * message, and a product that refuses teaches people to work around it by
 * opening duplicate leads. The two rules worth enforcing are the ones that
 * corrupt the reports: nothing leaves 'completed', and nothing is marked
 * lost without saying why.
 */
export function reviewStageMove(from: LeadStage, to: LeadStage): StageMove {
  if (from === to) {
    return { allowed: false, because: 'The lead is already there.', needsReason: false };
  }

  if ((TERMINAL_STAGES as readonly LeadStage[]).includes(from)) {
    return {
      allowed: false,
      because:
        'This lead is already completed. Completed work is what the reports count, ' +
        'so it stays where it is — open a new lead for new work.',
      needsReason: false,
    };
  }

  if (to === 'lost') {
    return {
      allowed: true,
      because: 'Marking a lead lost needs a reason, so the pattern can be read later.',
      needsReason: true,
    };
  }

  return { allowed: true, because: 'Allowed.', needsReason: false };
}

/**
 * A signal counted towards a score, kept with the words that produced it.
 *
 * `quote` is the customer's own text, trimmed. Carrying it is the whole
 * point: a reason an owner cannot check against the conversation is a
 * reason an owner has to take on faith.
 */
export interface LeadSignal {
  readonly kind: LeadSignalKind;
  readonly weight: number;
  readonly quote: string;
}

export type LeadSignalKind =
  | 'asked_to_book'
  | 'asked_the_price'
  | 'gave_a_date'
  | 'asked_to_be_called'
  | 'named_a_service'
  | 'came_back'
  | 'replied_often'
  | 'went_quiet'
  | 'said_too_expensive'
  | 'just_looking';

interface IntentRule {
  readonly kind: LeadSignalKind;
  readonly weight: number;
  readonly pattern: RegExp;
  /**
   * True when this signal can create a lead on its own.
   *
   * Naming a date cannot. "What time do you close on Saturday" contains a
   * date and no intent whatsoever, and an earlier version of this file put
   * it on the pipeline board. A date is strong evidence *next to* an ask and
   * no evidence without one.
   */
  readonly primary: boolean;
}

/**
 * Word boundaries that work in Devanagari.
 *
 * `\b` is defined on ASCII word characters, so `/\bबुक\b/` can never match —
 * the same defect that stopped `/\b\d+%\b/` matching "20% off" in the agent
 * rules. Anything with Devanagari in it is built with these instead.
 */
const DEVA_START = String.raw`(?<![\p{L}\p{M}])`;
const DEVA_END = String.raw`(?![\p{L}\p{M}])`;

/** Builds a Devanagari alternation with boundaries that actually hold. */
function deva(...words: string[]): string {
  return `${DEVA_START}(?:${words.join('|')})${DEVA_END}`;
}

/*
 * Every pattern below is assembled at module load from string literals in this
 * file — `String.raw` fragments and `deva()`, which joins literal Devanagari
 * words. No caller input ever reaches the RegExp constructor, so the ReDoS
 * concern the rule guards against cannot arise here. The rule fires only
 * because the argument is a concatenation rather than a single literal.
 */
/* eslint-disable security/detect-non-literal-regexp */

/**
 * Buying-intent patterns, in the customer's words.
 *
 * Hindi and romanised Hindi sit beside English because the inbox this feeds
 * is mostly Indian small businesses, and a lead rule that only fires on
 * English would quietly score half of a workspace's customers as cold.
 *
 * Patterns, not a model, for the same reason as the rest of this file: an
 * owner can be shown exactly which words counted.
 */
const INTENT_RULES: readonly IntentRule[] = [
  {
    kind: 'asked_to_book',
    weight: 4,
    primary: true,
    pattern: new RegExp(
      String.raw`\b(?:book|booking|reserve|appointment|slot|schedule me|sign me up|i(?:'| a)?m in)\b` +
        String.raw`|\bbook\s?kar|\bbooking\s?kar|` +
        deva('बुक', 'बुकिंग'),
      'iu',
    ),
  },
  {
    kind: 'asked_to_be_called',
    weight: 4,
    primary: true,
    pattern: new RegExp(
      String.raw`\b(?:call me|give me a call|ring me|phone me|call back|callback)\b` +
        String.raw`|\bcall\s?kar|\bcall\s?kijiye|` +
        deva('कॉल'),
      'iu',
    ),
  },
  {
    kind: 'gave_a_date',
    weight: 3,
    // Supporting only. See the note on IntentRule.primary.
    primary: false,
    pattern: new RegExp(
      String.raw`\b(?:today|tomorrow|tonight|this (?:week|weekend|evening|morning)` +
        String.raw`|next (?:week|month)|on (?:mon|tues|wednes|thurs|fri|satur|sun)day` +
        String.raw`|\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec))\b` +
        String.raw`|\baaj\b|\bkal\b|` +
        deva('आज', 'कल'),
      'iu',
    ),
  },
  {
    kind: 'asked_the_price',
    weight: 2,
    primary: true,
    pattern: new RegExp(
      String.raw`\b(?:how much|what(?:'s| is) the (?:price|cost|charge|rate)` +
        String.raw`|price list|charges?|fees?|kitna|kitne)\b|` +
        deva('कितना', 'कितने', 'कीमत', 'दाम'),
      'iu',
    ),
  },
  {
    kind: 'named_a_service',
    weight: 1,
    primary: true,
    pattern: new RegExp(
      String.raw`\b(?:do you (?:do|have|offer)|available|karte ho|hai kya)\b|` +
        deva('है क्या', 'करते हो'),
      'iu',
    ),
  },
];

/**
 * Signals that argue against a lead, or against a warm one.
 *
 * 'just_looking' is the honest one: a customer who says they are only
 * browsing has told you their stage, and recording it is more useful than
 * scoring them warm because they also asked a price.
 */
const COOLING_RULES: readonly IntentRule[] = [
  {
    kind: 'said_too_expensive',
    weight: -3,
    primary: false,
    pattern: new RegExp(
      String.raw`\b(?:too (?:expensive|much|costly)|can(?:'|no)?t afford` +
        String.raw`|out of (?:my )?budget|cheaper|discount\?|mehenga|mehnga)\b|` +
        deva('महंगा', 'महँगा'),
      'iu',
    ),
  },
  {
    kind: 'just_looking',
    weight: -2,
    primary: false,
    pattern: new RegExp(
      String.raw`\b(?:just (?:looking|asking|browsing|checking)` +
        String.raw`|no(?:t)? (?:now|today|interested)|maybe later|some other time` +
        String.raw`|baad mein|abhi nahi)\b|` +
        deva('बाद में', 'अभी नहीं'),
      'iu',
    ),
  },
];

/** The weight at or above which a conversation becomes a lead. */
export const LEAD_THRESHOLD = 2;

export interface IntentReading {
  /** Every signal found, strongest first. */
  readonly signals: readonly LeadSignal[];
  /** The signals' weights added up; can be negative. */
  readonly weight: number;
  /** True when this is worth putting on the pipeline board. */
  readonly isLead: boolean;
  /** The strongest thing the customer said, or null when nothing matched. */
  readonly need: string | null;
}

/**
 * Reads one customer message for buying intent.
 *
 * Only the customer's own messages are ever passed in. Reading the
 * assistant's text would score the business's own sales patter as customer
 * intent, which is how a pipeline fills up with leads nobody has.
 */
export function readIntent(text: string): IntentReading {
  const message = text.trim();
  if (message.length === 0) {
    return { signals: [], weight: 0, isLead: false, need: null };
  }

  const signals: LeadSignal[] = [];
  let hasPrimary = false;
  for (const rule of [...INTENT_RULES, ...COOLING_RULES]) {
    const found = rule.pattern.exec(message);
    if (found) {
      signals.push({ kind: rule.kind, weight: rule.weight, quote: quoteAround(message, found) });
      if (rule.primary) hasPrimary = true;
    }
  }

  signals.sort((a, b) => b.weight - a.weight);
  const weight = signals.reduce((total, signal) => total + signal.weight, 0);

  // A cooling signal cannot by itself create a lead, but it must not be able
  // to hide one either: somebody who asks to book and then says it is
  // expensive is still a lead, and a negotiating one.
  const positive = signals
    .filter((signal) => signal.weight > 0)
    .reduce((total, signal) => total + signal.weight, 0);

  return {
    signals,
    weight,
    isLead: hasPrimary && positive >= LEAD_THRESHOLD,
    need: signals.length > 0 ? (signals[0]?.quote ?? null) : null,
  };
}

/**
 * The sentence a matched pattern sat in, capped.
 *
 * A bare matched word ("book") is useless to an owner; the sentence around
 * it ("can I book for tomorrow evening") is the thing they act on.
 */
function quoteAround(message: string, found: RegExpExecArray): string {
  const before = message.lastIndexOf('.', found.index);
  const question = message.lastIndexOf('?', found.index);
  const start = Math.max(before, question, -1) + 1;
  const end = message.length;
  const stops = [
    message.indexOf('.', found.index + found[0].length),
    message.indexOf('?', found.index + found[0].length),
    message.indexOf('\n', found.index + found[0].length),
  ].filter((at) => at !== -1);
  const stop = stops.length > 0 ? Math.min(...stops) + 1 : end;

  return message.slice(start, stop).trim().slice(0, 200);
}

export interface ScoreInput {
  /** Every intent reading taken over the conversation so far. */
  readonly readings: readonly IntentReading[];
  /** How many messages the customer has sent. */
  readonly customerMessages: number;
  /** Whole days since the customer last said anything. Null when unknown. */
  readonly daysSinceCustomerMessage: number | null;
  /** True when this contact had an earlier lead on the board. */
  readonly returning: boolean;
}

export interface ScoredLead {
  readonly score: LeadScore;
  /** One sentence naming the signals that decided it. LD-03. */
  readonly reason: string;
  readonly signals: readonly LeadSignal[];
  readonly weight: number;
}

/** Weight at or above which a lead is hot. */
export const HOT_THRESHOLD = 6;
/**
 * Weight at or above which a lead is warm.
 *
 * Set to the lead threshold on purpose: anything that earned a place on the
 * board is at least warm. A column of leads marked cold on the day they
 * arrived is a column nobody works.
 */
export const WARM_THRESHOLD = LEAD_THRESHOLD;

/** A lead with no customer message for this long cools by one step. */
export const STALE_DAYS = 7;

/**
 * Scores a lead hot, warm or cold, and says why.
 *
 * The reason is built from the same signals the number was built from, in
 * the same function, so the two cannot drift apart. That is the only way
 * LD-03 means anything.
 */
export function scoreLead(input: ScoreInput): ScoredLead {
  const signals = dedupe(input.readings.flatMap((reading) => reading.signals));
  let weight = signals.reduce((total, signal) => total + signal.weight, 0);

  if (input.returning) {
    signals.push({
      kind: 'came_back',
      weight: 2,
      quote: 'This contact has asked before.',
    });
    weight += 2;
  }

  // Somebody who keeps writing is interested; one message is one message.
  if (input.customerMessages >= 4) {
    signals.push({
      kind: 'replied_often',
      weight: 1,
      quote: `${input.customerMessages} messages from the customer.`,
    });
    weight += 1;
  }

  // Silence is the signal every pipeline board gets wrong. A lead that was
  // hot a fortnight ago and has said nothing since is not hot; treating it
  // as hot is how staff learn to distrust the column.
  const quiet = input.daysSinceCustomerMessage;
  if (quiet !== null && quiet >= STALE_DAYS) {
    signals.push({
      kind: 'went_quiet',
      weight: -3,
      quote: `No reply for ${quiet} days.`,
    });
    weight -= 3;
  }

  const score: LeadScore =
    weight >= HOT_THRESHOLD ? 'hot' : weight >= WARM_THRESHOLD ? 'warm' : 'cold';

  return { score, reason: explain(score, signals), signals, weight };
}

/** Keeps the heaviest instance of each kind, strongest first. */
function dedupe(signals: readonly LeadSignal[]): LeadSignal[] {
  const best = new Map<LeadSignalKind, LeadSignal>();
  for (const signal of signals) {
    const held = best.get(signal.kind);
    if (!held || Math.abs(signal.weight) > Math.abs(held.weight)) {
      best.set(signal.kind, signal);
    }
  }
  return [...best.values()].sort((a, b) => b.weight - a.weight);
}

const SIGNAL_WORDS: Record<LeadSignalKind, string> = {
  asked_to_book: 'asked to book',
  asked_the_price: 'asked the price',
  gave_a_date: 'named a date',
  asked_to_be_called: 'asked to be called',
  named_a_service: 'asked whether you do it',
  came_back: 'has asked before',
  replied_often: 'keeps replying',
  went_quiet: 'has gone quiet',
  said_too_expensive: 'said it was too expensive',
  just_looking: 'said they were only looking',
};

/**
 * Writes the reason.
 *
 * Mentions at most three signals. A reason listing eight things is read as
 * no reason at all, and the three heaviest are what decided the score
 * anyway.
 */
function explain(score: LeadScore, signals: readonly LeadSignal[]): string {
  if (signals.length === 0) {
    return 'Cold: nothing in the conversation says what they want yet.';
  }

  const named = signals.slice(0, 3).map((signal) => SIGNAL_WORDS[signal.kind]);
  const list =
    named.length === 1
      ? named[0]
      : `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}`;

  const opener = score === 'hot' ? 'Hot' : score === 'warm' ? 'Warm' : 'Cold';
  return `${opener}: ${list}.`;
}
