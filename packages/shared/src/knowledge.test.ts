import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  CHUNK_MAX_CHARS,
  chunkText,
  htmlToText,
  normaliseQuestion,
  tidyText,
} from './knowledge.ts';

describe('tidyText', () => {
  it('collapses runs of spaces without joining words', () => {
    assert.equal(tidyText('the   signature    package'), 'the signature package');
  });

  it('keeps paragraph breaks, which are the only topic signal we have', () => {
    assert.equal(tidyText('one\n\n\n\ntwo'), 'one\n\ntwo');
  });

  it('turns a non-breaking space into a space, so prices match', () => {
    assert.equal(tidyText('Rs\u00a01200'), 'Rs 1200');
  });
});

describe('htmlToText', () => {
  it('keeps what a reader would see', () => {
    const text = htmlToText('<h1>Prices</h1><p>Signature package: Rs 1200.</p>');
    assert.match(text, /Prices/);
    assert.match(text, /Rs 1200/);
  });

  it('throws away scripts and styles rather than flattening them', () => {
    const text = htmlToText(
      '<p>Open at 9</p><script>var secret = "token";</script><style>.a{color:red}</style>',
    );
    assert.doesNotMatch(text, /secret|token|color/);
    assert.match(text, /Open at 9/);
  });

  it('decodes the entities a price list is full of', () => {
    assert.match(htmlToText('<p>&rupee;1,200 &ndash; 90&nbsp;minutes</p>'), /₹1,200 – 90 minutes/);
  });

  it('leaves a malformed entity alone rather than failing the upload', () => {
    assert.match(htmlToText('<p>Tom &amp Jerry &#x; &notareal;</p>'), /Tom/);
  });

  it('separates table cells so a row does not become one word', () => {
    assert.match(htmlToText('<tr><td>Cut</td><td>Rs 300</td></tr>'), /Cut \| Rs 300/);
  });

  it('breaks paragraphs apart so the chunker has boundaries', () => {
    assert.match(htmlToText('<p>One</p><p>Two</p>'), /One\n\nTwo/);
  });
});

describe('chunkText', () => {
  it('returns nothing for nothing', () => {
    assert.deepEqual(chunkText(''), []);
    assert.deepEqual(chunkText('   \n\n  '), []);
  });

  it('keeps a short document as one chunk, rather than dropping it', () => {
    const chunks = chunkText('We open at 9 and close at 7.');
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0]?.ordinal, 1);
  });

  it('groups the short paragraphs of an FAQ instead of making one chunk each', () => {
    const faq = Array.from(
      { length: 12 },
      (_, index) => `Q${String(index)}?\nA short answer.`,
    ).join('\n\n');
    const chunks = chunkText(faq);

    assert.ok(chunks.length < 12, `expected grouping, got ${String(chunks.length)} chunks`);
    assert.ok(chunks.length >= 1);
  });

  it('never exceeds the hard maximum', () => {
    const long = 'Sentence number one. '.repeat(600);
    for (const chunk of chunkText(long)) {
      assert.ok(
        chunk.content.length <= CHUNK_MAX_CHARS,
        `chunk was ${String(chunk.content.length)} characters`,
      );
    }
  });

  it('cuts a Hindi paragraph on its danda, not in the middle of a word', () => {
    const hindi = 'हम सुबह नौ बजे खुलते हैं। शनिवार को भी खुला रहता है। '.repeat(40);
    const chunks = chunkText(hindi);

    assert.ok(chunks.length > 1);
    for (const chunk of chunks) {
      assert.ok(chunk.content.length <= CHUNK_MAX_CHARS);
    }
  });

  it('handles a price table pasted as one enormous sentence', () => {
    const table = Array.from(
      { length: 200 },
      (_, index) => `Service ${String(index)} Rs ${String(index * 100)}`,
    ).join(', ');
    const chunks = chunkText(table);

    assert.ok(chunks.length > 1);
    for (const chunk of chunks) {
      assert.ok(chunk.content.length <= CHUNK_MAX_CHARS);
      // Cut between words, so a chunk never ends on a dangling "Rs".
      assert.doesNotMatch(chunk.content, /\bRs\s*$/u);
    }
  });

  it('numbers chunks from one, in order', () => {
    const chunks = chunkText('Paragraph one is here.\n\n'.repeat(40));
    assert.deepEqual(
      chunks.map((chunk) => chunk.ordinal),
      chunks.map((_, index) => index + 1),
    );
  });

  it('records a locator when one is given', () => {
    const chunks = chunkText(
      'Opening hours are nine to seven, every day of the week.',
      () => 'page 2',
    );
    assert.equal(chunks[0]?.locator, 'page 2');
  });
});

describe('normaliseQuestion', () => {
  it('groups two phrasings of the same question', () => {
    assert.equal(
      normaliseQuestion('Hi, do you do keratin?'),
      normaliseQuestion('do you do keratin'),
    );
  });

  it('strips an opening courtesy in Hindi too', () => {
    assert.equal(normaliseQuestion('Namaste, keratin karte ho?'), 'keratin karte ho');
  });

  it('keeps questions that differ by one important word apart', () => {
    assert.notEqual(normaliseQuestion('can I cancel'), normaliseQuestion('can I change'));
  });

  it('keeps Devanagari, which is not punctuation', () => {
    assert.equal(normaliseQuestion('क्या आप खुले हैं?'), 'क्या आप खुले हैं');
  });

  it('stays inside the column it is stored in', () => {
    assert.ok(normaliseQuestion('word '.repeat(300)).length <= 500);
  });
});
