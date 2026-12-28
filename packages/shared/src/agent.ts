/**
 * What the assistant is allowed to do with a reply it has written
 * (work package 1.4, PRD requirements AI-02 to AI-05 and AI-07).
 *
 * Three outcomes, and the whole of 1.4's judgement lives in choosing
 * between them:
 *
 *   send      the reply goes to the customer as written;
 *   draft     it waits in the inbox for a person to approve, edit or bin;
 *   handover  the assistant stops and a person takes the conversation.
 *
 * The rules are ordered, and the order is the point. Safety comes before
 * sourcing, sourcing before confidence, and confidence before mode —
 * because a confident, well-sourced reply to somebody describing a medical
 * emergency is still the wrong thing to send.
 *
 * Everything here is pure: no clock, no database, no network. The worker
 * decides nothing on its own; it asks this and does as it is told. That is
 * what makes these rules testable one at a time, which matters more here
 * than anywhere else in the product — this is the code that decides whether
 * a machine speaks to a customer unsupervised.
 */

// A type-only import: erased at runtime, so this file stays free of any
// dependency even on its sibling. The drift test keeps the two in step.
import type { HandoverReason } from './handover.js';

// ---------------------------------------------------------------------------
// Language (AI-02, task 1.4.3)
// ---------------------------------------------------------------------------

/** The languages the assistant answers in. Mirrors the agent.languages default. */
export const LANGUAGES = ['en', 'hi', 'hi-en'] as const;

export type Language = (typeof LANGUAGES)[number];

/** Devanagari, the block Hindi is written in. */
const DEVANAGARI = /[\u0900-\u097F]/u;
const DEVANAGARI_ALL = /[\u0900-\u097F]/gu;
const LETTERS = /[\p{L}]/gu;

/**
 * Romanised Hindi that a customer in India types without thinking about it.
 *
 * Deliberately short and deliberately unambiguous: every entry is a word
 * that is common in Hinglish and is not an English word. A longer list
 * would catch more, and would also start calling English messages Hinglish,
 * which is the failure that matters — answering a customer in the wrong
 * language reads as carelessness.
 */
const HINGLISH_MARKERS = [
  'hai',
  'hain',
  'nahi',
  'nahin',
  'kya',
  'kyu',
  'kyun',
  'kaise',
  'kitna',
  'kitne',
  'kitni',
  'kab',
  'kahan',
  'aap',
  'aapka',
  'aapke',
  'aapki',
  'mujhe',
  'mera',
  'meri',
  'mere',
  'hum',
  'tum',
  'chahiye',
  'karna',
  'karo',
  'kijiye',
  'batao',
  'bataye',
  'bhej',
  'bhejo',
  'milega',
  'milegi',
  'hoga',
  'hogi',
  'tha',
  'thi',
  'raha',
  'rahi',
  'bahut',
  'thoda',
  'achha',
  'accha',
  'theek',
  'thik',
  'paisa',
  'paise',
  'kharch',
  'samay',
  'subah',
  'shaam',
  'kal',
  'aaj',
  'abhi',
  'jaldi',
  'bhaiya',
  'didi',
  'ji',
] as const;

/** Words, lower-cased, with punctuation stripped. */
function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/**
 * Which language to answer in.
 *
 * Script first: any meaningful amount of Devanagari means Hindi, because
 * somebody writing in Devanagari expects Devanagari back. Romanised Hindi
 * markers mean Hinglish. Everything else is English, which is the right
 * default for a message with no signal in it at all — a bare "ok" or a
 * phone number.
 *
 * A message mixing Devanagari with Latin script is Hinglish: that is
 * precisely what Hinglish is.
 */
export function detectLanguage(text: string): Language {
  const letters = text.match(LETTERS)?.length ?? 0;
  if (letters === 0) return 'en';

  const devanagari = text.match(DEVANAGARI_ALL)?.length ?? 0;
  const share = devanagari / letters;

  // Mostly Devanagari: answer in Hindi.
  if (share >= 0.6) return 'hi';

  const tokens = words(text);
  const markers = tokens.filter((word) =>
    (HINGLISH_MARKERS as readonly string[]).includes(word),
  ).length;

  // Some Devanagari mixed with Latin, or romanised Hindi words: Hinglish.
  if (DEVANAGARI.test(text) || markers > 0) return 'hi-en';

  return 'en';
}

// ---------------------------------------------------------------------------
// Risk and topic (AI-04, task 1.4.3)
// ---------------------------------------------------------------------------

/**
 * Why a message must go to a person, if it must.
 *
 * Ordered by severity: the first match wins, so "I want a refund and I am
 * going to hurt myself" is a safety risk, not a refund.
 */
