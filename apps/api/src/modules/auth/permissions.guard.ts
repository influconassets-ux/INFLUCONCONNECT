import { CanActivate, ExecutionContext, Injectable, Logger, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';

import { decide, forbidden, unauthenticated, type Permission } from '@influcon/shared';

export const REQUIRED_PERMISSIONS = 'auth:permissions';

/**
 * Declare the permissions a route needs.
 *
 * Several permissions are ALL required, not any — the narrower reading is the
 * safer default when someone adds a second one later.
 */
export const RequirePermissions = (...permissions: Permission[]) =>
  SetMetadata(REQUIRED_PERMISSIONS, permissions);

/**
 * Authorisation guard.
 *
 * Consults the RBAC matrix in `@influcon/shared`, which is the executable
 * copy of PRD section 4. The guard holds no rules of its own, so the policy
 * cannot drift between the document, the tests and the runtime.
 *
 * This is one of three independent layers, and the weakest of them by design:
 *
 *   1. This guard — "may this role perform this action at all?"
 *   2. The service layer — "is this specific record theirs to act on?"
 *      (a staff member may approve drafts, but only in assigned chats)
 *   3. Row-level security — "does this row belong to their workspace?"
 *
 * A bug in any one layer is contained by the others.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  private readonly logger = new Logger(PermissionsGuard.name);

  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<Permission[]>(REQUIRED_PERMISSIONS, [
      context.getHandler(),
      context.getClass(),
    ]);

    // No declared permissions means authentication alone is enough. The
    // AuthGuard has already run and settled that.
    if (!required || required.length === 0) return true;

    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const session = request.session;

    if (!session) {
      throw unauthenticated('Permission check reached without a session');
    }

    const accessContext = {
      role: session.role,
      hasSupportGrant: session.hasSupportGrant,
    };

    for (const permission of required) {
      const decision = decide(accessContext, permission);
      if (!decision.allowed) {
        // Logged at warn: a denied permission is either a UI bug or an
        // attempt, and both are worth seeing. No user input is logged.
        this.logger.warn(
          {
            userId: session.userId,
            workspaceId: session.workspaceId,
            role: session.role,
            permission,
            reason: decision.reason,
          },
          'Permission denied',
        );
        throw forbidden(`Missing permission: ${permission}`, { reason: decision.reason });
      }
    }

    return true;
  }
}
