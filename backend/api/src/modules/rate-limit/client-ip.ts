import type { FastifyRequest } from 'fastify';

/**
 * The caller's address, for rate limiting only.
 *
 * Fastify's `request.ip` already honours `trustProxy`, which we set from
 * TRUSTED_PROXY_HOPS: with 0 hops it ignores X-Forwarded-For entirely, and
 * with n hops it takes the nth from the right. That matters, because taking
 * the leftmost entry of a client-supplied header means every attacker gets a
 * fresh rate-limit bucket per request simply by making one up.
 *
 * This helper exists so that no call site is tempted to read the header
 * directly, and so the fallback is explicit rather than an empty string that
 * would quietly put every unknown caller in one shared bucket.
 */
export function clientIp(request: FastifyRequest): string {
  const ip = request.ip;
  return typeof ip === 'string' && ip.length > 0 ? ip : 'unknown';
}
