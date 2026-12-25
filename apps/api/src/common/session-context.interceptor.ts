import { CallHandler, ExecutionContext, Injectable, type NestInterceptor } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import type { Observable } from 'rxjs';

import { runWithRequestContext, currentRequestContext } from './request-context';

/**
 * Promotes the authenticated session into the ambient request context.
 *
 * Runs after the guards, so by now `request.session` is either a resolved
 * actor or absent. Re-entering the AsyncLocalStorage store with the actor
 * filled in is what lets `DatabaseService.tenant()` scope a query without
 * every service threading a context parameter through its signature.
 */
@Injectable()
export class SessionContextInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const session = request.session;
    const existing = currentRequestContext();

    if (!session || !existing) {
      return next.handle();
    }

    return runWithRequestContext(
      {
        ...existing,
        workspaceId: session.workspaceId,
        userId: session.userId,
        role: session.role,
        hasSupportGrant: session.hasSupportGrant,
      },
      () => next.handle(),
    );
  }
}
