import { Injectable } from '@nestjs/common';

import { loadEnv, type Env } from '@influcon/config';

/**
 * Typed access to configuration.
 *
 * Feature code depends on this service rather than reading `process.env`
 * directly, which means every value is validated once at boot, secrets can be
 * returned as decoded buffers instead of strings, and there is one place to
 * swap in AWS Secrets Manager without touching callers.
 */
@Injectable()
export class AppConfigService {
  private readonly env: Env;

  constructor() {
    this.env = loadEnv();
  }

  get raw(): Env {
    return this.env;
  }

  get isProduction(): boolean {
    return this.env.NODE_ENV === 'production';
  }

  get isTest(): boolean {
    return this.env.NODE_ENV === 'test';
  }

  // --- Cryptographic material ----------------------------------------------

  /**
   * The encryption key ring.
   *
   * Keys are read from `ENCRYPTION_KEY_<ID>` variables so rotation is additive:
   * add `ENCRYPTION_KEY_K2`, point `ENCRYPTION_KEY_ACTIVE_ID` at it, and old
   * ciphertext stays readable while the re-wrap job runs.
   */
  encryptionKeys(): { keys: Map<string, Buffer>; activeKeyId: string } {
    const keys = new Map<string, Buffer>();

    for (const [name, value] of Object.entries(process.env)) {
      const match = /^ENCRYPTION_KEY_([A-Z0-9_]+)$/.exec(name);
      const id = match?.[1];
      if (!id || id === 'ACTIVE_ID' || !value) continue;
      keys.set(id.toLowerCase(), Buffer.from(value, 'base64'));
    }

    return { keys, activeKeyId: this.env.ENCRYPTION_KEY_ACTIVE_ID };
  }

  hashPepper(): Buffer {
    return Buffer.from(this.env.HASH_PEPPER, 'base64');
  }

  // --- Sessions -------------------------------------------------------------

  sessionCookie(): {
    name: string;
    secure: boolean;
    domain: string | undefined;
    ttlMinutes: number;
    absoluteTtlHours: number;
  } {
    return {
      name: this.env.SESSION_COOKIE_NAME,
      secure: this.env.SESSION_COOKIE_SECURE,
      domain: this.env.SESSION_COOKIE_DOMAIN || undefined,
      ttlMinutes: this.env.SESSION_TTL_MINUTES,
      absoluteTtlHours: this.env.SESSION_ABSOLUTE_TTL_HOURS,
    };
  }

  // --- Infrastructure -------------------------------------------------------

  database(): { url: string; poolMax: number; ssl: boolean } {
    return {
      url: this.env.DATABASE_URL,
      poolMax: this.env.DATABASE_POOL_MAX,
      ssl: this.env.DATABASE_SSL,
    };
  }

  redis(): { url: string; tls: boolean } {
    return { url: this.env.REDIS_URL, tls: this.env.REDIS_TLS };
  }

  corsOrigins(): readonly string[] {
    return this.env.CORS_ALLOWED_ORIGINS;
  }

  // --- Provider secrets -----------------------------------------------------

  metaAppSecret(): string | undefined {
    return this.env.META_APP_SECRET;
  }

  metaVerifyToken(): string | undefined {
    return this.env.META_WEBHOOK_VERIFY_TOKEN;
  }

  razorpayWebhookSecret(): string | undefined {
    return this.env.RAZORPAY_WEBHOOK_SECRET;
  }

  telegramWebhookSecret(): string | undefined {
    return this.env.TELEGRAM_WEBHOOK_SECRET;
  }
}
