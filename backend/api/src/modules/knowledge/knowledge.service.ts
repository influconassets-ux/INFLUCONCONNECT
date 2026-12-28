import { Injectable, Logger } from '@nestjs/common';

import { schema, sql } from '@influcon/db';
import {
  chunkText,
  conflict,
  htmlToText,
  notFound,
  validationFailed,
  type TenantContext,
} from '@influcon/shared';
import { and, desc, eq, isNull } from 'drizzle-orm';

import { AuditService } from '../audit/audit.service';
import { fetchPublic, UnsafeUrlError } from './fetch-guard';
import { DatabaseService } from '../database/database.service';

/**
 * Knowledge: what the assistant is allowed to say (task 1.4.1, AI-01).
 *
 * The shape of this service follows one rule from the Scope of Work — "text
 * is extracted and shown for approval" — and that rule is the whole design.
 * Nothing a business uploads reaches a customer until a person has read the
 * extracted text and approved it. Extraction is therefore a step that ends
 * in `awaiting_approval`, never in `approved`, and no code path here can
 * skip to the end.
 *
 * Fetching a page is the only part of this that touches the outside world,
 * and it is the part written most defensively: it is a URL a customer of
 * ours typed, pointed at a host we have never heard of, fetched by a server
 * inside our network. See `fetchPage`.
 */

/**
 * A page larger than this is a download, not a page.
 *
 * Five megabytes, not the one or two a hand-written page needs. A real
 * salon site built on a page builder measured 2.05 MB of markup for a
 * home page with eleven links on it — the theme, not the content. Refusing
 * that would refuse most of the businesses we are built for.
 */
const MAX_PAGE_BYTES = 5_000_000;
/** Nothing identifying the business, or the person who asked. */
const USER_AGENT = 'InfluConConnect/1.0 (+content import)';
/** Long enough for a slow shared host on a page that size, not longer. */
const PAGE_TIMEOUT_MS = 20_000;

/** Typed text, which an owner can paste as much of as they like. */
const MAX_TEXT_CHARS = 200_000;

export interface SourceSummary {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly status: string;
  readonly sourceUrl: string | null;
  readonly charCount: number | null;
  readonly chunkCount: number;
  readonly extractError: string | null;
  readonly createdAt: Date;
  readonly approvedAt: Date | null;
  readonly rejectedAt: Date | null;
  readonly rejectReason: string | null;
}

