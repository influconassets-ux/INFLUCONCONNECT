import { randomBytes } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';

import { schema, sql, type Database } from '@influcon/db';
import { TelegramClient, TelegramError } from '@influcon/providers';
import { conflict, normaliseOrigin, notFound, validationFailed } from '@influcon/shared';
import { and, eq } from 'drizzle-orm';

import { AppConfigService } from '../config/app-config.service';
import { DatabaseService } from '../database/database.service';
import { EncryptionService } from '../crypto/encryption.service';

/**
 * Channel setup and health (tasks 1.2.1, 1.2.4, 1.2.5).
 *
 * The rules this service exists to hold:
 *
 *  - An access token goes in encrypted and never comes back out to a client.
 *    PRD section 15: "Channel tokens are encrypted and never shown after
 *    setup." Every read path here returns a redacted view; the one method
 *    that decrypts is named so that its call sites are obvious in review.
 *  - A WhatsApp number belongs to exactly one workspace. The unique
 *    constraint is in the database; this layer turns the resulting error
 *    into a clear conflict rather than a 500, and deliberately does not say
 *    which workspace already holds it.
 *  - A widget channel cannot exist without an origin allowlist, and every
 *    origin is normalised and re-validated here even though the schema
 *    checks it too. Validation at the edge keeps the error message useful;
 *    the constraint keeps the rule true.
 */

/** Public, redacted view. Everything a setup screen is allowed to see. */
export interface ChannelView {
  readonly id: string;
  readonly kind: string;
  readonly displayName: string | null;
  readonly externalAccountId: string;
  readonly status: string;
  readonly widgetPublicKey: string | null;
  readonly allowedOrigins: readonly string[];
  readonly hasCredentials: boolean;
  readonly lastInboundAt: Date | null;
  readonly lastOutboundAt: Date | null;
  readonly lastHealthyAt: Date | null;
  readonly failureStreak: number;
  /** Operator-facing error text. Never a token, never a stack. */
  readonly lastError: string | null;
}

export interface ConnectWhatsAppInput {
  readonly phoneNumberId: string;
  readonly wabaId: string;
  readonly accessToken: string;
  readonly displayName?: string;
}

export interface ConnectTelegramInput {
  readonly botToken: string;
  readonly displayName?: string;
}

export interface CreateWidgetInput {
  readonly displayName: string;
  readonly allowedOrigins: readonly string[];
}

/**
 * Could Telegram actually reach this URL?
 *
 * Telegram requires https and will not resolve a loopback or private
 * address. This is not a security check — it is a politeness check, so a
 * laptop running the stack locally says why the connection cannot work
 * instead of relaying a confusing refusal.
 */
function isPubliclyReachable(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:') return false;

  const host = parsed.hostname.toLowerCase();

  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
  if (host === '127.0.0.1' || host === '::1' || host === '[::1]') return false;
  // RFC 1918 and link-local, written out rather than regexed so each line
  // says which range it is.
  if (/^10\./.test(host)) return false;
  if (/^192\.168\./.test(host)) return false;
  if (/^172\.(1[6-9]|2[0-9]|3[01])\./.test(host)) return false;
  if (/^169\.254\./.test(host)) return false;

  return true;
}

/** Telegram's own wording when there is one, our own when there is not. */
function describeTelegramFailure(error: unknown): string {
  if (error instanceof TelegramError) {
    return error.options.detail ?? error.message;
  }
  return error instanceof Error ? error.message : 'Telegram refused the webhook';
}

/** Consecutive send failures before the channel is shown as broken. */
const FAILURE_STREAK_LIMIT = 5;

const CREDENTIAL_PURPOSE = 'channel.credentials';

@Injectable()
export class ChannelService {
  private readonly logger = new Logger(ChannelService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly encryption: EncryptionService,
    private readonly config: AppConfigService,
  ) {}

  async list(): Promise<ChannelView[]> {
    const rows = await this.db.tenant(async (tx) =>
      tx.select().from(schema.channel).orderBy(schema.channel.createdAt),
    );
    return rows.map((row) => this.toView(row));
  }

