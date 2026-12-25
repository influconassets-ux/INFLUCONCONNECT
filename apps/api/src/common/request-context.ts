import { AsyncLocalStorage } from 'node:async_hooks';

import type { Role } from '@influcon/shared';

/**
 * Ambient request context.
 *
 * Carries the authenticated actor and the correlation id through the call
 * stack without threading them as parameters through every signature.
 *
 * The important restraint: this store is a convenience for logging, auditing
 * and building a `TenantContext`. It is never consulted as the authority for
 * an authorisation decision — guards take their inputs explicitly, and the
 * database enforces tenancy on its own. An ambient value that silently
 * defaults to "whatever the last request set" is exactly how cross-tenant
 * bugs appear under load.
 */

export interface RequestContext {
  readonly requestId: string;
  readonly workspaceId: string | null;
  readonly userId: string | null;
  readonly role: Role | null;
  readonly hasSupportGrant: boolean;
  readonly ip: string | null;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

/** The current context, or `undefined` outside a request (schedulers, boot). */
export function currentRequestContext(): RequestContext | undefined {
  return storage.getStore();
}

/** The correlation id, falling back to a marker rather than throwing. */
export function currentRequestId(): string {
  return storage.getStore()?.requestId ?? 'no-request-context';
}
