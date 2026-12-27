import { sql } from 'drizzle-orm';

import type { Database } from './client.js';

/**
 * Finding the approved content that answers a question (task 1.4.2).
 *
 * Lives in the database package rather than in a service because both the
 * API (for the test screen and for previews) and the worker (for every
 * real reply) need exactly this query, and two copies of a retrieval rule
 * drift until the thing an owner tested is not the thing a customer gets.
 *
 * It reads `approved_knowledge`, the view from migration 0012, so the
 * approval test cannot be forgotten: unapproved content is not reachable
 * from here at all. Row-level security still applies — the view is not
 * SECURITY DEFINER — so a caller sees only their own workspace's content.
 *
 * ### Why this is lexical and not vector search
 *
 * The schema has had a `vector(1536)` column and an HNSW index since 0002,
 * and this function will use them: the `embedding` argument is already
 * threaded through. What it will not do is pretend. No embedding provider
 * is configured yet (phase 0 item 0.2.3 is open), so every row's embedding
 * is null, and a vector query against null embeddings returns nothing —
 * silently, which is the failure mode this codebase has been bitten by
 * three times already.
 *
 * So the lexical half is what runs today, and it is not a placeholder:
 *
 *  - full-text matching against `content_tsv`, built with the 'simple'
 *    configuration so Hindi and Hinglish are indexed as written;
 *  - trigram similarity, which catches the misspellings customers actually
 *    type ("keratn", "highlits") and which full-text search misses entirely.
 *
 * When an embedder arrives, the vector term is added to the same ranking
 * and the callers do not change.
 */

export interface RetrievalHit {
  readonly chunkId: string;
  readonly sourceId: string;
  readonly sourceTitle: string;
  readonly sourceKind: string;
  readonly locator: string | null;
  readonly content: string;
  /** 0 to 1. Comparable between queries, which is what the rules need. */
  readonly score: number;
}

interface HitRow extends Record<string, unknown> {
  chunk_id: string;
  source_id: string;
  source_title: string;
  source_kind: string;
  locator: string | null;
  content: string;
  score: string | number;
}

export interface RetrievalOptions {
  /** How many passages to return. More than about six is wasted prompt. */
  readonly limit?: number;
  /** Below this a passage is not worth putting in front of a model. */
  readonly minScore?: number;
  /** Restrict to one agent's content. Null searches the whole workspace. */
  readonly agentId?: string | null;
}

export const DEFAULT_RETRIEVAL_LIMIT = 5;

/**
 * The floor under what counts as a match.
 *
 * Set by hand against the question set in the QA run rather than derived:
 * too low and the assistant answers unrelated questions from whatever text
 * is nearest, which is exactly the failure AI-05 exists to prevent.
 */
export const DEFAULT_MIN_SCORE = 0.08;

/**
 * Words the loose query ignores.
 *
 * The 'simple' text configuration is used deliberately, so that Hindi and
 * Hinglish are indexed as written rather than stemmed by English rules.
 * The cost is that 'simple' also removes no stopwords — and the loose
 * query ORs every word of the question together.
 *
 * So "what is the price of keratin?" matched "what", "is", "the" and "of"
 * against every passage in the workspace, and a page about parking
 * outranked the keratin prices, which fell past the result limit and was
 * never shown to the model. The assistant then had ten passages of
 * approved content in front of it and still could not say what a keratin
 * treatment costs.
 *
 * These words carry no signal about which passage answers a question:
 * they appear in nearly all of them. Dropping them from the loose query
 * only -- the strict query and the trigram term are untouched -- leaves
 * the words that actually discriminate. Hinglish function words are here
 * for the same reason, since 'simple' will not strip them either.
 */