  async get(channelId: string): Promise<ChannelView> {
    const row = await this.loadOrThrow(channelId);
    return this.toView(row);
  }

  /**
   * Connect a WhatsApp number (task 1.2.1).
   *
   * The row is created first and the token encrypted against its id, so the
   * ciphertext is bound to the row it lives in: copied elsewhere, it will not
   * decrypt.
   */
  async connectWhatsApp(input: ConnectWhatsAppInput): Promise<ChannelView> {
    if (!/^[0-9]{5,30}$/.test(input.phoneNumberId)) {
      throw validationFailed('phoneNumberId must be the numeric id from Meta', {
        field: 'phoneNumberId',
      });
    }
    if (!/^[0-9]{5,30}$/.test(input.wabaId)) {
      throw validationFailed('wabaId must be the numeric id from Meta', { field: 'wabaId' });
    }
    if (input.accessToken.trim().length < 20) {
      throw validationFailed('accessToken does not look like a Meta access token', {
        field: 'accessToken',
      });
    }

    return this.db.tenant(async (tx) => {
      const inserted = await this.insertChannel(tx, {
        kind: 'whatsapp',
        externalAccountId: input.phoneNumberId,
        wabaId: input.wabaId,
        displayName: input.displayName ?? null,
        status: 'connecting',
      });

      const envelope = this.encryption.encrypt(input.accessToken.trim(), {
        purpose: CREDENTIAL_PURPOSE,
        recordId: inserted.id,
      });

      const [updated] = await tx
        .update(schema.channel)
        .set({
          credentialsEnc: envelope,
          credentialsKeyId: envelope.split('.')[1] ?? null,
          status: 'connected',
          lastHealthyAt: new Date(),
          lastError: null,
        })
        .where(eq(schema.channel.id, inserted.id))
        .returning();

      return this.toView(updated ?? inserted);
    });
  }

