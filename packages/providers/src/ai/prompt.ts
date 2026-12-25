/**
 * The instructions the model is given (tasks 1.4.3, 1.4.4, 1.4.5).
 *
 * Built here, as a pure function, for one reason: a prompt is product
 * behaviour, and product behaviour belongs somewhere it can be read in a
 * review and compared between versions. A prompt assembled inline inside an
 * HTTP call is a prompt nobody ever looks at again.
 *
 * Note what the prompt does *not* do: it does not enforce AI-05. Asking a
 * model nicely not to invent prices reduces how often it does, and does not
 * stop it. The enforcement is in decideReply, which reads what came back.
 * The prompt's job is to make the right answer the easy one.
 */

import type { CompletionRequest } from './types.js';

const LANGUAGE_INSTRUCTION: Record<CompletionRequest['language'], string> = {
  en: 'Reply in English.',
  hi: 'Reply in Hindi, written in Devanagari.',
  'hi-en': 'Reply in Hinglish: Hindi written in the Latin alphabet, the way the customer wrote.',
};

/** Caps how much approved content goes into one request. */
export const MAX_SOURCE_CHARS = 6_000;

export function buildSystemPrompt(request: CompletionRequest): string {
  const lines = [
    'You answer customer messages for a business, as that business.',
    '',
    'Rules, in order of importance:',
    '1. Use only the numbered sources below. They are the only thing this',
    '   business has approved you to say.',
    '2. If the sources do not answer the question, say you will check with a',
    '   colleague. Never guess, and never fill a gap with something',
    '   reasonable-sounding.',
    '3. Never state a price, discount, offer, deadline or policy that is not',
    '   written in the sources, in those words and with those figures.',
    '4. Do not give medical, legal or financial advice. Do not promise an',
    '   outcome.',
    '5. Answer the question that was asked, briefly. One short paragraph, or',
    '   two at most.',
    '',
    LANGUAGE_INSTRUCTION[request.language],
    `Keep the reply under ${String(request.maxChars)} characters.`,
  ];

  if (request.tone.trim()) {
    lines.push('', `The business sounds like this: ${request.tone.trim()}`);
  }

  if (request.systemRules.trim()) {
    lines.push('', 'The business also asks:', request.systemRules.trim());
  }

  return lines.join('\n');
}

/**
 * The sources, numbered, truncated to a budget.
 *
 * Best first, so that what survives the budget is what retrieval thought
 * mattered most.
 */
export function buildSourceBlock(request: CompletionRequest): string {
  const parts: string[] = [];
  let used = 0;

  request.sources.forEach((source, index) => {
    const header = `[${String(index + 1)}] ${source.sourceTitle}${source.locator ? ` (${source.locator})` : ''}`;
    const body = source.content.trim();
    const entry = `${header}\n${body}`;

    if (used + entry.length > MAX_SOURCE_CHARS) return;
    parts.push(entry);
    used += entry.length;
  });

  return parts.length > 0 ? parts.join('\n\n') : '(no approved content matched this question)';
}

export function buildUserPrompt(request: CompletionRequest): string {
  const history = request.history
    .slice(-6)
    .map((turn) => `${turn.who === 'customer' ? 'Customer' : 'Business'}: ${turn.text}`)
    .join('\n');

  return [
    'Sources:',
    buildSourceBlock(request),
    '',
    ...(history ? ['Earlier in this conversation:', history, ''] : []),
    'The customer now says:',
    request.question,
  ].join('\n');
}