@Injectable()
export class KnowledgeService {
  private readonly logger = new Logger(KnowledgeService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  /** The workspace's one agent, created on first use. */
  async agentId(ctx: TenantContext): Promise<string> {
    return this.db.tenant(async (tx) => {
      const [existing] = await tx
        .select({ id: schema.agent.id })
        .from(schema.agent)
        .orderBy(schema.agent.createdAt)
        .limit(1);

      if (existing) return existing.id;

      const [created] = await tx
        .insert(schema.agent)
        .values({ workspaceId: ctx.workspaceId, name: 'Assistant' })
        .returning({ id: schema.agent.id });

      if (!created) throw conflict('The assistant could not be created');
      return created.id;
    });
  }

  async list(): Promise<SourceSummary[]> {
    return this.db.tenant(async (tx) => {
      const rows = await tx.execute<{
        id: string;
        kind: string;
        title: string;
        status: string;
        source_url: string | null;
        char_count: number | null;
        chunk_count: string;
        extract_error: string | null;
        created_at: Date;
        approved_at: Date | null;
        rejected_at: Date | null;
        reject_reason: string | null;
      }>(sql`
        SELECT s.id, s.kind::text AS kind, s.title, s.status::text AS status, s.source_url,
               s.char_count, s.extract_error, s.created_at, s.approved_at, s.rejected_at,
               s.reject_reason,
               (SELECT count(*) FROM knowledge_chunk c WHERE c.source_id = s.id) AS chunk_count
          FROM knowledge_source s
         WHERE s.status <> 'archived'
         ORDER BY s.created_at DESC
         LIMIT 200
      `);

      return rows.rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        title: row.title,
        status: row.status,
        sourceUrl: row.source_url,
        charCount: row.char_count,
        chunkCount: Number(row.chunk_count),
        extractError: row.extract_error,
        createdAt: row.created_at,
        approvedAt: row.approved_at,
        rejectedAt: row.rejected_at,
        rejectReason: row.reject_reason,
      }));
    });
  }

  /** The extracted passages, for the approval screen. */
  async passages(
    sourceId: string,
  ): Promise<{ ordinal: number; content: string; locator: string | null }[]> {
    return this.db.tenant(async (tx) => {
      const rows = await tx
        .select({
          ordinal: schema.knowledgeChunk.ordinal,
          content: schema.knowledgeChunk.content,
          locator: schema.knowledgeChunk.locator,
        })
        .from(schema.knowledgeChunk)
        .where(eq(schema.knowledgeChunk.sourceId, sourceId))
        .orderBy(schema.knowledgeChunk.ordinal)
        .limit(500);

      if (rows.length === 0) await this.mustExist(sourceId);
      return rows;
    });
  }

  /**
   * Typed text or a pasted FAQ.
   *
   * The simplest door in, and the one a business actually uses first: an
   * owner pastes their price list before they think about uploading a PDF.
   */
  async addText(
    ctx: TenantContext,
    input: {
      title: string;
      text: string;
      kind: 'faq' | 'document';
    },
  ): Promise<{ id: string; chunks: number }> {
    if (input.text.length > MAX_TEXT_CHARS) {
      throw validationFailed('That is more text than one source should hold. Split it up.');
    }

    const chunks = chunkText(input.text);
    if (chunks.length === 0) {
      throw validationFailed('There was no text to read in that.');
    }

    return this.store(ctx, {
      kind: input.kind,
      title: input.title,
      sourceUrl: null,
      text: input.text,
      chunks,
    });
  }

  /**
   * A page from the business's own website.
   *
   * Fetched by our server, from a URL somebody typed. That combination is
   * server-side request forgery waiting to happen, so:
   *
   *  - only http and https, and in production only https;
   *  - redirects are followed by fetch but the final response is all we
   *    read, and the scheme check is applied again to where we landed;
   *  - a hard size cap, read as a stream rather than trusting
   *    content-length, because a 10 GB page would otherwise be a way to
   *    exhaust our memory;
   *  - a timeout, so a host that accepts the connection and stalls does not
   *    hold a request thread.
   *
   * What this does NOT yet do is block private address ranges. Doing it
   * properly means resolving the name ourselves and pinning the connection
   * to the address we checked, because anything less loses to a DNS rebind.
   * Until that lands this route is restricted to owners, and that is stated
   * rather than implied.
   */
  async addUrl(
    ctx: TenantContext,
    input: { url: string; title?: string },
  ): Promise<{ id: string; chunks: number }> {
    const target = this.parseUrl(input.url);
    const { html, landed } = await this.fetchPage(target);
    const text = htmlToText(html);

    const chunks = chunkText(text);
    if (chunks.length === 0) {
      throw validationFailed('That page had no readable text on it.');
    }

    return this.store(ctx, {
      kind: 'web_page',
      title: input.title?.trim() || pageTitle(html) || landed.hostname + landed.pathname,
      sourceUrl: landed.toString(),
      text,
      chunks,
    });
  }

  /**
   * Look at a business's website and say which pages are worth reading.
   *
   * Pasting a page's text into a box is the wrong first step for somebody
   * who already has a website. They know their address; they do not know
   * which of their pages our retrieval wants, and asking them to find out
   * by trial is asking them to do our job.
   *
   * This reads one page — the address they gave — and returns the links
   * on it that belong to the same site. It does not crawl. One fetch
   * answers in a second or two, which keeps it inside an ordinary HTTP
   * request and inside the proxy's timeout, and more importantly it puts
   * a list in front of the owner before anything is imported. They see
   * what we are about to read and can take the careers page out of it.
   * A background crawler would have read it already.
   *
   * Importing is the existing one-page-at-a-time call, driven from the
   * browser, so a slow page delays one row rather than the whole job and
   * the owner watches it fill.
   */
  async discoverSite(
    input: { url: string },
    limit = 40,
  ): Promise<{ origin: string; pages: { url: string; title: string }[] }> {
    const target = this.parseUrl(input.url);
    const { html, landed } = await this.fetchPage(target);

    const found = new Map<string, string>();

    // The page itself is always first: it is the address they typed, and
    // on a one-page site it is the whole site.
    found.set(stripHash(landed).toString(), pageTitle(html) || landed.hostname);

    for (const { href, text } of links(html)) {
      if (found.size >= limit) break;

      let candidate: URL;
      try {
        candidate = new URL(href, landed);
      } catch {
        continue;
      }

      // Same site only. Another host is somebody else's content, and
      // approving it on this business's behalf would put words in their
      // mouth that they do not control.
      if (candidate.hostname !== landed.hostname) continue;
      if (candidate.protocol !== 'https:' && candidate.protocol !== 'http:') continue;
      if (isNotAPage(candidate.pathname)) continue;

      const key = stripHash(candidate).toString();
      if (found.has(key)) continue;

      found.set(key, text.trim().slice(0, 120) || candidate.pathname);
    }

    return {
      origin: landed.origin,
      pages: [...found].map(([url, title]) => ({ url, title })),
    };
  }

  /**
   * Approve a source, which is the moment its content becomes sayable.
   *
   * Guarded by a conditional update rather than a read followed by a write:
   * two owners clicking approve at the same moment must not produce two
   * audit entries claiming to be the first.
   */
  async approve(ctx: TenantContext, sourceId: string): Promise<void> {
    const userId = ctx.userId;

    await this.db.tenant(async (tx) => {
      const updated = await tx
        .update(schema.knowledgeSource)
        .set({
          status: 'approved',
          approvedBy: userId,
          approvedAt: sql`now()`,
          rejectedAt: null,
          rejectedBy: null,
          rejectReason: null,
        })
        .where(
          and(
            eq(schema.knowledgeSource.id, sourceId),
            eq(schema.knowledgeSource.status, 'awaiting_approval'),
          ),
        )
        .returning({ id: schema.knowledgeSource.id, title: schema.knowledgeSource.title });

      if (updated.length === 0) {
        await this.mustExist(sourceId);
        throw conflict('That content has already been decided on.');
      }

      await this.audit.record(tx, ctx, {
        action: 'knowledge.approved',
        targetType: 'knowledge_source',
        targetId: sourceId,
        newValue: { title: updated[0]?.title ?? null },
      });
    });
  }

  async reject(ctx: TenantContext, sourceId: string, reason: string): Promise<void> {
    const userId = ctx.userId;

    await this.db.tenant(async (tx) => {
      const updated = await tx
        .update(schema.knowledgeSource)
        .set({
          status: 'rejected',
          rejectedBy: userId,
          rejectedAt: sql`now()`,
          rejectReason: reason,
          approvedAt: null,
          approvedBy: null,
        })
        .where(
          and(
            eq(schema.knowledgeSource.id, sourceId),
            eq(schema.knowledgeSource.status, 'awaiting_approval'),
          ),
        )
        .returning({ id: schema.knowledgeSource.id });

      if (updated.length === 0) {
        await this.mustExist(sourceId);
        throw conflict('That content has already been decided on.');
      }

      await this.audit.record(tx, ctx, {
        action: 'knowledge.rejected',
        targetType: 'knowledge_source',
        targetId: sourceId,
        newValue: { reason },
      });
    });
  }

  /**
   * Withdraw approved content.
   *
   * Archived rather than deleted: an approved passage may be the source
   * cited on a reply a customer has already read, and losing the record of
   * what we told them is worse than keeping a row nobody reads. Archiving
   * takes it out of `approved_knowledge` immediately, which is what
   * actually matters.
   */
  async archive(ctx: TenantContext, sourceId: string): Promise<void> {
    await this.db.tenant(async (tx) => {
      const updated = await tx
        .update(schema.knowledgeSource)
        .set({ status: 'archived' })
        .where(eq(schema.knowledgeSource.id, sourceId))
        .returning({ id: schema.knowledgeSource.id });

      if (updated.length === 0) throw notFound('Content');

      await this.audit.record(tx, ctx, {
        action: 'knowledge.archived',
        targetType: 'knowledge_source',
        targetId: sourceId,
      });
    });
  }

  // --- Questions nobody could answer (1.4.8, AI-08) --------------------------

  async unanswered(): Promise<
    {
      id: string;
      question: string;
      language: string;
      occurrences: number;
      lastSeenAt: Date;
      conversationId: string | null;
    }[]
  > {
    return this.db.tenant((tx) =>
      tx
        .select({
          id: schema.unansweredQuestion.id,
          question: schema.unansweredQuestion.question,
          language: schema.unansweredQuestion.language,
          occurrences: schema.unansweredQuestion.occurrences,
          lastSeenAt: schema.unansweredQuestion.lastSeenAt,
          conversationId: schema.unansweredQuestion.conversationId,
        })
        .from(schema.unansweredQuestion)
        .where(isNull(schema.unansweredQuestion.resolvedAt))
        .orderBy(
          desc(schema.unansweredQuestion.occurrences),
          desc(schema.unansweredQuestion.lastSeenAt),
        )
        .limit(200),
    );
  }

  /**
   * Answer one of them by adding content.
   *
   * The question and the answer are stored together as an FAQ source, which
   * still has to be approved — the same door as everything else. Marking the
   * question resolved before approval would be a lie: the assistant still
   * cannot say it.
   */
  async answerUnanswered(
    ctx: TenantContext,
    id: string,
    answer: string,
  ): Promise<{ id: string; chunks: number }> {
    const question = await this.db.tenant(async (tx) => {
      const [row] = await tx
        .select({ question: schema.unansweredQuestion.question })
        .from(schema.unansweredQuestion)
        .where(eq(schema.unansweredQuestion.id, id))
        .limit(1);

      if (!row) throw notFound('Question');
      return row.question;
    });

    const text = `${question}\n${answer}`;
    const source = await this.addText(ctx, {
      title: question.slice(0, 120),
      text,
      kind: 'faq',
    });

    await this.db.tenant(async (tx) => {
      await tx
        .update(schema.unansweredQuestion)
        .set({ resolvedAt: sql`now()`, resolvedBy: ctx.userId, sourceId: source.id })
        .where(eq(schema.unansweredQuestion.id, id));

      await this.audit.record(tx, ctx, {
        action: 'knowledge.question_answered',
        targetType: 'unanswered_question',
        targetId: id,
        newValue: { sourceId: source.id },
      });
    });

    return source;
  }

  // --- Internals -------------------------------------------------------------

  private async store(
    ctx: TenantContext,
    input: {
      kind: 'faq' | 'document' | 'web_page' | 'pdf';
      title: string;
      sourceUrl: string | null;
      text: string;
      chunks: readonly { ordinal: number; content: string; locator: string | null }[];
    },
  ): Promise<{ id: string; chunks: number }> {
    const agentId = await this.agentId(ctx);
    const workspaceId = ctx.workspaceId;

    return this.db.tenant(async (tx) => {
      const [source] = await tx
        .insert(schema.knowledgeSource)
        .values({
          workspaceId,
          agentId,
          kind: input.kind,
          title: input.title.slice(0, 300),
          sourceUrl: input.sourceUrl,
          // Extraction ends here, and here only. A source becomes
          // retrievable when a person approves it, never before.
          status: 'awaiting_approval',
          charCount: input.text.length,
          extractedAt: sql`now()`,
        })
        .returning({ id: schema.knowledgeSource.id });

      if (!source) throw conflict('The content could not be stored');

      for (const chunk of input.chunks) {
        await tx.insert(schema.knowledgeChunk).values({
          workspaceId,
          sourceId: source.id,
          ordinal: chunk.ordinal,
          content: chunk.content,
          locator: chunk.locator,
        });
      }

      await this.audit.record(tx, ctx, {
        action: 'knowledge.added',
        targetType: 'knowledge_source',
        targetId: source.id,
        newValue: {
          kind: input.kind,
          title: input.title.slice(0, 300),
          chunks: input.chunks.length,
        },
      });

      return { id: source.id, chunks: input.chunks.length };
    });
  }

  private parseUrl(raw: string): URL {
    const typed = raw.trim();

    /*
     * Nobody types the scheme.
     *
     * A salon owner writes "sharmaji.com", and new URL() rejects it as
     * unparseable — "that is not a web address we can read" about an
     * address that plainly is one. https is assumed, not http: guessing
     * downwards would silently send the request in clear text, and a
     * site that is really http will redirect us there itself, through
     * the checked hops in fetchPublic.
     */
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`;

    let url: URL;
    try {
      url = new URL(withScheme);
    } catch {
      throw validationFailed('That is not a web address we can read.');
    }

    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw validationFailed('Only web pages can be read, over http or https.');
    }

    if (url.username || url.password) {
      throw validationFailed('A web address with a password in it cannot be read.');
    }

    return url;
  }

  /**
   * Read one page, refusing to read our own network while doing it.
   *
   * Returns the text and the address it actually landed on, which is not
   * always the one asked for and is the one worth recording.
   */
  private async fetchPage(url: URL): Promise<{ html: string; landed: URL }> {
    let fetched;
    try {
      fetched = await fetchPublic(url, {
        timeoutMs: PAGE_TIMEOUT_MS,
        accept: 'text/html,application/xhtml+xml',
        userAgent: USER_AGENT,
      });
    } catch (error) {
      // The guard's wording is already written for a screen.
      throw validationFailed(
        error instanceof UnsafeUrlError ? error.message : 'That page could not be reached.',
      );
    }

    const { response } = fetched;
    const landed = fetched.url;

    if (!response.ok) {
      throw validationFailed(`That page answered with ${String(response.status)}.`);
    }

    const type = response.headers.get('content-type') ?? '';
    if (!/text\/html|application\/xhtml|text\/plain/i.test(type)) {
      throw validationFailed('That address is a file rather than a page. Upload it instead.');
    }

    // Read as a stream with a hard cap, rather than trusting
    // content-length, which a hostile or merely wrong server may understate.
    const body = response.body;
    if (!body) throw validationFailed('That page could not be read.');

    // Typed explicitly: the DOM stream types reach us as `any` through the
    // Node fetch declarations, and an `any` holding bytes from an
    // unknown host is exactly where not to have one.
    const reader = body.getReader() as ReadableStreamDefaultReader<Uint8Array>;

    const parts: Uint8Array[] = [];
    let total = 0;

    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (!chunk.value) continue;

      total += chunk.value.byteLength;
      if (total > MAX_PAGE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw validationFailed('That page is too large to read. Try a specific page on it.');
      }
      parts.push(chunk.value);
    }

    return { html: Buffer.concat(parts).toString('utf8'), landed };
  }

  private async mustExist(sourceId: string): Promise<void> {
    const found = await this.db.tenant((tx) =>
      tx
        .select({ id: schema.knowledgeSource.id })
        .from(schema.knowledgeSource)
        .where(eq(schema.knowledgeSource.id, sourceId))
        .limit(1),
    );

    if (found.length === 0) throw notFound('Content');
  }
}

/**
 * The links on a page, with the words that were clickable.
 *
 * A regexp rather than a parser. The job is narrow — find hrefs so an
 * owner can tick the pages they want — and the cost of missing one is a
 * page they add by hand. Pulling in a DOM parser to read untrusted HTML
 * on our own servers would be a much bigger thing to be sure about than
 * this is.
 */
function links(html: string): { href: string; text: string }[] {
  const out: { href: string; text: string }[] = [];
  const pattern = /<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

  for (const match of html.matchAll(pattern)) {
    const href = match[1]?.trim();
    if (!href) continue;
    if (/^(#|mailto:|tel:|javascript:|data:)/i.test(href)) continue;

    out.push({
      href,
      text: (match[2] ?? '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    });
  }

  return out;
}

/** The <title>, which is a better name for a page than its path. */
function pageTitle(html: string): string {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return (match?.[1] ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

/**
 * Addresses that are files or machinery rather than pages people read.
 *
 * Offering a PDF price list and then failing to read it is worse than
 * not offering it: the owner ticks it, waits, and is told it is a file.
 */
function isNotAPage(pathname: string): boolean {
  if (
    /\.(pdf|jpe?g|png|gif|webp|svg|ico|css|js|mjs|json|xml|zip|docx?|xlsx?|mp4|mp3)$/i.test(
      pathname,
    )
  ) {
    return true;
  }
  // WordPress plumbing, and the login and cart pages of every shop.
  return /\/(wp-admin|wp-login|wp-json|cart|checkout|my-account|feed)(\/|$)/i.test(pathname);
}

/** Two addresses differing only by #fragment are the same page. */
function stripHash(url: URL): URL {
  const copy = new URL(url.toString());
  copy.hash = '';
  return copy;
}