  /**
   * Connect a Telegram bot.
   *
   * Three things happen in order, and the order is the point:
   *
   *  1. `getMe` is called before anything is written. It proves the token
   *     works and it is the only way to learn the bot's id, which the
   *     webhook URL needs. A bad token therefore leaves no row behind.
   *  2. The row is created and the token sealed against its id, as for
   *     WhatsApp.
   *  3. The webhook is registered last. If that call fails the channel is
   *     left `connecting` with the reason on it, because a bot with a
   *     stored token but no webhook receives nothing, and the owner needs to
   *     see that rather than a channel claiming to be connected.
   */
  async connectTelegram(input: ConnectTelegramInput): Promise<ChannelView> {
    const botToken = input.botToken.trim();

    // Telegram tokens are "<bot id>:<35 or so url-safe characters>".
    if (!/^[0-9]{5,20}:[A-Za-z0-9_-]{20,}$/.test(botToken)) {
      throw validationFailed('botToken does not look like a token from BotFather', {
        field: 'botToken',
      });
    }

    const webhookSecret = this.config.raw.TELEGRAM_WEBHOOK_SECRET;
    if (!webhookSecret) {
      // Without it the webhook endpoint rejects every update, so connecting
      // would produce a channel that silently receives nothing.
      throw validationFailed('TELEGRAM_WEBHOOK_SECRET is not configured on this server');
    }

    const client = this.makeTelegramClient(botToken);

    let me: { id: string; username: string | null };
    try {
      me = await client.getMe();
    } catch (error) {
      this.logger.warn({ err: error }, 'Telegram rejected a bot token at connect time');
      throw validationFailed('Telegram did not accept that bot token');
    }

    const inserted = await this.db.tenant(async (tx) => {
      /**
       * A row for this bot may already be here, and refusing is wrong.
       *
       * Turning a channel off keeps the row: it clears the credentials and
       * sets `disconnected`, which is right, because the conversations
       * hanging off it are the business's history and deleting the channel
       * would orphan them. But external_account_id stays, and it carries a
       * unique index. So the owner who turns a bot off cannot turn it back
       * on: Try again is gone with the credentials, and Add collides.
       *
       * Reconnecting the row this workspace already owns is what the owner
       * meant by pressing Add. A row held by a *different* workspace is a
       * genuine conflict and still refuses, through insertChannel, which
       * stays deliberately vague about who holds it.
       */
      const [existing] = await tx
        .select()
        .from(schema.channel)
        .where(
          and(eq(schema.channel.kind, 'telegram'), eq(schema.channel.externalAccountId, me.id)),
        )
        .limit(1);

      const row =
        existing ??
        (await this.insertChannel(tx, {
          kind: 'telegram',
          externalAccountId: me.id,
          displayName: input.displayName ?? (me.username ? `@${me.username}` : null),
          status: 'connecting',
        }));

      const envelope = this.encryption.encrypt(botToken, {
        purpose: CREDENTIAL_PURPOSE,
        recordId: row.id,
      });

      const [updated] = await tx
        .update(schema.channel)
        .set({
          credentialsEnc: envelope,
          credentialsKeyId: envelope.split('.')[1] ?? null,
          // Reconnecting a row that was turned off or left in error: the
          // status and the stale failure both belong to the old attempt.
          status: 'connecting',
          lastError: null,
          displayName: input.displayName ?? (me.username ? `@${me.username}` : row.displayName),
        })
        .where(eq(schema.channel.id, row.id))
        .returning();

      return updated ?? row;
    });

    const webhookUrl = new URL(
      `/webhooks/telegram/${me.id}`,
      this.config.raw.API_PUBLIC_URL,
    ).toString();

    // Checked before asking Telegram, because Telegram's refusal for this
    // is "Bad Request: bad webhook: An HTTPS URL must be provided", which
    // reads as the owner's mistake and is not: it means this server has no
    // public address yet. Saying so plainly here saves a support call and
    // a round trip.
    if (!isPubliclyReachable(webhookUrl)) {
      throw validationFailed(
        'This server has no public web address yet, so Telegram cannot deliver messages to it. ' +
          'Set API_PUBLIC_URL to an https address that Telegram can reach.',
      );
    }

    try {
      await client.setWebhook(webhookUrl, webhookSecret);
    } catch (error) {
      // Telegram's own description, not our generic wrapper. "Telegram
      // refused the request" tells whoever reads the channel register
      // nothing they can act on; "bad webhook: An HTTPS URL must be
      // provided" tells them exactly what is wrong.
      const reason = describeTelegramFailure(error);
      this.logger.error(
        { err: error, channelId: inserted.id, detail: reason },
        'Telegram setWebhook failed',
      );

      const row = await this.db.tenant(async (tx) => {
        const [updated] = await tx
          .update(schema.channel)
          .set({ status: 'error', lastError: reason.slice(0, 500) })
          .where(eq(schema.channel.id, inserted.id))
          .returning();
        return updated;
      });

      return this.toView(row ?? inserted);
    }

    const row = await this.db.tenant(async (tx) => {
      const [updated] = await tx
        .update(schema.channel)
        .set({ status: 'connected', lastHealthyAt: new Date(), lastError: null })
        .where(eq(schema.channel.id, inserted.id))
        .returning();
      return updated;
    });

    return this.toView(row ?? inserted);
  }

