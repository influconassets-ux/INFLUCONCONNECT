import { Injectable, Logger } from '@nestjs/common';

import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { appUser, supportGrant, userSession } from '@influcon/db';
import { isRole, type Role } from '@influcon/shared';

import { AppConfigService } from '../config/app-config.service';
import { DatabaseService } from '../database/database.service';
import { HashService } from '../crypto/hash.service';

/**
 * Server-side sessions.
 *
 * Opaque random tokens rather than JWTs, deliberately. The product needs
 * instant revocation — "staff takeover stops the AI every time", an owner
 * removing a staff member, a support grant expiring — and a stateless token
 * that stays valid until it expires cannot deliver that. A database lookup
 * per request is a cheap price for being able to end a session now.
 *
 * What is stored: HMAC(token, pepper). The raw token lives only in the
 * cookie. A leaked database backup therefore yields no usable sessions.
 */

export interface ResolvedSession {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly role: Role;
  readonly mfaSatisfied: boolean;
  readonly hasSupportGrant: boolean;
}

@Injectable()
export class SessionService {
  private readonly logger = new Logger(SessionService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly hash: HashService,
    private readonly config: AppConfigService,
  ) {}

  /**
   * Issue a session.
   *
   * It starts with `mfaSatisfied: false` whenever the account has TOTP
   * enabled. A half-authenticated session is accepted only by the 2FA
   * endpoints — see `AuthGuard`.
   */
  async issue(params: {
    workspaceId: string;
    userId: string;
    mfaSatisfied: boolean;
    ip: string | null;
    userAgent: string | null;
  }): Promise<{ token: string; expiresAt: Date }> {
    const { token, tokenHash } = this.hash.issueSessionToken();
    const cookie = this.config.sessionCookie();

    const now = Date.now();
    const expiresAt = new Date(now + cookie.ttlMinutes * 60_000);
    const absoluteExpiresAt = new Date(now + cookie.absoluteTtlHours * 3_600_000);

    await this.db.system('session.issue', async (tx) => {
      await tx.insert(userSession).values({
        workspaceId: params.workspaceId,
        userId: params.userId,
        tokenHash,
        mfaSatisfied: params.mfaSatisfied,
        ipHash: params.ip ? this.hash.fingerprint(params.ip) : null,
        userAgentHash: params.userAgent ? this.hash.fingerprint(params.userAgent) : null,
        expiresAt,
        absoluteExpiresAt,
      });
    });

    return { token, expiresAt };
  }

  /**
   * Resolve a presented token to an actor.
   *
   * Returns `null` for every failure — unknown, expired, revoked, or
   * belonging to a deactivated user. The caller cannot distinguish between
   * them, and neither can an attacker.
   *
   * The lookup runs unscoped because resolving a session is precisely how we
   * learn which workspace to scope to. It touches only the session and user
   * rows, matched by a 256-bit hash that cannot be guessed or enumerated.
   */
  async resolve(token: string): Promise<ResolvedSession | null> {
    if (!token || token.length < 32 || token.length > 128) {
      return null;
    }

    const tokenHash = this.hash.sessionTokenHash(token);
    const now = new Date();

    const rows = await this.db.system('session.resolve', (tx) =>
      tx
        .select({
          sessionId: userSession.id,
          workspaceId: userSession.workspaceId,
          userId: userSession.userId,
          mfaSatisfied: userSession.mfaSatisfied,
          absoluteExpiresAt: userSession.absoluteExpiresAt,
          role: appUser.role,
          deactivatedAt: appUser.deactivatedAt,
        })
        .from(userSession)
        .innerJoin(appUser, eq(appUser.id, userSession.userId))
        .where(
          and(
            eq(userSession.tokenHash, tokenHash),
            isNull(userSession.revokedAt),
            gt(userSession.expiresAt, now),
            gt(userSession.absoluteExpiresAt, now),
          ),
        )
        .limit(1),
    );

    const row = rows[0];
    if (!row || row.deactivatedAt !== null || !isRole(row.role)) {
      return null;
    }

    // Sliding expiry, capped by the absolute window. Written on every
    // request, which is acceptable at this scale and keeps active users
    // signed in without extending a stolen token indefinitely.
    await this.touch(row.sessionId, row.absoluteExpiresAt);

    const hasSupportGrant =
      row.role === 'influcon_admin'
        ? await this.hasLiveSupportGrant(row.workspaceId, row.userId)
        : false;

    return {
      sessionId: row.sessionId,
      workspaceId: row.workspaceId,
      userId: row.userId,
      role: row.role,
      mfaSatisfied: row.mfaSatisfied,
      hasSupportGrant,
    };
  }

  /** Mark the second factor as satisfied, after a verified TOTP or recovery code. */
  async upgradeToMfaSatisfied(sessionId: string): Promise<void> {
    await this.db.system('session.mfa-upgrade', (tx) =>
      tx.update(userSession).set({ mfaSatisfied: true }).where(eq(userSession.id, sessionId)),
    );
  }

  async revoke(sessionId: string, reason: string): Promise<void> {
    await this.db.system('session.revoke', (tx) =>
      tx
        .update(userSession)
        .set({ revokedAt: new Date(), revokedReason: reason })
        .where(and(eq(userSession.id, sessionId), isNull(userSession.revokedAt))),
    );
  }

  /**
   * Revoke every session a user holds.
   *
   * Called on password change, on 2FA reset, on deactivation and whenever an
   * owner removes a staff member. Without this, "remove access" means
   * "remove access in up to twelve hours".
   */
  async revokeAllForUser(userId: string, reason: string): Promise<number> {
    const result = await this.db.system('session.revoke-all', (tx) =>
      tx
        .update(userSession)
        .set({ revokedAt: new Date(), revokedReason: reason })
        .where(and(eq(userSession.userId, userId), isNull(userSession.revokedAt))),
    );
    const count = result.rowCount ?? 0;
    this.logger.log({ userId, reason, count }, 'Revoked all sessions for user');
    return count;
  }

  /** Housekeeping: drop rows well past their absolute expiry. */
  async purgeExpired(): Promise<number> {
    const result = await this.db.system('session.purge', (tx) =>
      tx.execute(
        sql`DELETE FROM user_session
            WHERE absolute_expires_at < now() - interval '7 days'`,
      ),
    );
    return result.rowCount ?? 0;
  }

  private async touch(sessionId: string, absoluteExpiresAt: Date): Promise<void> {
    const cookie = this.config.sessionCookie();
    const slidTo = new Date(Date.now() + cookie.ttlMinutes * 60_000);
    // Never slide past the absolute ceiling.
    const next = slidTo > absoluteExpiresAt ? absoluteExpiresAt : slidTo;

    await this.db.system('session.touch', (tx) =>
      tx.update(userSession).set({ expiresAt: next }).where(eq(userSession.id, sessionId)),
    );
  }

  /**
   * Is there a live, owner-granted support grant for this operator?
   *
   * Checked on every request rather than cached in the session, so revoking
   * a grant takes effect immediately rather than at the next sign-in.
   */
  private async hasLiveSupportGrant(workspaceId: string, userId: string): Promise<boolean> {
    const rows = await this.db.system('support-grant.check', (tx) =>
      tx
        .select({ id: supportGrant.id })
        .from(supportGrant)
        .where(
          and(
            eq(supportGrant.workspaceId, workspaceId),
            eq(supportGrant.grantedTo, userId),
            isNull(supportGrant.revokedAt),
            gt(supportGrant.expiresAt, new Date()),
          ),
        )
        .limit(1),
    );
    return rows.length > 0;
  }
}