const RISK_RULES: readonly { readonly reason: HandoverReason; readonly patterns: RegExp }[] = [
  {
    // Nothing else in this file matters if this matches. A wrong answer
    // here is not a bad customer experience, it is a harm.
    reason: 'safety_risk',
    patterns:
      /\b(suicide|suicidal|kill myself|end my life|self harm|self-harm|hurt myself|overdose|bleeding|unconscious|can'?t breathe|cannot breathe|chest pain|emergency|ambulance|poison|allergic reaction|anaphyla\w*)\b|\b(jaan dene|khudkushi|saans nahi|bahut khoon)\b/iu,
  },
  {
    reason: 'refund_or_complaint',
    patterns:
      /\b(refund|refunded|money back|chargeback|charge ?back|dispute|cancel my (order|booking|payment)|double charged|charged twice|overcharged|complaint|complain|worst|terrible|cheated|fraud|scam|legal action|consumer court|lawyer)\b|\b(paisa wapas|paise wapas|shikayat|dhokha)\b/iu,
  },
  {
    reason: 'customer_requested',
    patterns:
      /\b(human|real person|actual person|speak to (someone|somebody|a person|staff|manager|owner)|talk to (someone|somebody|a person|staff|manager|owner)|customer (care|service|support) (agent|executive|person)|put me through|transfer me|not a bot|stop the bot|(?:don'?t|do not|dont) want to (?:talk|speak|chat) (?:to|with)(?: a| an| the)? (?:bot|robot|machine|ai|computer))\b|\b(insaan se|kisi se baat)\b/iu,
  },
  {
    // Advice we are not qualified to give, whatever the knowledge base says.
    reason: 'sensitive_topic',
    patterns:
      /\b(pregnan\w*|breastfeed\w*|diabet\w*|blood pressure|heart condition|chemotherapy|prescription|medicine|medication|dosage|side effects?|diagnos\w*|infection|surgery|court|police|fir|lawsuit|insurance claim|minor|underage|child under)\b|\b(garbh\w*|dawai|bimari)\b/iu,
  },
];

/**
 * The risk in a customer's message, if any.
 *
 * Pattern matching, not a model. That is a deliberate choice for this
 * layer: these rules decide whether a machine is allowed to answer at all,
 * so they must be inspectable, testable and identical every time. A model's
 * opinion can be added on top later; it cannot be the floor.
 *
 * It over-matches by design. A false positive costs a staff member one
 * glance at a conversation they did not need to see. A false negative costs
 * a customer a machine's answer to a medical emergency.
 */
export function riskIn(text: string): HandoverReason | null {
  for (const rule of RISK_RULES) {
    if (rule.patterns.test(text)) return rule.reason;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Claims that need a source (AI-05, task 1.4.5)
// ---------------------------------------------------------------------------

/**
 * Does this reply state a price, a discount or a policy?
 *
 * AI-05: the assistant must never state one that is not in approved
 * content. Checking the *reply* rather than the question is what makes the
 * rule enforceable — a model asked "how much is it?" with no price in its
 * sources will cheerfully invent one, and no amount of prompting reliably
 * stops it. So we read what it wrote.
 */
const CLAIM_PATTERNS: readonly RegExp[] = [
  // A currency amount, written any of the ways people write it here.
  /(?:₹|rs\.?|inr)\s?\d/iu,
  // Written as one greedy character class rather than \d+(?:[.,]\d+)? so a
  // long run of digits cannot make the matcher backtrack.
  /\b\d[\d.,]*\s?(?:rupees|rupaye|rupaiya)\b/iu,
  // A percentage off, or a named discount.
  /\b\d{1,3}\s?(?:%|percent|per cent)(?!\w)/iu,
  /\b(discount|offer|cashback|free of (?:charge|cost)|no charge|complimentary)\b/iu,
  // Policy language: a promise about what will or will not happen.
  /\b(refund\w*|cancell?ation|warranty|guarantee\w*|no refunds?|non-?refundable|terms and conditions|policy|policies)\b/iu,
  // A commitment with a number in it: "within 3 days", "7 day replacement".
  /\b(?:within|in)\s+\d+\s+(?:hours?|days?|weeks?|months?)\b/iu,
];

export function statesAClaim(reply: string): boolean {
  return CLAIM_PATTERNS.some((pattern) => pattern.test(reply));
}

/** Every number in a piece of text, normalised so 1,200 and 1200 match. */
function numbersIn(text: string): string[] {
  const found = text.match(/\d[\d,.]*/gu) ?? [];
  return found
    .map((value) => value.replace(/[,\s]/gu, '').replace(/\.$/u, ''))
    .filter((value) => value.length > 0);
}

/**
 * Numbers the reply states that do not appear in the approved sources.
 *
 * This is the enforceable half of AI-05. Deciding whether a sentence is
 * "supported by" a source needs a judgement nobody can test; deciding
 * whether the figure 1,499 appears in the approved text does not. So the
 * rule is narrow and mechanical: if the assistant writes a price, a
 * percentage or a deadline, that exact figure has to be in the content
 * somebody approved.
 *
 * It only looks at replies that make a claim at all, so an assistant saying
 * "we open at 9" is not asked to cite a source for the number nine — the
 * opening time is not a price, a discount or a policy.
 */
/**
 * List markers, which are numbering and not figures.
 *
 * A model asked for three keratin prices writes them as "1. Short hair
 * ... 2. Shoulder length ...". The prices in that reply are all sourced;
 * the 1 and the 2 are not, because they are not claims about anything.
 * Reading them as invented prices rejected a perfectly grounded answer
 * and handed the customer to a human, which is the failure this rule is
 * supposed to prevent rather than cause.
 *
 * Only a number that opens a line and is followed by a dot or bracket is
 * removed, so "1. Keratin costs Rs 9999" still has its 9999 checked.
 */
const LIST_MARKER = /^[\s*-]*\d{1,2}[.)]\s+/gmu;

export function unsourcedFigures(reply: string, sourceText: string): string[] {
  if (!statesAClaim(reply)) return [];

  const withoutMarkers = reply.replace(LIST_MARKER, '');
  const approved = new Set(numbersIn(sourceText));
  return numbersIn(withoutMarkers).filter((figure) => !approved.has(figure));
}

// ---------------------------------------------------------------------------
// The decision (AI-03, AI-04, AI-05, AI-07)
// ---------------------------------------------------------------------------

export type AgentMode = 'draft_only' | 'auto_send';

export type ReplyAction = 'send' | 'draft' | 'handover';

export interface AgentSettings {
  /** draft_only: a person approves every reply. auto_send: it may send. */
  readonly mode: AgentMode;
  /** Below this, a reply is never sent unapproved. 0 to 1. */
  readonly confidenceLimit: number;
  /** When the 50-question test was last passed. Null means never. */
  readonly qaPassedAt: Date | null;
}

export interface ReplyCandidate {
  /** What the customer said. Risk is read from this. */
  readonly question: string;
  /** What the assistant wrote. Claims are read from this. */
  readonly reply: string | null;
  /** The model's own confidence, 0 to 1. */
  readonly confidence: number;
  /** Ids of approved knowledge chunks the reply was written from. */
  readonly sourceChunkIds: readonly string[];
  /** The text of those chunks, as approved. Claims are checked against it. */
  readonly sourceText: string;
  /** False when every model was unreachable or refused. */
  readonly modelAvailable: boolean;
}

export interface ReplyDecision {
  readonly action: ReplyAction;
  /** Set when the action is handover; null otherwise. */
  readonly handoverReason: HandoverReason | null;
  /** One line, for the audit log and the staff-facing explanation. */
  readonly because: string;
}

const SEND: Omit<ReplyDecision, 'because'> = { action: 'send', handoverReason: null };

function handover(reason: HandoverReason, because: string): ReplyDecision {
  return { action: 'handover', handoverReason: reason, because };
}

function draft(because: string): ReplyDecision {
  return { action: 'draft', handoverReason: null, because };
}

/**
 * Decide what to do with a reply the assistant has written.
 *
 * On `low_confidence`: a reply the assistant is unsure of becomes a draft,
 * not a handover. A draft keeps a person in control of what the customer
 * reads without taking the conversation away from the assistant, and it is
 * one click to approve. `low_confidence` remains a handover reason for 1.3,
 * where a staff member escalating a conversation can cite it; the assistant
 * itself does not use it to walk away.
 */
export function decideReply(candidate: ReplyCandidate, settings: AgentSettings): ReplyDecision {
  // 1. Safety and intent, read from the customer's own words. Before
  //    everything, including before we look at whether we have an answer.
  const risk = riskIn(candidate.question);
  if (risk) {
    return handover(risk, `the customer's message was read as ${risk.replace(/_/g, ' ')}`);
  }

  // 2. Could any model answer at all?
  if (!candidate.modelAvailable) {
    return handover('model_unavailable', 'no model was reachable');
  }

  const reply = candidate.reply?.trim();
  if (!reply) {
    return handover('no_source', 'the assistant produced no reply');
  }

  // 3. Sourcing. An answer with nothing approved behind it is a guess, and
  //    a guess in a business's own voice is worse than silence.
  if (candidate.sourceChunkIds.length === 0) {
    return handover('no_source', 'no approved content matched the question');
  }

  // 4. AI-05, the hard rule. Having *a* source is not enough: if the reply
  //    states a figure, that figure has to be in the approved text. This is
  //    the check that stops a confident invented price, which is the single
  //    most expensive thing this product could do to a customer.
  const invented = unsourcedFigures(reply, candidate.sourceText);
  if (invented.length > 0) {
    return handover(
      'no_source',
      `the reply stated ${invented.join(', ')}, which is not in the approved content`,
    );
  }

  // 5. Confidence, then mode. Both can only turn a send into a draft.
  const confident = candidate.confidence >= settings.confidenceLimit;
  if (!confident) {
    return draft(
      `confidence ${candidate.confidence.toFixed(2)} is below the limit of ${settings.confidenceLimit.toFixed(2)}`,
    );
  }

  if (settings.mode !== 'auto_send') {
    return draft('the assistant is set to draft every reply');
  }

  // 6. AI-07: auto_send is not allowed until the 50-question test has been
  //    passed. An owner can switch the mode on at any time; this is what
  //    stops that switch taking effect before anybody has checked the
  //    assistant's answers.
  if (!settings.qaPassedAt) {
    return draft('the 50-question test has not been passed yet');
  }

  return { ...SEND, because: `confident, sourced, and nothing in the message needed a person` };
}

// ---------------------------------------------------------------------------
// Greetings
// ---------------------------------------------------------------------------

/**
 * A message that is only hello.
 *
 * "hi", "hello", "namaste", "gm" — a person opening a conversation before
 * saying what they want. It is not a question, so retrieval finds nothing
 * for it, and the assistant used to treat that as "no approved content
 * matched" and hand the customer to a human. A business whose assistant
 * cannot say hello looks broken, and the handover also switched the
 * assistant off for the rest of that conversation.
 *
 * The test is deliberately strict: the whole message, once punctuation and
 * emoji are stripped, must be greeting words and nothing else. "hi what
 * time do you open" is a question and goes down the normal path, because
 * answering it with hello would be worse than useless.
 */
const GREETING_WORDS = new Set([
  // English
  'hi',
  'hii',
  'hiii',
  'hiiii',
  'hiiiii',
  'hello',
  'helo',
  'hey',
  'heya',
  'yo',
  'gm',
  'gn',
  'good',
  'morning',
  'afternoon',
  'evening',
  'greetings',
  'there',
  'anyone',
  'hllo',
  'hlo',
  // Hindi and Hinglish, as people actually type them
  'namaste',
  'namaskar',
  'namaskaar',
  'hlw',
  'salaam',
  'salam',
  'assalamualaikum',
  'adaab',
  'sat',
  'sri',
  'akal',
  'ji',
  'haanji',
  'hanji',
]);

/**
 * What a messaging app sends on the customer's behalf when they arrive.
 *
 * Telegram sends /start the moment somebody taps Start on a bot, before
 * they have typed anything. It is not a question and there is no approved
 * content that answers it, so it used to reach retrieval, find nothing,
 * and become a no_source handover — which switches the assistant off for
 * the rest of the conversation.
 *
 * Every Telegram customer therefore disabled the assistant on arrival,
 * and the first thing the business saw was a conversation already needing
 * a person, for a message the customer did not write. It is an opening,
 * so it is answered like one.
 */
const OPENING_COMMANDS: ReadonlySet<string> = new Set(['/start']);

export function isGreetingOnly(text: string): boolean {
  if (OPENING_COMMANDS.has(text.trim().toLowerCase())) return true;

  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/u)
    .filter((word) => word.length > 0);

  if (words.length === 0 || words.length > 4) return false;
  return words.every((word) => GREETING_WORDS.has(word));
}

/**
 * What to say back to a hello.
 *
 * It states nothing: no hours, no prices, no promises. That is what makes
 * it safe to send without a source behind it and without a model writing
 * it, and it is why this text lives here rather than being generated. It
 * asks the one question that moves the conversation forward.
 */
const GREETING_REPLY: Record<Language, (business: string) => string> = {
  en: (business) => `Hello! Thanks for messaging ${business}. How can we help you today?`,
  hi: (business) => `नमस्ते! ${business} को संदेश भेजने के लिए धन्यवाद। हम आपकी किस तरह मदद कर सकते हैं?`,
  'hi-en': (business) =>
    `Namaste! ${business} ko message karne ke liye dhanyavaad. Hum aapki kya madad kar sakte hain?`,
};

export function greetingReply(language: Language, businessName: string): string {
  const business = businessName.trim() || 'us';
  return GREETING_REPLY[language](business);
}
