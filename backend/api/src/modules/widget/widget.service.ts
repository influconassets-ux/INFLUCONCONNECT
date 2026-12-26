import { randomBytes } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';

import { schema, sql } from '@influcon/db';
import { checkOrigin, forbidden, notFound, type TenantContext } from '@influcon/shared';
import { and, eq, gt, isNull } from 'drizzle-orm';

import { AppConfigService } from '../config/app-config.service';
import { ChannelService } from '../channels/channel.service';
import { DatabaseService } from '../database/database.service';
import { HashService } from '../crypto/hash.service';
import { QueueService } from '../queue/queue.service';
import { currentRequestId } from '../../common/request-context';

/**
 * Website chat sessions (CH-02, task 1.2.4).
 *
 * This is the only part of release 1 that a stranger can reach without
 * credentials, so the threat model is explicit. A visitor is anonymous; the
 * site key in the page source is public; the browser is not trusted. What
 * stands between that and a workspace's inbox:
 *
 *  - The Origin header must exactly match the channel's allowlist, on every
 *    request and not merely at session creation. A token lifted from one
 *    site cannot be replayed from another.
 *  - The session token is a 256-bit random value, returned once and stored
 *    only as a keyed hash. A database copy does not yield usable tokens.
 *  - Sessions expire, and the rate limiter caps both new sessions per
 *    address and messages per session.
 *  - The workspace is resolved from the site key through the routing
 *    function, never from anything the browser sends.
 *
 * What a valid session can do is deliberately small: start a conversation
 * and post messages into it. It cannot read other conversations, name a
 * contact, or reach any workspace record beyond its own thread.
 */

export interface WidgetSessionIssued {
  /** Returned to the browser once. Never stored in plaintext. */
  readonly token: string;
  readonly expiresAt: Date;
  readonly workspaceId: string;
  readonly channelId: string;
}

export interface ResolvedWidgetSession {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly contactId: string | null;
  readonly conversationId: string | null;
  readonly messageCount: number;
}

interface WidgetRoute {
  readonly channelId: string;
  readonly workspaceId: string;
  readonly status: string;
  readonly allowedOrigins: readonly string[];
}

@Injectable()
export class WidgetService {
  private readonly logger = new Logger(WidgetService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly hashes: HashService,
    private readonly config: AppConfigService,
    private readonly channels: ChannelService,
    private readonly queue: QueueService,
  ) {}

  /**
   * Resolve a public site key to its channel.
   *
   * Crosses the RLS boundary through the routing function, which returns
   * routing metadata and nothing else — no credentials, no customer data.
   */
  async route(publicKey: string): Promise<WidgetRoute | null> {
    if (!/^pk_[A-Za-z0-9_-]{10,64}$/.test(publicKey)) {
      // Shape-check first: this value came from a URL, and a malformed key
      // is not worth a database round trip.
      return null;
    }

    return this.db.system('resolve widget site key', async (tx) => {
      const result = await tx.execute<{
        channel_id: string;
        workspace_id: string;
        status: string;
        allowed_origins: string[];
      }>(sql`SELECT * FROM app_route_widget(${publicKey})`);

      const row = result.rows[0];
      if (!row) return null;

      return {
        channelId: row.channel_id,
        workspaceId: row.workspace_id,
        status: row.status,
        allowedOrigins: row.allowed_origins,
      };
    });
  }

