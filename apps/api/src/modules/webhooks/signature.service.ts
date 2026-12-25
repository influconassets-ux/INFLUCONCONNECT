import { createHmac, timingSafeEqual } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';

import { AppConfigService } from '../config/app-config.service';

/**
 * Webhook authenticity.
 *
 * Every inbound provider notice is verified before it is parsed, let alone
 * acted upon. The rules this file follows, each of which is a real way these
 * checks get broken:
 *
 *  1. Verify against the RAW request body, byte for byte. Re-serialising
 *     parsed JSON changes whitespace and key order, and the signature no
 *     longer matches — which usually gets "fixed" by disabling the check.
 *  2. Compare with `timingSafeEqual` on equal-length buffers. A `===` on
 *     hex strings leaks the correct prefix one byte at a time.
 *  3. A missing secret is a failure, never a skip. Returning `true` when the
 *     secret is unset turns an unconfigured environment into an open door.
 *  4. Reject on any malformed header rather than trying to be lenient.
 *
 * Replay protection is separate and lives in the `webhook_event` table: a
 * valid signature on a replayed payload still only processes once.
 */
@Injectable()
export class SignatureService {
  private readonly logger = new Logger(SignatureService.name);

  constructor(private readonly config: AppConfigService) {}

  /**
   * Meta (WhatsApp / Instagram Cloud API).
   *
   * Header: `X-Hub-Signature-256: sha256=<hex>`, an HMAC-SHA256 of the raw
   * body keyed with the app secret.
   */
  verifyMeta(rawBody: Buffer, headerValue: string | undefined): boolean {
    const secret = this.config.metaAppSecret();
    if (!secret) {
      this.logger.error('META_APP_SECRET is not configured; rejecting webhook');
      return false;
    }
    if (!headerValue?.startsWith('sha256=')) {
      return false;
    }

    const expected = createHmac('sha256', secret).update(rawBody).digest();
    const presented = this.decodeHex(headerValue.slice('sha256='.length));

    return presented !== null && this.equals(expected, presented);
  }

  /**
   * Meta's subscription handshake.
   *
   * Meta GETs the endpoint with a challenge; we echo it only if the verify
   * token matches. Compared in constant time like any other secret.
   */
  verifyMetaSubscription(mode: string | undefined, token: string | undefined): boolean {
    const expected = this.config.metaVerifyToken();
    if (!expected || mode !== 'subscribe' || !token) {
      return false;
    }
    return this.equals(Buffer.from(expected, 'utf8'), Buffer.from(token, 'utf8'));
  }

  /**
   * Razorpay.
   *
   * Header: `X-Razorpay-Signature: <hex>`, an HMAC-SHA256 of the raw body
   * keyed with the webhook secret. This signature is the ONLY thing that
   * may move a payment to `paid` — PRD PY-02, "Confirm payment only from a
   * verified gateway notice".
   */
  verifyRazorpay(rawBody: Buffer, headerValue: string | undefined): boolean {
    const secret = this.config.razorpayWebhookSecret();
    if (!secret) {
      this.logger.error('RAZORPAY_WEBHOOK_SECRET is not configured; rejecting webhook');
      return false;
    }
    if (!headerValue) {
      return false;
    }

    const expected = createHmac('sha256', secret).update(rawBody).digest();
    const presented = this.decodeHex(headerValue);

    return presented !== null && this.equals(expected, presented);
  }

  /**
   * Telegram.
   *
   * Telegram does not sign the body. It echoes a secret we chose at
   * registration in `X-Telegram-Bot-Api-Secret-Token`. That makes the secret
   * a bearer credential, so it must be long, random and compared in constant
   * time — and the endpoint stays behind the same rate limits as everything
   * else, because a shared secret cannot prove payload integrity.
   */
  verifyTelegram(headerValue: string | undefined): boolean {
    const secret = this.config.telegramWebhookSecret();
    if (!secret) {
      this.logger.error('TELEGRAM_WEBHOOK_SECRET is not configured; rejecting webhook');
      return false;
    }
    if (!headerValue) {
      return false;
    }
    return this.equals(Buffer.from(secret, 'utf8'), Buffer.from(headerValue, 'utf8'));
  }

  // --- Internals -------------------------------------------------------------

  /**
   * Strict hex decode.
   *
   * `Buffer.from(value, 'hex')` silently truncates at the first invalid
   * character, so "zz" becomes an empty buffer — which would then compare
   * equal to another empty buffer. Validate the shape first.
   */
  private decodeHex(value: string): Buffer | null {
    if (!/^[0-9a-fA-F]+$/.test(value) || value.length % 2 !== 0) {
      return null;
    }
    return Buffer.from(value, 'hex');
  }

  /**
   * Constant-time equality.
   *
   * `timingSafeEqual` throws when the lengths differ, and the length of a
   * signature is not secret — but the comparison must not short-circuit on
   * content, which is what this preserves.
   */
  private equals(expected: Buffer, presented: Buffer): boolean {
    if (expected.length !== presented.length) {
      return false;
    }
    return timingSafeEqual(expected, presented);
  }
}