  /**
   * Try a broken Telegram channel again, without re-entering the token.
   *
   * A channel reaches `error` for reasons that are usually nothing to do
   * with the token: the server had no public address yet, Telegram was
   * down, the tunnel moved. Making the owner fetch a fresh token from
   * BotFather for any of those is wrong — the token is fine, and asking
   * for it again teaches people to treat a credential as disposable.
   *
   * So this re-runs only the last step, with the token already sealed in
   * the row. It cannot change which bot the channel is, which is the same
   * reason rotateCredentials is separate from connect.
   */
  async reconnectTelegram(channelId: string): Promise<ChannelView> {
    const existing = await this.loadOrThrow(channelId);

    if (existing.kind !== 'telegram') {
      throw validationFailed('Only a Telegram channel is reconnected this way');
    }

    const botToken = this.decryptCredentials(existing);
    if (!botToken) {
      throw validationFailed(
        'This channel has no usable token left. Connect the bot again with a fresh code from BotFather.',
      );
    }

    const webhookSecret = this.config.raw.TELEGRAM_WEBHOOK_SECRET;
    if (!webhookSecret) {
      throw validationFailed('TELEGRAM_WEBHOOK_SECRET is not configured on this server');
    }

    const webhookUrl = new URL(
      `/webhooks/telegram/${existing.externalAccountId}`,
      this.config.raw.API_PUBLIC_URL,
    ).toString();

    if (!isPubliclyReachable(webhookUrl)) {
      throw validationFailed(
        'This server has no public web address yet, so Telegram cannot deliver messages to it. ' +
          'Set API_PUBLIC_URL to an https address that Telegram can reach.',
      );
    }

    try {
      await this.makeTelegramClient(botToken).setWebhook(webhookUrl, webhookSecret);
    } catch (error) {
      const reason = describeTelegramFailure(error);
      this.logger.error({ err: error, channelId, detail: reason }, 'Telegram reconnect failed');

      const row = await this.db.tenant(async (tx) => {
        const [updated] = await tx
          .update(schema.channel)
          .set({ status: 'error', lastError: reason.slice(0, 500) })
          .where(eq(schema.channel.id, channelId))
          .returning();
        return updated;
      });

      return this.toView(row ?? existing);
    }

    const row = await this.db.tenant(async (tx) => {
      const [updated] = await tx
        .update(schema.channel)
        .set({
          status: 'connected',
          lastHealthyAt: new Date(),
          lastError: null,
          failureStreak: 0,
        })
        .where(eq(schema.channel.id, channelId))
        .returning();
      return updated;
    });

    this.logger.log({ channelId, webhookUrl }, 'Telegram webhook re-registered');
    return this.toView(row ?? existing);
  }

  /** Overridden in tests so connecting a bot does not call Telegram. */
  protected makeTelegramClient(botToken: string): Pick<TelegramClient, 'getMe' | 'setWebhook'> {
    return new TelegramClient({ botToken });
  }

  /**
   * Create a website chat channel (task 1.2.4).
   *
   * The returned public key is what goes in the one line of code on the
   * customer's site. It is an identifier, not a secret: the origin allowlist
   * is the control.
   */
  async createWidget(input: CreateWidgetInput): Promise<ChannelView> {
    const origins = this.normaliseOrigins(input.allowedOrigins);

    return this.db.tenant(async (tx) => {
      const row = await this.insertChannel(tx, {
        kind: 'web_widget',
        // A widget has no provider account, so its own public key doubles as
        // the external account id — still unique platform-wide.
        externalAccountId: `wgt_${randomBytes(12).toString('base64url')}`,
        displayName: input.displayName,
        allowedOrigins: origins,
        widgetPublicKey: `pk_${randomBytes(18).toString('base64url')}`,
        status: 'connected',
      });

      return this.toView(row);
    });
  }

  /** Replace a widget's origin allowlist. The commonest setup-screen edit. */
  async setAllowedOrigins(channelId: string, origins: readonly string[]): Promise<ChannelView> {
    const normalised = this.normaliseOrigins(origins);
    const existing = await this.loadOrThrow(channelId);

    if (existing.kind !== 'web_widget') {
      throw validationFailed('Only a website chat channel has an origin allowlist');
    }

    const row = await this.db.tenant(async (tx) => {
      const [updated] = await tx
        .update(schema.channel)
        .set({ allowedOrigins: [...normalised] })
        .where(eq(schema.channel.id, channelId))
        .returning();
      return updated;
    });

    if (!row) throw notFound('Channel');
    return this.toView(row);
  }

  /**
   * Replace a WhatsApp access token.
   *
   * Separate from connect, so rotating a token cannot accidentally re-point a
   * channel at a different phone number — which would silently move another
   * business's conversations into this inbox.
   */
  async rotateCredentials(channelId: string, accessToken: string): Promise<ChannelView> {
    if (accessToken.trim().length < 20) {
      throw validationFailed('accessToken does not look like a Meta access token');
    }

    const existing = await this.loadOrThrow(channelId);
    const envelope = this.encryption.encrypt(accessToken.trim(), {
      purpose: CREDENTIAL_PURPOSE,
      recordId: existing.id,
    });

    const row = await this.db.tenant(async (tx) => {
      const [updated] = await tx
        .update(schema.channel)
        .set({
          credentialsEnc: envelope,
          credentialsKeyId: envelope.split('.')[1] ?? null,
          status: 'connected',
          failureStreak: 0,
          lastError: null,
          lastHealthyAt: new Date(),
        })
        .where(eq(schema.channel.id, channelId))
        .returning();
      return updated;
    });

    if (!row) throw notFound('Channel');
    return this.toView(row);
  }

