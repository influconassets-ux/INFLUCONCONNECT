import { createHmac } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';

import { AppConfigService } from '../config/app-config.service';
import { RedisService } from '../redis/redis.service';

/**
 * Fixed-window rate limiting in Redis.
 *
 * The public widget endpoints are the reason this exists. They take no
 * session, so without a limiter one script can open unlimited conversations
 * in a workspace's inbox, exhaust its AI budget and bury real customers.
 *
 * Two decisions worth stating:
 *
 *  - The counter is incremented and expired in one round trip, so two
 *    requests arriving together cannot both read a stale count and both pass.
 *  - Keys are keyed digests of the subject, not the subject itself. A visitor
 *    address is personal data under the DPDP Act, and Redis is a cache that
 *    gets dumped, replicated and debugged. There is no reason for it to hold
 *    a readable list of who visited which business's website.
 *
 * The window is fixed rather than sliding: it is one command and one key, and
 * the burst it allows at a boundary is bounded by the limit itself.
 */
@Injectable()
export class RateLimitService {
  private readonly logger = new Logger(RateLimitService.name);
  private readonly pepper: Buffer;

  constructor(
    private readonly redis: RedisService,
    config: AppConfigService,
  ) {
    this.pepper = config.hashPepper();
  }

  /**
   * Count one hit against `bucket:subject`.
   *
   * Returns the decision. On a Redis failure it ALLOWS the request and logs:
   * a limiter outage must not take the product down. That is a deliberate
   * trade — availability over throttling — and it is safe only because the
   * limiter is one of several controls, not the only thing standing between a
   * caller and the data.
   */
  async hit(
    bucket: string,
    subject: string,
    limit: number,
    windowSeconds: number,
  ): Promise<{ allowed: boolean; remaining: number; retryAfterSeconds: number }> {
    const key = `rl:${bucket}:${this.digest(subject)}`;

    try {
      const [count, ttl] = await this.redis.client
        .multi()
        .incr(key)
        // NX leaves an existing expiry alone, so a flood cannot keep pushing
        // the window out and reset the count forever.
        .expire(key, windowSeconds, 'NX')
        .ttl(key)
        .exec()
        .then((replies) => {
          const used = Number(replies?.[0]?.[1] ?? 0);
          const remainingTtl = Number(replies?.[2]?.[1] ?? windowSeconds);
          return [used, remainingTtl] as const;
        });

      const allowed = count <= limit;
      return {
        allowed,
        remaining: Math.max(0, limit - count),
        retryAfterSeconds: allowed ? 0 : Math.max(1, ttl),
      };
    } catch (error) {
      this.logger.error({ err: error, bucket }, 'Rate limiter unavailable; allowing request');
      return { allowed: true, remaining: limit, retryAfterSeconds: 0 };
    }
  }

  /** Current count without consuming an attempt. For health and tests. */
  async peek(bucket: string, subject: string): Promise<number> {
    const value = await this.redis.client.get(`rl:${bucket}:${this.digest(subject)}`);
    return value === null ? 0 : Number(value);
  }

  /**
   * Keyed digest of the subject.
   *
   * HMAC rather than a bare hash: an address space is small enough to
   * enumerate, so an unkeyed digest of an IP is reversible by anyone with the
   * dump and a loop.
   */
  private digest(subject: string): string {
    return createHmac('sha256', this.pepper).update(subject).digest('base64url').slice(0, 32);
  }
}
