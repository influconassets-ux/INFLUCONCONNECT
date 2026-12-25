/**
 * Turning what a business uploads into something searchable (task 1.4.1).
 *
 * All pure: text in, text out. Extraction touches the network and the file
 * system and belongs in a service; deciding where a passage ends does not,
 * and putting it here means the rule can be tested against the awkward
 * cases — a price list with no full stops, an FAQ where every answer is one
 * line, a Hindi paragraph with no spaces around its danda.
 */

/**
 * How big a chunk should be.
 *
 * Small enough that a retrieved passage is mostly about one thing, large
 * enough that a price and the condition attached to it do not end up in
 * different chunks — which is the failure that produces a correctly sourced
 * and completely misleading answer.
 */
export const CHUNK_TARGET_CHARS = 900;
export const CHUNK_MAX_CHARS = 1_400;
export const CHUNK_OVERLAP_CHARS = 120;

/** Below this a chunk is noise: a heading on its own, a page number. */
export const CHUNK_MIN_CHARS = 40;

export interface Chunk {
  readonly ordinal: number;
  readonly content: string;
  /** Where in the source this came from, shown to staff beside a reply. */
  readonly locator: string | null;
}

/**
 * Collapse the whitespace a document arrives with, without joining words.
 *
 * Keeps paragraph breaks, because they are the best available signal for
 * where one topic ends.
 */
export function tidyText(raw: string): string {
  return raw
    .replace(/\r\n?/gu, '\n')
    .replace(/\u00a0/gu, ' ')
    .replace(/[ \t]+/gu, ' ')
    .replace(/ ?\n ?/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

/**
 * Strip markup, keeping the text a reader would see.
 *
 * Script and style contents are removed rather than flattened: a page's
 * JavaScript is not knowledge, and leaving it in poisons retrieval with
 * variable names. Block elements become paragraph breaks so the chunker has
 * something to work with.
 *
 * This is not a parser and does not pretend to be. It runs on pages we
 * fetched ourselves, the output is text that a person approves before it is
 * ever used, and it never becomes HTML again.
 */
export function htmlToText(html: string): string {
  const withoutCode = html
    .replace(/<!--[\s\S]*?-->/gu, ' ')
    .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/giu, ' ');

  const withBreaks = withoutCode
    .replace(/<\/(p|div|section|article|h[1-6]|li|tr|blockquote|pre)>/giu, '\n\n')
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<\/(td|th)>/giu, ' | ');

  const text = withBreaks.replace(/<[^>]*>/gu, ' ');

  return tidyText(decodeEntities(text));
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  rsquo: '\u2019',
  lsquo: '\u2018',
  rdquo: '\u201d',
  ldquo: '\u201c',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  rupee: '\u20b9',
};

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/gu, (_, digits: string) => safeCodePoint(Number.parseInt(digits, 10)))
    .replace(/&([a-z]+);/giu, (whole, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? whole);
}

function safeCodePoint(code: number): string {
  // Lone surrogates and out-of-range values throw; a malformed entity is not
  // worth failing an upload over.
  if (!Number.isFinite(code) || code < 32 || code > 0x10ffff) return ' ';
  if (code >= 0xd800 && code <= 0xdfff) return ' ';
  return String.fromCodePoint(code);
}

/**
 * Split text into chunks on paragraph boundaries where possible.
 *
 * The rules, in order:
 *
 *  1. Never split mid-sentence if a sentence boundary is available.
 *  2. Keep consecutive short paragraphs together until the target size — an
 *     FAQ is dozens of two-line answers, and one chunk each would retrieve
 *     terribly.
 *  3. Overlap consecutive chunks slightly, so a sentence that straddles a
 *     boundary is wholly present in one of them.
 */
export function chunkText(raw: string, locatorFor?: (ordinal: number) => string | null): Chunk[] {
  const text = tidyText(raw);
  if (!text) return [];

  const blocks = text.split(/\n{2,}/u).flatMap(splitOversizedBlock);

  const chunks: Chunk[] = [];
  let buffer = '';

  const flush = () => {
    const content = buffer.trim();
    buffer = '';
    if (content.length < CHUNK_MIN_CHARS) return;

    const ordinal = chunks.length + 1;
    chunks.push({ ordinal, content, locator: locatorFor?.(ordinal) ?? null });
  };

  for (const block of blocks) {
    if (buffer && buffer.length + block.length + 2 > CHUNK_TARGET_CHARS) {
      const tail = overlapTail(buffer);
      flush();
      buffer = tail;
    }
    buffer += (buffer ? '\n\n' : '') + block;
  }
  flush();

  // A document shorter than the minimum is still the business's content.
  // Dropping it silently is how an owner ends up with an approved source
  // that answers nothing.
  if (chunks.length === 0 && text.length > 0) {
    return [{ ordinal: 1, content: text, locator: locatorFor?.(1) ?? null }];
  }

  return chunks;
}

