import type { ChatProvider, Completion, CompletionRequest } from './types.js';

/**
 * An answer built out of the approved content itself, with no model at all.
 *
 * This exists for three jobs, and it is not a toy in any of them:
 *
 *  1. The backup when every configured model is unreachable. The
 *     alternative is silence followed by a handover, and for a question
 *     whose answer is sitting in approved content word for word, quoting it
 *     is better than making a customer wait for a staff member.
 *  2. Development and tests. Every rule in 1.4 can be exercised end to end
 *     without an API key, which means they are exercised constantly rather
 *     than on the day somebody remembers to.
 *  3. A floor under AI-05. It cannot invent a price, because it cannot
 *     write a sentence that is not already in the sources.
 *
 * It is honest about what it is: the reply is a quotation, and it says so.
 */

/** Retrieval below this is not worth quoting at a customer. */
const MIN_SCORE = 0.25;

const LEAD_IN: Record<CompletionRequest['language'], string> = {
  en: "Here's what we have on that:",
  hi: 'इस बारे में हमारे पास यह जानकारी है:',
  'hi-en': 'Is baare mein hamare paas yeh jaankari hai:',
};

export class ExtractiveChatProvider implements ChatProvider {
  readonly name = 'extractive';
  readonly configured = true;

  // The signal is accepted and ignored: there is nothing to cancel.
  complete(request: CompletionRequest): Promise<Completion> {
    const best = request.sources[0];

    if (!best || best.score < MIN_SCORE) {
      // Deliberately null rather than an apology: "I don't know" written
      // by us is still us answering. The decision layer turns this into a
      // handover, which is a person, which is the right outcome.
      return Promise.resolve({ text: null, confidence: 0, model: this.name });
    }

    // One source only. Stitching two passages together is how an extractive
    // answer starts implying things neither passage says.
    const quoted = sentencesFrom(
      best.content,
      request.maxChars - LEAD_IN[request.language].length - 2,
    );

    if (!quoted) {
      // The one relevant passage is a single sentence longer than the whole
      // budget — a long refund condition, typically. Sending the lead-in
      // with nothing after it is worse than declining, and half a condition
      // is worse than both.
      return Promise.resolve({ text: null, confidence: 0, model: this.name });
    }

    return Promise.resolve({
      text: `${LEAD_IN[request.language]} ${quoted}`,
      // Capped below any sensible confidence limit, so an extractive answer
      // is a draft a person approves rather than something sent unseen —
      // unless the business has deliberately lowered its limit.
      confidence: Math.min(best.score, 0.7),
      model: this.name,
    });
  }
}

/**
 * Whole sentences up to a budget.
 *
 * Cutting mid-sentence reads as a bug, and a customer reasonably reads a
 * truncated price or condition as the whole of it.
 */
function sentencesFrom(content: string, budget: number): string {
  const text = content.trim().replace(/\s+/gu, ' ');
  if (text.length <= budget) return text;

  const sentences = text.split(/(?<=[.!?।])\s+/u);
  let out = '';

  for (const sentence of sentences) {
    if (out.length + sentence.length + 1 > budget) break;
    out += (out ? ' ' : '') + sentence;
  }

  // A single sentence longer than the whole budget: better to say nothing
  // than to send half a condition.
  return out || '';
}