  /**
   * Open a session for a visitor.
   *
   * The origin is checked against the channel's allowlist before anything is
   * written, and stored on the session so every later request can be checked
   * against the same value.
   */
  async openSession(input: {
    publicKey: string;
    origin: string | undefined;
    ip: string;
    userAgent: string | undefined;
  }): Promise<WidgetSessionIssued> {
    const route = await this.route(input.publicKey);

    // One answer for "no such key", "disconnected channel" and "origin not
    // allowed": a prober learns nothing about which site keys are real.
    if (!route || route.status !== 'connected') {
      throw notFound('Chat widget');
    }

    const origin = checkOrigin(input.origin, route.allowedOrigins);
    if (!origin.allowed) {
      this.logger.warn(
        { channelId: route.channelId, reason: origin.reason },
        'Widget session refused: origin not allowed',
      );
      throw notFound('Chat widget');
    }

    const token = randomBytes(32).toString('base64url');
    const ttlMinutes = this.config.raw.WIDGET_SESSION_TTL_MINUTES;
    const expiresAt = new Date(Date.now() + ttlMinutes * 60_000);

    const ctx = this.contextFor(route.workspaceId);

    await this.db.tenant(
      async (tx) =>
        tx.insert(schema.widgetSession).values({
          workspaceId: route.workspaceId,
          channelId: route.channelId,
          tokenHash: this.hashes.blindIndex('widget_session', token),
          origin: origin.normalised ?? '',
          // Kept as keyed digests: enough to correlate abuse, not enough to
          // reconstruct who visited which business's site.
          ipHash: this.hashes.fingerprint(input.ip),
          userAgentHash: input.userAgent ? this.hashes.fingerprint(input.userAgent) : null,
          expiresAt,
        }),
      ctx,
    );

    return { token, expiresAt, workspaceId: route.workspaceId, channelId: route.channelId };
  }

  /**
   * Resolve a bearer token to a live session.
   *
   * Returns null for every failure — unknown, expired, revoked, or presented
   * from the wrong origin — so a caller cannot tell them apart.
   */
  async resolveSession(
    token: string,
    presentedOrigin: string | undefined,
  ): Promise<ResolvedWidgetSession | null> {
    if (typeof token !== 'string' || token.length < 32 || token.length > 128) {
      return null;
    }

    const tokenHash = this.hashes.blindIndex('widget_session', token);

    // The lookup is by token hash, which is unique platform-wide, so it has
    // to happen outside a workspace scope — and then everything after it
    // runs inside the scope the session itself names.
    const row = await this.db.system('resolve widget session', async (tx) => {
      // Through the routing function: widget_session is behind row-level
      // security, and this lookup necessarily happens before we know which
      // workspace the token belongs to. The function filters expired and
      // revoked sessions, so no caller can forget to.
      const result = await tx.execute<{
        id: string;
        workspace_id: string;
        channel_id: string;
        contact_id: string | null;
        conversation_id: string | null;
        origin: string;
        message_count: number;
      }>(sql`SELECT * FROM app_route_widget_session(${tokenHash})`);
      return result.rows[0] ?? null;
    });

    if (!row) return null;

    // Re-check the origin on every request, against the one recorded when
    // the session was opened. A token exfiltrated to another page is useless.
    const origin = checkOrigin(presentedOrigin, [row.origin]);
    if (!origin.allowed) {
      this.logger.warn({ sessionId: row.id }, 'Widget token presented from a different origin');
      return null;
    }

    return {
      sessionId: row.id,
      workspaceId: row.workspace_id,
      channelId: row.channel_id,
      contactId: row.contact_id,
      conversationId: row.conversation_id,
      messageCount: Number(row.message_count),
    };
  }

