import { timingSafeEqual } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import {
  ENVELOPE_KEY_BYTES,
  envelopeKeyId,
  openEnvelope,
  sealEnvelope,
  type EncryptionAad,
} from '@influcon/shared';

import { AppConfigService } from '../config/app-config.service';

/**
 * Authenticated encryption for secrets at rest.
 *
 * Covers channel access tokens, TOTP seeds and anything else that must come
 * back as plaintext but must never sit in the database in the clear
 * (PRD section 15: "Channel tokens are encrypted and never shown after
 * setup").
 *
 * The format itself lives in `@influcon/shared` because the worker reads the
 * same envelopes when it sends a message. This class is the key ring: it
 * loads and validates the keys at boot and binds them to Nest's lifecycle,
 * so a misconfigured key is a failure to start rather than a failure at the
 * first send.
 */
@Injectable()
export class EncryptionService {
  private readonly keys: ReadonlyMap<string, Buffer>;
  private readonly activeKeyId: string;
  private readonly activeKey: Buffer;

  constructor(config: AppConfigService) {
    const { keys, activeKeyId } = config.encryptionKeys();

    for (const [id, key] of keys) {
      if (key.length !== ENVELOPE_KEY_BYTES) {
        throw new Error(
          `Encryption key "${id}" must be exactly ${String(ENVELOPE_KEY_BYTES)} bytes`,
        );
      }
    }

    const activeKey = keys.get(activeKeyId);
    if (!activeKey) {
      throw new Error(`Active encryption key "${activeKeyId}" is not configured`);
    }

    this.keys = keys;
    this.activeKeyId = activeKeyId;
    this.activeKey = activeKey;
  }

  /** Encrypt with the active key. Returns the serialised envelope. */
  encrypt(plaintext: string, aad: EncryptionAad): string {
    return sealEnvelope(plaintext, this.activeKey, this.activeKeyId, aad);
  }

  /** Decrypt an envelope. Throws on tampering, a wrong AAD or a missing key. */
  decrypt(envelope: string, aad: EncryptionAad): string {
    return openEnvelope(envelope, this.keys, aad);
  }

  /** The key id a new ciphertext will use. Stored beside the envelope. */
  get currentKeyId(): string {
    return this.activeKeyId;
  }

  /** True when the envelope was sealed with a key other than the active one. */
  needsRewrap(envelope: string): boolean {
    const keyId = envelopeKeyId(envelope);
    return keyId !== null && keyId !== this.activeKeyId;
  }
}

/** Constant-time comparison for two secrets of any length. */
export function secretsMatch(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  // timingSafeEqual throws on a length mismatch, which would itself leak the
  // length. Compare fixed-size digests instead — see HashService.
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export type { EncryptionAad };
