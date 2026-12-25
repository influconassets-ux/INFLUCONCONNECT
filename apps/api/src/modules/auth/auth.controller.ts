import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { schema } from '@influcon/db';
import { AppError, permissionsFor, unauthenticated, validationFailed } from '@influcon/shared';
import { eq, sql } from 'drizzle-orm';

import { AllowPartialSession, Public } from './auth.guard';
import { SessionService } from './session.service';
import { AppConfigService } from '../config/app-config.service';
import { DatabaseService } from '../database/database.service';
import { HashService } from '../crypto/hash.service';
import { clientIp } from '../rate-limit/client-ip';
import { RateLimitService } from '../rate-limit/rate-limit.service';

/**
 * Signing in.
 *
 * This existed nowhere until the inbox needed it: 1.1 built sessions,
 * guards, hashing and lockout, but no route that turns an email and a
 * password into a session, so the product could not be opened by anybody.
 *
 * The rules here are the ones that stop a login form being the weakest
 * point in the system:
 *
 *  - One answer for every failure. Unknown email, wrong password, locked
 *    account, deactivated user and suspended workspace all return the same
 *    message. Anything else turns the form into a way to find out who has
 *    an account.
 *  - Argon2 runs even when the email is unknown, against a fixed dummy
 *    hash, so the response time does not reveal whether the account exists.
 *  - Two rate limits: one per address, one per email. The first slows a
 *    broad attack, the second stops one account being ground down from a
 *    rotating set of addresses.
 *  - Failures are counted on the user row and the account locks itself.
 *    The limiter is in Redis and fails open by design; the lockout is in
 *    Postgres and does not.
 *  - A new session is issued on every sign-in, and the cookie is replaced,
 *    so there is no session to fixate.
 */

const signInSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(320),
  password: z.string().min(1).max(1_000),
});

/** Deliberately identical for every reason a sign-in can fail. */
const REFUSED = 'Those details did not match an account.';

/**
 * A 401 whose wording actually reaches the form.
 *
 * `unauthenticated()` takes an internal message and falls back to the
 * generic "Sign in to continue." for the client. That is right for an
 * expired session and wrong here: the person is looking at a sign-in form
 * and needs to be told the details did not match, so the public wording
 * has to be passed deliberately.
 */
function refuse(publicMessage: string, internal: string, context?: Record<string, unknown>) {
  return new AppError('UNAUTHENTICATED', internal, { publicMessage, context });
}

/**
 * One row of app_find_user_for_sign_in. Column names come back as Postgres
 * spells them, so this is snake_case on purpose.
 */
interface SignInCandidate extends Record<string, unknown> {
  readonly user_id: string;
  readonly workspace_id: string;
  readonly name: string;
  readonly role: 'owner' | 'staff' | 'influcon_admin';
  readonly password_hash: string | null;
  readonly totp_enabled: boolean;
  readonly locked_until: string | null;
  readonly workspace_active: boolean;
}

const ATTEMPTS_PER_IP = 20;
const ATTEMPTS_PER_EMAIL = 8;
const WINDOW_SECONDS = 900;
const LOCK_AFTER_FAILURES = 8;
const LOCK_MINUTES = 15;

@Controller('auth')
export class AuthController {
  constructor(
    private readonly db: DatabaseService,
    private readonly hash: HashService,
    private readonly sessions: SessionService,
    private readonly config: AppConfigService,
    private readonly limiter: RateLimitService,
  ) {}

