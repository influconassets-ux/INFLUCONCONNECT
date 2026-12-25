import { randomUUID } from 'node:crypto';

import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { runWithRequestContext, type RequestContext } from './request-context';

/**
 * Opens the ambient request context for the lifetime of each request.
 *
 * It runs before the guards, so at this point nobody is authenticated yet and
 * the actor fields are null. `AuthGuard` resolves the session and
 * `SessionContextInterceptor` fills them in. The id is established here so
 * that even a request rejected by a guard is traceable end to end.
 */
@Injectable()
export class RequestContextMiddleware implements NestMiddleware {
  use(req: FastifyRequest['raw'], _res: FastifyReply['raw'], next: () => void): void {
    const header = req.headers['x-request-id'];
    const candidate = Array.isArray(header) ? header[0] : header;

    // Accept a client-supplied id only in UUID form. Anything else is
    // replaced: unvalidated input must not reach a log line verbatim.
    const requestId =
      typeof candidate === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidate)
        ? candidate
        : randomUUID();

    const context: RequestContext = {
      requestId,
      workspaceId: null,
      userId: null,
      role: null,
      hasSupportGrant: false,
      ip: req.socket.remoteAddress ?? null,
    };

    runWithRequestContext(context, next);
  }
}