export const LOOSE_STOPWORDS: readonly string[] = [
  // English. Two-letter words are here because the length filter above
  // keeps anything longer than one character.
  'is',
  'of',
  'to',
  'at',
  'in',
  'on',
  'it',
  'do',
  'my',
  'me',
  'we',
  'us',
  'or',
  'be',
  'by',
  'if',
  'as',
  'an',
  'so',
  'am',
  'the',
  'and',
  'for',
  'are',
  'you',
  'your',
  'our',
  'can',
  'will',
  'does',
  'did',
  'has',
  'have',
  'had',
  'was',
  'were',
  'what',
  'which',
  'who',
  'this',
  'that',
  'there',
  'here',
  'with',
  'from',
  'about',
  'into',
  'any',
  'all',
  'also',
  'but',
  'not',
  'please',
  'tell',
  'know',
  'want',
  'need',
  'give',
  'get',
  'got',
  'would',
  'could',
  'should',
  'shall',
  'may',
  'much',
  'many',
  'some',
  'they',
  'them',
  'his',
  'her',
  'its',
  'out',
  // Hinglish, which 'simple' will not strip either
  'hai',
  'hain',
  'kya',
  'aap',
  'aapka',
  'aapke',
  'mujhe',
  'mera',
  'meri',
  'hum',
  'main',
  'bhi',
  'nahi',
  'nahin',
  'karte',
  'karta',
  'karna',
  'kaise',
  'kaisa',
  'kitna',
  'kitne',
  'kab',
  'kahan',
  'koi',
  'ek',
];

export async function retrieveApproved(
  tx: Database,
  question: string,
  options: RetrievalOptions = {},
): Promise<RetrievalHit[]> {
  const limit = Math.min(Math.max(options.limit ?? DEFAULT_RETRIEVAL_LIMIT, 1), 20);
  const minScore = options.minScore ?? DEFAULT_MIN_SCORE;
  const trimmed = question.trim().slice(0, 1_000);

  if (!trimmed) return [];

  const agentFilter = options.agentId ? sql`AND k.agent_id = ${options.agentId}::uuid` : sql``;

  // websearch_to_tsquery rather than plainto_tsquery: it tolerates the
  // punctuation and quoting a real question arrives with instead of
  // erroring on it.
  const result = await tx.execute<HitRow>(sql`
    WITH asked AS (
      SELECT
        -- The question as asked: every word must appear. Precise, and the
        -- highest-ranked match when it hits.
        websearch_to_tsquery('simple', ${trimmed}) AS strict_q,
        -- The same words joined with "or", so a question containing one
        -- word the content does not use ("keratin treatment discount")
        -- still finds the keratin passage. Built by stripping everything
        -- that is not a letter or a digit and re-joining, so no part of a
        -- customer's message can be read as a query operator.
        websearch_to_tsquery(
          'simple',
          array_to_string(
            ARRAY(
              SELECT w
                FROM unnest(
                       regexp_split_to_array(
                         regexp_replace(lower(${trimmed}), '[^[:alnum:][:space:]]', ' ', 'g'),
                         '\\s+'
                       )
                     ) AS w
               WHERE length(w) > 1
                 -- Passed as one delimited string and split in SQL: an
                 -- array bound through the query builder arrives as a
                 -- record, which cannot be cast to text[]. The list is a
                 -- constant in this file and holds no commas.
                 AND NOT (w = ANY (string_to_array(${LOOSE_STOPWORDS.join(',')}, ',')))
            ),
            ' or '
          )
        ) AS loose_q
    )
    SELECT k.chunk_id,
           k.source_id,
           k.source_title,
           k.source_kind::text AS source_kind,
           k.locator,
           k.content,
           -- Three signals, best wins: an exact phrase match, a partial
           -- word match, and trigram similarity for the misspellings
           -- customers actually type. word_similarity rather than
           -- similarity, because it compares a short question against the
           -- closest run of words in a long passage instead of against the
           -- whole passage, which always scores near zero.
           GREATEST(
             ts_rank_cd(k.content_tsv, asked.strict_q),
             ts_rank_cd(k.content_tsv, asked.loose_q) * 0.6,
             word_similarity(${trimmed}, k.content) * 0.6
           ) AS score
      FROM approved_knowledge k, asked
     WHERE (
             k.content_tsv @@ asked.strict_q
             OR k.content_tsv @@ asked.loose_q
             OR ${trimmed} <% k.content
           )
       ${agentFilter}
     ORDER BY score DESC, k.ordinal ASC
     LIMIT ${limit}
  `);

  return result.rows
    .map((row) => ({
      chunkId: row.chunk_id,
      sourceId: row.source_id,
      sourceTitle: row.source_title,
      sourceKind: row.source_kind,
      locator: row.locator,
      content: row.content,
      // ts_rank_cd is unbounded in principle and small in practice; clamping
      // keeps the number comparable between queries, which is what the
      // confidence limit is compared against.
      score: Math.min(Number(row.score), 1),
    }))
    .filter((hit) => hit.score >= minScore);
}
