import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';

import { unauthenticated } from '@influcon/shared';

import { AppConfigService } from '../config/app-config.service';
import { SessionService } from './session.service';

/** Marks a route as reachable without a session (login, webhooks, health). */
export const IS_PUBLIC = 'auth:public';
export const Public = () => SetMetadata(IS_PUBLIC, true);

/**
 * Marks a route as reachable by a session that has passed the password step
 * but not yet the second factor. Only the 2FA challenge endpoints carry this.
 */
export const ALLOW_PARTIAL_SESSION = 'auth:allow-partial-session';
export const AllowPartialSession = () => SetMetadata(ALLOW_PARTIAL_SESSION, true);

/**
 * Authentication guard.
 *
 * Registered globally, so the default for every route is "a fully
 * authenticated session is required". Exposing a route publicly takes a
 * deliberate `@Public()`, which is visible in review — the opposite of an
 * opt-in scheme, where forgetting a decorator silently publishes an endpoint.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionService,
    private readonly config: AppConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const handler = context.getHandler();
    const controller = context.getClass();

    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [handler, controller]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const cookieName = this.config.sessionCookie().name;
    const token = request.cookies?.[cookieName];

    if (!token) {
      throw unauthenticated('No session cookie presented');
    }

    const session = await this.sessions.resolve(token);
    if (!session) {
      throw unauthenticated('Session token did not resolve');
    }

    const allowPartial = this.reflector.getAllAndOverride<boolean>(ALLOW_PARTIAL_SESSION, [
      handler,
      controller,
    ]);

    if (!session.mfaSatisfied && !allowPartial) {
      // The password was right but the second factor is outstanding. This is
      // a distinct state from "not signed in", and the client needs to know
      // to show the challenge — but it grants no access to data.
      throw unauthenticated('Second factor required', { step: 'mfa_required' });
    }

    // Hand the resolved actor to the context middleware, which builds the
    // request context the rest of the stack reads.
    request.session = session;
    return true;
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    session?: Awaited<ReturnType<SessionService['resolve']>>;
  }
}