  /**
   * Record a visitor's message.
   *
   * Creates the contact and conversation on first use. The contact carries
   * no phone or email: a website visitor has given us neither, and inventing
   * a placeholder would collide with real contacts in the same workspace.
   */
  async postMessage(
    session: ResolvedWidgetSession,
    body: string,
  ): Promise<{ messageId: string; conversationId: string }> {
    const ctx = this.contextFor(session.workspaceId);

    const result = await this.db.tenant(async (tx) => {
      let contactId = session.contactId;
      let conversationId = session.conversationId;

      if (!contactId) {
        const [contact] = await tx
          .insert(schema.contact)
          .values({
            workspaceId: session.workspaceId,
            name: null,
            // Anonymous, but still identifiable within the workspace, so
            // staff can act on the thread and the row is never a nameless
            // orphan. Random, not derived from the visitor.
            webRef: `web_${randomBytes(16).toString('base64url')}`,
            consentSource: 'website_chat',
            consentGivenAt: new Date(),
          })
          .returning({ id: schema.contact.id });

        if (!contact) throw new Error('Could not create a widget contact');
        contactId = contact.id;
      }

      if (!conversationId) {
        const [conversation] = await tx
          .insert(schema.conversation)
          .values({
            workspaceId: session.workspaceId,
            contactId,
            channelId: session.channelId,
          })
          .onConflictDoNothing({
            target: [schema.conversation.contactId, schema.conversation.channelId],
          })
          .returning({ id: schema.conversation.id });

        if (!conversation) throw new Error('Could not create a widget conversation');
        conversationId = conversation.id;
      }

      const now = new Date();

      const [message] = await tx
        .insert(schema.message)
        .values({
          workspaceId: session.workspaceId,
          conversationId,
          direction: 'inbound',
          kind: 'customer',
          body,
        })
        .returning({ id: schema.message.id });

      if (!message) throw new Error('Could not store the widget message');

      await tx
        .update(schema.conversation)
        .set({ lastCustomerMessageAt: now, lastMessageAt: now })
        .where(eq(schema.conversation.id, conversationId));

      await tx
        .update(schema.widgetSession)
        .set({
          contactId,
          conversationId,
          lastSeenAt: now,
          messageCount: sql`${schema.widgetSession.messageCount} + 1`,
        })
        .where(eq(schema.widgetSession.id, session.sessionId));

      await this.channels.recordSuccess(tx, session.channelId, 'inbound');

      return { messageId: message.id, conversationId };
    }, ctx);

    await this.queue.enqueueInbound({
      workspaceId: session.workspaceId,
      conversationId: result.conversationId,
      messageId: result.messageId,
      requestId: ctx.requestId,
    });

    return result;
  }

  /**
   * The visitor's own transcript.
   *
   * Scoped to the one conversation the session owns, with a hard limit, and
   * returning only the fields a visitor should see — never the confidence
   * score, the model, the sources or a staff member's name.
   */
  async transcript(session: ResolvedWidgetSession, limit = 50) {
    if (!session.conversationId) return [];

    const conversationId = session.conversationId;
    const ctx = this.contextFor(session.workspaceId);

    return this.db.tenant(
      async (tx) =>
        tx
          .select({
            id: schema.message.id,
            direction: schema.message.direction,
            body: schema.message.body,
            createdAt: schema.message.createdAt,
          })
          .from(schema.message)
          .where(
            and(
              eq(schema.message.conversationId, conversationId),
              // A draft awaiting staff approval has not been sent, so the
              // visitor must not see it.
              sql`(${schema.message.direction} = 'inbound' OR ${schema.message.sentAt} IS NOT NULL)`,
            ),
          )
          .orderBy(schema.message.createdAt)
          .limit(Math.min(limit, 100)),
      ctx,
    );
  }

  /** Expire old sessions. Called by the scheduled sweep. */
  async purgeExpired(): Promise<number> {
    const removed = await this.db.system('purge expired widget sessions', async (tx) => {
      const result = await tx
        .update(schema.widgetSession)
        .set({ revokedAt: new Date() })
        .where(
          and(
            isNull(schema.widgetSession.revokedAt),
            gt(sql`now()`, schema.widgetSession.expiresAt),
          ),
        )
        .returning({ id: schema.widgetSession.id });
      return result.length;
    });

    return removed;
  }

  /**
   * The context a widget request runs under.
   *
   * There is no signed-in user, so `userId` is null and no permission is
   * granted by it. The role is present only because the tenant context
   * requires one; every widget path is written explicitly and none of them
   * consults the permission matrix.
   */
  private contextFor(workspaceId: string): TenantContext {
    return {
      workspaceId,
      userId: null,
      role: 'staff',
      hasSupportGrant: false,
      requestId: currentRequestId(),
    };
  }

  /** Guard against an absent or broken channel, used by the controller. */
  assertSendable(route: WidgetRoute | null): asserts route is WidgetRoute {
    if (!route || route.status !== 'connected') {
      throw forbidden('This chat widget is not available');
    }
  }
}
