import { Injectable, Logger } from '@nestjs/common';

import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { supportGrant, userSession } from '@influcon/db';
import { isRole, type Role } from '@influcon/shared';

import { currentRequestId } from '../../common/request-context';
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
 *
 * Why the lookups go through SECURITY DEFINER functions rather than
 * ordinary queries: `user_session` is behind row-level security scoped by
 * workspace, and resolving a session is how the application learns which
 * workspace it is in — so the lookup necessarily runs before any scope
 * exists. An unscoped query matches nothing, which during 1.3 turned out to
 * mean that nobody could sign in and, worse, that revoking a session
 * silently did nothing. The functions in migration 0009 are the narrow,
 * audited way across that line: pinned search_path, revoked from PUBLIC,
 * keyed by an unguessable identifier, and returning no customer data.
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

    // Scoped, not unscoped: the workspace is known at issue time, and the
    // RLS WITH CHECK clause would reject the insert otherwise.
    await this.db.tenant(
      async (tx) => {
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
      },
      {
        workspaceId: params.workspaceId,
        userId: params.userId,
        role: 'owner',
        hasSupportGrant: false,
        requestId: currentRequestId(),
      },
    );

    return { token, expiresAt };
  }

  /**
   * Resolve a presented token to an actor.
   *
   * Returns `null` for every failure — unknown, expired, revoked, or
   * belonging to a deactivated user. The caller cannot distinguish between
   * them, and neither can an attacker.
   *
   * The lookup goes through app_resolve_session, a SECURITY DEFINER
   * function, because resolving a session is precisely how we learn which
   * workspace to scope to — an ordinary query runs before any scope exists
   * and matches nothing. It is given the HMAC of the token, never the
   * token, and returns only the session and role.
   */
  async resolve(token: string): Promise<ResolvedSession | null> {
    if (!token || token.length < 32 || token.length > 128) {
      return null;
    }

    const tokenHash = this.hash.sessionTokenHash(token);

    const rows = await this.db
      .system('session.resolve', (tx) =>
        tx.execute<{
          session_id: string;
          workspace_id: string;
          user_id: string;
          mfa_satisfied: boolean;
          absolute_expires_at: Date;
          role: string;
        }>(sql`SELECT * FROM app_resolve_session(${tokenHash})`),
      )
      .then((result) => result.rows);

    const row = rows[0];
    // The function already excluded revoked, expired and deactivated; an
    // unrecognised role is the remaining way a row could be unusable.
    if (!row || !isRole(row.role)) {
      return null;
    }

    // Sliding expiry, capped by the absolute window. Written on every
    // request, which is acceptable at this scale and keeps active users
    // signed in without extending a stolen token indefinitely.
    await this.touch(row.session_id);

    const hasSupportGrant =
      row.role === 'influcon_admin'
        ? await this.hasLiveSupportGrant(row.workspace_id, row.user_id)
        : false;

    return {
      sessionId: row.session_id,
      workspaceId: row.workspace_id,
      userId: row.user_id,
      role: row.role,
      mfaSatisfied: row.mfa_satisfied,
      hasSupportGrant,
    };
  }

  /** Mark the second factor as satisfied, after a verified TOTP or recovery code. */
  async upgradeToMfaSatisfied(sessionId: string): Promise<void> {
    await this.db.system('session.mfa-upgrade', (tx) =>
      tx.execute(sql`SELECT app_mark_session_mfa(${sessionId}::uuid)`),
    );
  }

  async revoke(sessionId: string, reason: string): Promise<void> {
    await this.db.system('session.revoke', (tx) =>
      tx.execute(sql`SELECT app_revoke_session(${sessionId}::uuid, ${reason})`),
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
      tx.execute<{ app_revoke_user_sessions: number }>(
        sql`SELECT app_revoke_user_sessions(${userId}::uuid, ${reason})`,
      ),
    );
    const count = result.rows[0]?.app_revoke_user_sessions ?? 0;
    this.logger.log({ userId, reason, count }, 'Revoked all sessions for user');
    return count;
  }

  /** Housekeeping: drop rows well past their absolute expiry. */
  async purgeExpired(): Promise<number> {
    const result = await this.db.system('session.purge', (tx) =>
      tx.execute<{ app_purge_expired_sessions: number }>(sql`SELECT app_purge_expired_sessions()`),
    );
    return result.rows[0]?.app_purge_expired_sessions ?? 0;
  }

  /**
   * Slide the expiry forward.
   *
   * The absolute ceiling is applied inside the database function, not here,
   * so a bug in this file cannot extend a session past the window it was
   * issued with.
   */
  private async touch(sessionId: string): Promise<void> {
    const cookie = this.config.sessionCookie();
    const slideTo = new Date(Date.now() + cookie.ttlMinutes * 60_000);

    await this.db.system('session.touch', (tx) =>
      tx.execute(sql`SELECT app_touch_session(${sessionId}::uuid, ${slideTo})`),
    );
  }

  /**
   * Is there a live, owner-granted support grant for this operator?
   *
   * Checked on every request rather than cached in the session, so revoking
   * a grant takes effect immediately rather than at the next sign-in.
   */
  private async hasLiveSupportGrant(workspaceId: string, userId: string): Promise<boolean> {
    // Scoped: by this point the workspace is known, so there is no reason
    // to read support_grant across tenants.
    const rows = await this.db.tenant(
      (tx) =>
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
      {
        workspaceId,
        userId,
        role: 'influcon_admin',
        hasSupportGrant: false,
        requestId: currentRequestId(),
      },
    );
    return rows.length > 0;
  }
}