  @Post('sign-in')
  @Public()
  @HttpCode(200)
  async signIn(
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<{
    user: { name: string; role: string; permissions: string[] };
    mfaRequired: boolean;
  }> {
    const input = parse(signInSchema, body);
    const ip = clientIp(request);

    const [byIp, byEmail] = await Promise.all([
      this.limiter.hit('sign-in:ip', ip, ATTEMPTS_PER_IP, WINDOW_SECONDS),
      this.limiter.hit('sign-in:email', input.email, ATTEMPTS_PER_EMAIL, WINDOW_SECONDS),
    ]);

    if (!byIp.allowed || !byEmail.allowed) {
      throw refuse('Too many attempts. Try again in a few minutes.', 'sign-in rate limited');
    }

    // Crossing the tenant line, the only sanctioned way: a narrow
    // SECURITY DEFINER function. An email is how we find the workspace, so
    // there is no scope to read under yet — and app_user is behind RLS, so
    // an unscoped read here returns nothing at all. See migration 0011.
    const rows = await this.db.system('auth.sign-in', (tx) =>
      tx.execute<SignInCandidate>(sql`SELECT * FROM app_find_user_for_sign_in(${input.email})`),
    );

    const user = rows.rows[0];
    const locked = user?.locked_until ? new Date(user.locked_until) > new Date() : false;

    // Always spend the Argon2 cost, so a missing account is not faster
    // than a wrong password. dummyVerify exists for exactly this.
    let passwordMatches = false;
    if (user?.password_hash) {
      passwordMatches = await this.hash.verifyPassword(user.password_hash, input.password);
    } else {
      await this.hash.dummyVerify();
    }

    if (!user || locked || !passwordMatches || !user.workspace_active) {
      if (user && !locked) await this.recordFailure(user.user_id);
      throw refuse(REFUSED, 'sign-in refused');
    }

    await this.clearFailures(user.user_id, user.workspace_id);

    const session = await this.sessions.issue({
      workspaceId: user.workspace_id,
      userId: user.user_id,
      // An account with a second factor starts half-authenticated: the
      // password was right, but only the 2FA routes will accept it.
      mfaSatisfied: !user.totp_enabled,
      ip,
      userAgent: request.headers['user-agent'] ?? null,
    });

    const cookie = this.config.sessionCookie();
    void reply.setCookie(cookie.name, session.token, {
      httpOnly: true,
      secure: cookie.secure,
      sameSite: 'lax',
      path: '/',
      expires: session.expiresAt,
      ...(cookie.domain ? { domain: cookie.domain } : {}),
    });

    return {
      user: {
        name: user.name,
        role: user.role,
        permissions: permissionsFor(user.role),
      },
      mfaRequired: user.totp_enabled,
    };
  }

  /** Who am I? The dashboard calls this on load to decide what to show. */
  @Get('me')
  async me(
    @Req() request: FastifyRequest,
  ): Promise<{ name: string; role: string; permissions: string[] }> {
    const session = request.session;
    if (!session) throw unauthenticated('Sign in to continue.');

    const rows = await this.db.tenant((tx) =>
      tx
        .select({ name: schema.appUser.name, role: schema.appUser.role })
        .from(schema.appUser)
        .where(eq(schema.appUser.id, session.userId))
        .limit(1),
    );

    const user = rows[0];
    if (!user) throw unauthenticated('Sign in to continue.');

    return { name: user.name, role: user.role, permissions: permissionsFor(user.role) };
  }

  /**
   * Sign out.
   *
   * Revokes the session server-side as well as clearing the cookie. A
   * cleared cookie alone leaves a live session that anyone holding the
   * token could still use.
   */
  @Post('sign-out')
  @AllowPartialSession()
  @HttpCode(204)
  async signOut(
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    const session = request.session;
    if (session) {
      await this.sessions.revoke(session.sessionId, 'signed out');
    }

    const cookie = this.config.sessionCookie();
    void reply.clearCookie(cookie.name, {
      path: '/',
      ...(cookie.domain ? { domain: cookie.domain } : {}),
    });
  }

  // --- Lockout ----------------------------------------------------------------

  private async recordFailure(userId: string): Promise<void> {
    // Also through a SECURITY DEFINER function, and for the same reason:
    // written unscoped, this counted nothing and the lockout existed on
    // paper only.
    await this.db.system('auth.failed-attempt', (tx) =>
      tx.execute(
        sql`SELECT app_record_sign_in_failure(${userId}, ${LOCK_AFTER_FAILURES}, ${LOCK_MINUTES})`,
      ),
    );
  }

  private async clearFailures(userId: string, workspaceId: string): Promise<void> {
    await this.db.tenant(
      (tx) =>
        tx
          .update(schema.appUser)
          .set({ failedLoginCount: 0, lockedUntil: null, lastActiveAt: sql`now()` })
          .where(eq(schema.appUser.id, userId)),
      {
        workspaceId,
        userId,
        role: 'owner',
        hasSupportGrant: false,
        requestId: 'auth.sign-in',
      },
    );
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    // The form is public, so this says nothing beyond which field is wrong.
    throw validationFailed('Enter an email address and a password.');
  }
  return result.data;
}