/** A block longer than the hard maximum, cut at sentence boundaries. */
function splitOversizedBlock(block: string): string[] {
  if (block.length <= CHUNK_MAX_CHARS) return [block];

  // The danda (।) ends a sentence in Devanagari, and a document in Hindi
  // has no full stops at all.
  const sentences = block.split(/(?<=[.!?।])\s+/u);
  const parts: string[] = [];
  let current = '';

  for (const sentence of sentences) {
    if (current && current.length + sentence.length + 1 > CHUNK_TARGET_CHARS) {
      parts.push(current);
      current = '';
    }

    if (sentence.length > CHUNK_MAX_CHARS) {
      // One sentence longer than a whole chunk: a price table pasted as a
      // paragraph, usually. Cut it on word boundaries rather than letters.
      if (current) {
        parts.push(current);
        current = '';
      }
      parts.push(...cutOnWords(sentence));
      continue;
    }

    current += (current ? ' ' : '') + sentence;
  }

  if (current) parts.push(current);
  return parts;
}

/**
 * Cut an over-long sentence without separating a figure from its label.
 *
 * A price list pasted as one paragraph is the common case, and cutting it
 * purely on words produces a chunk ending "... Service 132 Rs" with the
 * amount at the start of the next one. Retrieved on its own, that passage
 * reads as a service with no price, which is worse than not retrieving it.
 *
 * So the list is cut on its own commas first, keeping each item whole, and
 * a trailing currency label is pushed forward as a backstop for text that
 * has no commas to cut on.
 */
function cutOnWords(sentence: string): string[] {
  const items = sentence.split(/(?<=,)\s+/u);
  const units = items.flatMap((item) =>
    item.length > CHUNK_TARGET_CHARS ? item.split(' ') : [item],
  );

  const parts: string[] = [];
  let current = '';

  const push = () => {
    const trimmed = current.trim();
    if (trimmed) parts.push(trimmed);
    current = '';
  };

  for (const unit of units) {
    if (current && current.length + unit.length + 1 > CHUNK_TARGET_CHARS) {
      const orphan = trailingLabel(current);
      if (orphan) current = current.slice(0, -orphan.length);
      push();
      current = orphan;
    }
    current += (current && !current.endsWith(' ') ? ' ' : '') + unit;
  }

  push();
  return parts;
}

/** A currency marker or bare label left at the end of a cut. */
function trailingLabel(text: string): string {
  const match = /\s(?:rs\.?|inr|₹|from|only|approx\.?)$/iu.exec(text);
  return match ? match[0].trimStart() : '';
}

/** The last sentence or so of a chunk, repeated at the start of the next. */
function overlapTail(buffer: string): string {
  if (buffer.length <= CHUNK_OVERLAP_CHARS) return '';

  const tail = buffer.slice(-CHUNK_OVERLAP_CHARS);
  const boundary = tail.search(/(?<=[.!?।])\s/u);
  return boundary === -1 ? '' : tail.slice(boundary + 1).trim();
}

// ---------------------------------------------------------------------------
// Grouping questions nobody could answer (task 1.4.8)
// ---------------------------------------------------------------------------

/**
 * The form two phrasings of the same question share.
 *
 * Lower-cased, punctuation stripped, spaces collapsed, and a few opening
 * courtesies removed, so "Hi, do you do keratin?" and "do you do keratin"
 * are one row in the unanswered list rather than two. Written here so that
 * the rule is tested, and stored in a column so that the database can hold
 * the uniqueness constraint the upsert relies on.
 *
 * Deliberately not stemming or removing stop words: "can I cancel" and "can
 * I change" must stay different questions.
 */
export function normaliseQuestion(question: string): string {
  const stripped = question
    .toLowerCase()
    .replace(/^(hi|hey|hello|namaste|namaskar|sir|madam|ji)\b[\s,.!-]*/giu, '')
    // \p{M} keeps Devanagari vowel signs, which are marks rather than
    // letters: without it क्या becomes "क य".
    .replace(/[^\p{L}\p{N}\p{M}\s]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();

  // The column allows 500; truncating here keeps the grouping key and the
  // constraint in step.
  return stripped.slice(0, 500);
}
