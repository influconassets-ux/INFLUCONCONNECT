import { createHmac } from 'node:crypto';

import { SignatureService } from './signature.service';
import type { AppConfigService } from '../config/app-config.service';

/**
 * Signature verification is the boundary between "a stranger on the internet
 * said this" and "our payment provider said this". These tests cover the
 * failure modes that have historically turned that boundary into a formality.
 */
describe('SignatureService', () => {
  const META_SECRET = 'meta-app-secret-value';
  const RAZORPAY_SECRET = 'razorpay-webhook-secret-value';
  const TELEGRAM_SECRET = 'a'.repeat(64);

  const body = Buffer.from(JSON.stringify({ entry: [{ id: '123' }] }), 'utf8');

  const configWith = (overrides: Partial<Record<string, string | undefined>> = {}) =>
    ({
      metaAppSecret: () =>
        'metaAppSecret' in overrides ? overrides['metaAppSecret'] : META_SECRET,
      metaVerifyToken: () =>
        'metaVerifyToken' in overrides ? overrides['metaVerifyToken'] : 'verify-token',
      razorpayWebhookSecret: () =>
        'razorpayWebhookSecret' in overrides ? overrides['razorpayWebhookSecret'] : RAZORPAY_SECRET,
      telegramWebhookSecret: () =>
        'telegramWebhookSecret' in overrides ? overrides['telegramWebhookSecret'] : TELEGRAM_SECRET,
    }) as unknown as AppConfigService;

  const sign = (secret: string, payload: Buffer) =>
    createHmac('sha256', secret).update(payload).digest('hex');

  describe('Meta', () => {
    it('accepts a correct signature over the raw body', () => {
      const service = new SignatureService(configWith());
      const header = `sha256=${sign(META_SECRET, body)}`;
      expect(service.verifyMeta(body, header)).toBe(true);
    });

    it('rejects a signature computed over a different body', () => {
      const service = new SignatureService(configWith());
      const header = `sha256=${sign(META_SECRET, Buffer.from('{}'))}`;
      expect(service.verifyMeta(body, header)).toBe(false);
    });

    it('rejects a body altered after signing', () => {
      const service = new SignatureService(configWith());
      const header = `sha256=${sign(META_SECRET, body)}`;
      const tampered = Buffer.from(JSON.stringify({ entry: [{ id: '999' }] }), 'utf8');
      expect(service.verifyMeta(tampered, header)).toBe(false);
    });

    it('rejects a missing or malformed header', () => {
      const service = new SignatureService(configWith());
      expect(service.verifyMeta(body, undefined)).toBe(false);
      expect(service.verifyMeta(body, '')).toBe(false);
      expect(service.verifyMeta(body, sign(META_SECRET, body))).toBe(false); // no prefix
      expect(service.verifyMeta(body, 'sha256=')).toBe(false);
      expect(service.verifyMeta(body, 'sha1=abcd')).toBe(false);
    });

    it('rejects non-hex and odd-length signatures rather than truncating them', () => {
      // Buffer.from('zz', 'hex') yields an empty buffer. Without a strict
      // decode, an empty expected value could compare equal.
      const service = new SignatureService(configWith());
      expect(service.verifyMeta(body, 'sha256=zzzz')).toBe(false);
      expect(service.verifyMeta(body, 'sha256=abc')).toBe(false);
    });

    it('fails closed when the secret is not configured', () => {
      const service = new SignatureService(configWith({ metaAppSecret: undefined }));
      const header = `sha256=${sign(META_SECRET, body)}`;
      expect(service.verifyMeta(body, header)).toBe(false);
    });
  });

  describe('Meta subscription handshake', () => {
    it('accepts the right mode and token', () => {
      const service = new SignatureService(configWith());
      expect(service.verifyMetaSubscription('subscribe', 'verify-token')).toBe(true);
    });

    it('rejects a wrong token, wrong mode or missing value', () => {
      const service = new SignatureService(configWith());
      expect(service.verifyMetaSubscription('subscribe', 'wrong')).toBe(false);
      expect(service.verifyMetaSubscription('unsubscribe', 'verify-token')).toBe(false);
      expect(service.verifyMetaSubscription(undefined, 'verify-token')).toBe(false);
      expect(service.verifyMetaSubscription('subscribe', undefined)).toBe(false);
    });
  });

  describe('Razorpay', () => {
    it('accepts a correct signature', () => {
      const service = new SignatureService(configWith());
      expect(service.verifyRazorpay(body, sign(RAZORPAY_SECRET, body))).toBe(true);
    });

    it('rejects a signature made with the wrong secret', () => {
      const service = new SignatureService(configWith());
      expect(service.verifyRazorpay(body, sign('attacker-secret', body))).toBe(false);
    });

    it('fails closed when the secret is not configured', () => {
      const service = new SignatureService(configWith({ razorpayWebhookSecret: undefined }));
      expect(service.verifyRazorpay(body, sign(RAZORPAY_SECRET, body))).toBe(false);
    });
  });

  describe('Telegram', () => {
    it('accepts the registered secret token', () => {
      const service = new SignatureService(configWith());
      expect(service.verifyTelegram(TELEGRAM_SECRET)).toBe(true);
    });

    it('rejects a wrong, truncated or absent token', () => {
      const service = new SignatureService(configWith());
      expect(service.verifyTelegram('b'.repeat(64))).toBe(false);
      expect(service.verifyTelegram(TELEGRAM_SECRET.slice(0, 32))).toBe(false);
      expect(service.verifyTelegram(undefined)).toBe(false);
      expect(service.verifyTelegram('')).toBe(false);
    });

    it('fails closed when the secret is not configured', () => {
      const service = new SignatureService(configWith({ telegramWebhookSecret: undefined }));
      expect(service.verifyTelegram(TELEGRAM_SECRET)).toBe(false);
    });
  });
});
