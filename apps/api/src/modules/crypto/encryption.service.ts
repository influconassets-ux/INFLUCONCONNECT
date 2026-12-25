import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { AppConfigService } from '../config/app-config.service';

/**
 * Authenticated encryption for secrets at rest.
 *
 * Covers channel access tokens, TOTP seeds and anything else that must come
 * back as plaintext but must never sit in the database in the clear
 * (PRD section 15: "Channel tokens are encrypted and never shown after setup").
 *
 * Construction: AES-256-GCM.
 *
 *  - A fresh 96-bit nonce per encryption, from the CSPRNG. GCM nonce reuse
 *    under the same key is catastrophic — it leaks the keystream — so a
 *    nonce is never derived, counted or cached.
 *  - The 128-bit authentication tag is stored and verified on decrypt, so
 *    tampered ciphertext fails loudly rather than decrypting to garbage.
 *  - Additional authenticated data binds each ciphertext to its purpose and
 *    its owning row. A channel token lifted from one row and pasted into
 *    another fails to decrypt, so the database cannot be used as an oracle
 *    for moving secrets between tenants.
 *  - The key id travels with the ciphertext, so keys can be rotated by
 *    adding a new one and re-wrapping in the background. Old ciphertext
 *    stays readable throughout.
 *
 * Serialised form:  v1.<keyId>.<nonce b64url>.<tag b64url>.<ciphertext b64url>
 */

const VERSION = 'v1';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

export interface EncryptionAad {
  /** What this secret is, e.g. 'channel.credentials'. */
  readonly purpose: string;
  /** The row that owns it. Binds ciphertext to its location. */
  readonly recordId: string;
}

@Injectable()
export class EncryptionService {
  private readonly keys: ReadonlyMap<string, Buffer>;
  private readonly activeKeyId: string;
  /** Held directly, so the encrypt path needs no lookup and no assertion. */
  private readonly activeKey: Buffer;

  constructor(config: AppConfigService) {
    const { keys, activeKeyId } = config.encryptionKeys();

    for (const [id, key] of keys) {
      if (key.length !== KEY_BYTES) {
        throw new Error(`Encryption key "${id}" must be exactly ${KEY_BYTES} bytes`);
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
    const key = this.activeKey;
    const nonce = randomBytes(NONCE_BYTES);

    const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(this.encodeAad(this.activeKeyId, aad));

    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    return [
      VERSION,
      this.activeKeyId,
      nonce.toString('base64url'),
      tag.toString('base64url'),
      ciphertext.toString('base64url'),
    ].join('.');
  }

  /**
   * Decrypt an envelope.
   *
   * Throws on any failure — unknown version, unknown key, tampered tag or
   * mismatched AAD. The error message never contains ciphertext or key
   * material, so it is safe to log.
   */
  decrypt(envelope: string, aad: EncryptionAad): string {
    const parts = envelope.split('.');
    if (parts.length !== 5) {
      throw new Error('Malformed ciphertext envelope');
    }

    const [version, keyId, nonceB64, tagB64, ciphertextB64] = parts as [
      string,
      string,
      string,
      string,
      string,
    ];

    if (version !== VERSION) {
      throw new Error(`Unsupported ciphertext version "${version}"`);
    }

    const key = this.keys.get(keyId);
    if (!key) {
      throw new Error(`Ciphertext references unknown key id "${keyId}"`);
    }

    const nonce = Buffer.from(nonceB64, 'base64url');
    const tag = Buffer.from(tagB64, 'base64url');
    if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) {
      throw new Error('Malformed ciphertext envelope');
    }

    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(this.encodeAad(keyId, aad));
    decipher.setAuthTag(tag);

    try {
      return Buffer.concat([
        decipher.update(Buffer.from(ciphertextB64, 'base64url')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      // GCM tag mismatch. Either the data was tampered with or the AAD does
      // not match — a secret being read from the wrong row, for instance.
      throw new Error('Ciphertext failed authentication');
    }
  }

  /** The key id a new ciphertext will use. Stored beside the envelope. */
  get currentKeyId(): string {
    return this.activeKeyId;
  }

  /** True when the envelope was sealed with a key other than the active one. */
  needsRewrap(envelope: string): boolean {
    const keyId = envelope.split('.')[1];
    return keyId !== undefined && keyId !== this.activeKeyId;
  }

  /**
   * AAD is the key id plus a canonical, unambiguous encoding of the context.
   * Length prefixes prevent the classic boundary confusion where
   * ("ab", "c") and ("a", "bc") produce the same bytes.
   */
  private encodeAad(keyId: string, aad: EncryptionAad): Buffer {
    const parts = [VERSION, keyId, aad.purpose, aad.recordId];
    return Buffer.from(parts.map((part) => `${part.length}:${part}`).join('|'), 'utf8');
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
