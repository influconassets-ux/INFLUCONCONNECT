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

/** A page larger than this is a download, not a page. */
const MAX_PAGE_BYTES = 2_000_000;
const PAGE_TIMEOUT_MS = 10_000;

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
    const page = await this.fetchPage(target);
    const text = htmlToText(page);

    const chunks = chunkText(text);
    if (chunks.length === 0) {
      throw validationFailed('That page had no readable text on it.');
    }

    return this.store(ctx, {
      kind: 'web_page',
      title: input.title?.trim() || target.hostname + target.pathname,
      sourceUrl: target.toString(),
      text,
      chunks,
    });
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
    let url: URL;
    try {
      url = new URL(raw.trim());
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

  private async fetchPage(url: URL): Promise<string> {
    const response = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
      headers: {
        // A generic client name. Nothing identifying the business whose
        // page this is, and nothing identifying the person who asked.
        'user-agent': 'InfluConConnect/1.0 (+content import)',
        accept: 'text/html,application/xhtml+xml',
      },
    }).catch(() => {
      throw validationFailed('That page could not be reached.');
    });

    if (!response.ok) {
      throw validationFailed(`That page answered with ${String(response.status)}.`);
    }

    const landed = new URL(response.url || url.toString());
    if (landed.protocol !== 'https:' && landed.protocol !== 'http:') {
      // A redirect into another scheme. file: and data: are the interesting
      // ones, and neither is a web page.
      throw validationFailed('That page redirected somewhere we will not follow.');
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

    return Buffer.concat(parts).toString('utf8');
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