  /**
   * Disconnect a channel.
   *
   * The row is kept, because its conversations reference it and a transcript
   * must not lose its channel. The credentials are destroyed, which is the
   * part that matters: a disconnected channel can no longer send.
   */
  async disconnect(channelId: string): Promise<ChannelView> {
    await this.loadOrThrow(channelId);

    const row = await this.db.tenant(async (tx) => {
      const [updated] = await tx
        .update(schema.channel)
        .set({
          credentialsEnc: null,
          credentialsKeyId: null,
          status: 'disconnected',
          lastError: null,
        })
        .where(eq(schema.channel.id, channelId))
        .returning();
      return updated;
    });

    if (!row) throw notFound('Channel');
    return this.toView(row);
  }

  // --- Internal, privileged paths -------------------------------------------

  /**
   * Decrypt a channel's access token.
   *
   * The only method that returns plaintext credentials. Call sites belong in
   * the send path and nowhere else; the result is never logged, never put in
   * an error and never returned over HTTP.
   */
  decryptCredentials(row: { id: string; credentialsEnc: string | null }): string | null {
    if (!row.credentialsEnc) return null;

    try {
      return this.encryption.decrypt(row.credentialsEnc, {
        purpose: CREDENTIAL_PURPOSE,
        recordId: row.id,
      });
    } catch (error) {
      // A decryption failure means tampering, a lost key or a row copied
      // between workspaces. All three are incidents, none is recoverable
      // here, and none should surface the reason to a caller.
      this.logger.error({ err: error, channelId: row.id }, 'Channel credentials did not decrypt');
      return null;
    }
  }

  /** Record a successful send or receive. Feeds the health view. */
  async recordSuccess(
    tx: Database,
    channelId: string,
    direction: 'inbound' | 'outbound',
  ): Promise<void> {
    const now = new Date();
    await tx
      .update(schema.channel)
      .set({
        ...(direction === 'inbound' ? { lastInboundAt: now } : { lastOutboundAt: now }),
        lastHealthyAt: now,
        failureStreak: 0,
        lastError: null,
        status: 'connected',
      })
      .where(eq(schema.channel.id, channelId));
  }

  /**
   * Record a send failure.
   *
   * The channel is only marked broken after a run of failures, so one
   * transient provider error does not light up the owner's setup screen.
   */
  async recordFailure(tx: Database, channelId: string, reason: string): Promise<void> {
    const streak = sql`${schema.channel.failureStreak} + 1`;

    await tx
      .update(schema.channel)
      .set({
        failureStreak: streak,
        // Truncated: provider error text is unbounded and this column is
        // rendered in the dashboard.
        lastError: reason.slice(0, 500),
        status: sql`CASE WHEN ${schema.channel.failureStreak} + 1 >= ${FAILURE_STREAK_LIMIT}
                         THEN 'error'::channel_status ELSE ${schema.channel.status} END`,
      })
      .where(eq(schema.channel.id, channelId));
  }

  // --- Helpers ---------------------------------------------------------------

  private async loadOrThrow(channelId: string) {
    const row = await this.db.tenant(async (tx) => {
      const [found] = await tx
        .select()
        .from(schema.channel)
        .where(eq(schema.channel.id, channelId))
        .limit(1);
      return found;
    });

    // A channel in another workspace is invisible to RLS, so this is also
    // the cross-tenant answer: not found, never "forbidden", which would
    // confirm the id exists somewhere.
    if (!row) throw notFound('Channel');
    return row;
  }

  private async insertChannel(
    tx: Database,
    values: {
      kind: 'whatsapp' | 'web_widget' | 'telegram';
      externalAccountId: string;
      displayName: string | null;
      status: 'connecting' | 'connected';
      wabaId?: string;
      widgetPublicKey?: string;
      allowedOrigins?: readonly string[];
    },
  ) {
    const workspaceId = await currentWorkspaceId(tx);

    try {
      const [row] = await tx
        .insert(schema.channel)
        .values({
          workspaceId,
          kind: values.kind,
          externalAccountId: values.externalAccountId,
          displayName: values.displayName,
          status: values.status,
          wabaId: values.wabaId ?? null,
          widgetPublicKey: values.widgetPublicKey ?? null,
          allowedOrigins: values.allowedOrigins ? [...values.allowedOrigins] : [],
        })
        .returning();

      if (!row) throw new Error('Channel insert returned no row');
      return row;
    } catch (error) {
      if (isUniqueViolation(error)) {
        // Deliberately vague about who holds it: confirming that a number is
        // already connected elsewhere on the platform is information we owe
        // nobody.
        throw conflict('That account is already connected', {
          kind: values.kind,
        });
      }
      throw error;
    }
  }

  private normaliseOrigins(origins: readonly string[]): string[] {
    if (origins.length === 0) {
      throw validationFailed('A website chat channel needs at least one allowed origin');
    }
    if (origins.length > 20) {
      throw validationFailed('At most 20 origins may be allowed');
    }

    const normalised: string[] = [];
    for (const origin of origins) {
      const value = normaliseOrigin(origin);
      if (!value) {
        throw validationFailed(
          `"${origin.slice(0, 100)}" is not a bare origin, e.g. https://example.com`,
          { field: 'allowedOrigins' },
        );
      }
      if (!normalised.includes(value)) normalised.push(value);
    }

    // Belt and braces: the allowlist must reject itself if it would admit a
    // wildcard that somehow survived normalisation.
    if (normalised.some((origin) => origin.includes('*'))) {
      throw validationFailed('Wildcard origins are not allowed');
    }

    return normalised;
  }

  private toView(row: typeof schema.channel.$inferSelect): ChannelView {
    return {
      id: row.id,
      kind: row.kind,
      displayName: row.displayName,
      externalAccountId: row.externalAccountId,
      status: row.status,
      widgetPublicKey: row.widgetPublicKey,
      allowedOrigins: row.allowedOrigins,
      // The token itself never appears in a response — only whether one is set.
      hasCredentials: row.credentialsEnc !== null,
      lastInboundAt: row.lastInboundAt,
      lastOutboundAt: row.lastOutboundAt,
      lastHealthyAt: row.lastHealthyAt,
      failureStreak: row.failureStreak,
      lastError: row.lastError,
    };
  }
}

/**
 * The workspace the current transaction is scoped to.
 *
 * Read back from the session setting rather than taken from a parameter, so
 * an insert cannot be pointed at a workspace the caller is not inside — and
 * so it always matches what RLS will check.
 */
async function currentWorkspaceId(tx: Database): Promise<string> {
  const result = await tx.execute<{ workspace_id: string }>(
    sql`SELECT app_current_workspace_id() AS workspace_id`,
  );
  const workspaceId = result.rows[0]?.workspace_id;

  if (!workspaceId) {
    throw new Error('No workspace scope on the current transaction');
  }
  return workspaceId;
}

/**
 * Whether Postgres refused a write because a unique index already held it.
 *
 * The `23505` lives on the error pg raises, and drizzle does not hand that
 * one up: it wraps it in a DrizzleQueryError and puts the original on
 * `cause`. Checking only the object we are given therefore never matched,
 * and the single case this function exists to catch — connecting a bot
 * that is already connected — fell through to the generic handler as a
 * 500. The owner saw a server error for something they had done, and the
 * message that would have told them so was already written.
 *
 * So the chain is walked. Bounded, because `cause` is attacker-adjacent
 * data in the general case and a cycle here would hang the request.
 */
export function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;

  for (let depth = 0; depth < 5; depth += 1) {
    if (typeof current !== 'object' || current === null) return false;
    if ((current as { code?: unknown }).code === '23505') return true;
    current = (current as { cause?: unknown }).cause;
  }

  return false;
}
