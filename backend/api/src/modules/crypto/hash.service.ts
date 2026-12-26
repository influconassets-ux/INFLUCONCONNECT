import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { hash as argon2Hash, verify as argon2Verify, Algorithm } from '@node-rs/argon2';
import { Injectable } from '@nestjs/common';

import { AppConfigService } from '../config/app-config.service';

/**
 * Hashing: passwords, session tokens and blind indexes.
 *
 * Three different jobs, three different tools, because using one for all
 * three is how systems end up either slow or insecure:
 *
 *  - Passwords use Argon2id, deliberately expensive, with a random salt.
 *  - Session tokens use HMAC-SHA256 with a server-side pepper. They are
 *    already 256 bits of entropy, so stretching buys nothing; what matters is
 *    that a database dump cannot be replayed, and that lookup stays O(1).
 *  - Blind indexes use the same keyed HMAC so an exact-match lookup on a
 *    phone number does not require scanning plaintext.
 */

/**
 * OWASP Password Storage Cheat Sheet, Argon2id baseline: 19 MiB memory,
 * 2 iterations, parallelism 1. Raised deliberately here to 64 MiB, which a
 * server comfortably affords and which multiplies an attacker's cost.
 */
const ARGON2_OPTIONS = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 65_536, // 64 MiB
  timeCost: 3,
  parallelism: 1,
  outputLen: 32,
} as const;

/** 256 bits. Long enough that guessing is not a threat model. */
const SESSION_TOKEN_BYTES = 32;

@Injectable()
export class HashService {
  private readonly pepper: Buffer;

  constructor(config: AppConfigService) {
    this.pepper = config.hashPepper();
    if (this.pepper.length < 32) {
      throw new Error('HASH_PEPPER must decode to at least 32 bytes');
    }
  }

  // --- Passwords -----------------------------------------------------------

  /**
   * Hash a password with Argon2id.
   *
   * The salt is generated internally by the library and embedded in the
   * returned encoded string, along with the parameters — so raising the cost
   * later does not invalidate existing hashes.
   */
  async hashPassword(password: string): Promise<string> {
    return argon2Hash(password, ARGON2_OPTIONS);
  }

  /**
   * Verify a password.
   *
   * Returns false rather than throwing on a malformed stored hash, so a
   * corrupt row denies access instead of returning a 500 that tells an
   * attacker the account exists.
   */
  async verifyPassword(encodedHash: string, password: string): Promise<boolean> {
    try {
      return await argon2Verify(encodedHash, password);
    } catch {
      return false;
    }
  }

  /**
   * Burn roughly the same CPU as a real verification.
   *
   * Called when the email does not exist. Without it, "no such user" returns
   * in a millisecond while a real check takes ~100ms, and that difference
   * enumerates the whole user table.
   */
  async dummyVerify(): Promise<void> {
    // A fixed, well-formed Argon2id hash of a value no account can hold.
    await argon2Verify(DUMMY_HASH, 'timing-equalisation').catch(() => false);
  }

  // --- Session tokens ------------------------------------------------------

  /** A fresh session token: the raw value for the cookie, the hash for the row. */
  issueSessionToken(): { token: string; tokenHash: Buffer } {
    const token = randomBytes(SESSION_TOKEN_BYTES).toString('base64url');
    return { token, tokenHash: this.hmac('session', token) };
  }

  /** Recompute the stored hash for a presented token. */
  sessionTokenHash(token: string): Buffer {
    return this.hmac('session', token);
  }

  // --- Blind indexes -------------------------------------------------------

  /**
   * Deterministic index over a sensitive identifier.
   *
   * Equality lookups work; the index reveals nothing without the pepper, and
   * the domain separator stops a value indexed for one purpose matching the
   * same value indexed for another.
   */
  blindIndex(domain: string, value: string): Buffer {
    return this.hmac(`index:${domain}`, value.trim().toLowerCase());
  }

  /** One-way hash of an IP or user agent, for correlation without retention. */
  fingerprint(value: string): Buffer {
    return this.hmac('fingerprint', value);
  }

  // --- Recovery codes ------------------------------------------------------

  generateRecoveryCodes(count = 10): { plain: string[]; hashed: string[] } {
    const plain = Array.from({ length: count }, () =>
      randomBytes(8)
        .toString('hex')
        .replace(/(.{4})(?=.)/g, '$1-'),
    );
    const hashed = plain.map((code) => this.hmac('recovery', code).toString('base64'));
    return { plain, hashed };
  }

  /** Constant-time membership test against the stored recovery hashes. */
  matchRecoveryCode(storedHashes: readonly string[], presented: string): number {
    const candidate = this.hmac('recovery', presented.trim());
    let matchedIndex = -1;

    // Scan every entry regardless of an early match, so the time taken does
    // not reveal which code was used.
    storedHashes.forEach((stored, index) => {
      const storedBuffer = Buffer.from(stored, 'base64');
      if (
        storedBuffer.length === candidate.length &&
        timingSafeEqual(storedBuffer, candidate) &&
        matchedIndex === -1
      ) {
        matchedIndex = index;
      }
    });

    return matchedIndex;
  }

  // --- Internals -----------------------------------------------------------

  private hmac(domain: string, value: string): Buffer {
    return createHmac('sha256', this.pepper).update(`${domain}\u0000${value}`).digest();
  }
}

/** Argon2id hash of a random throwaway value, fixed at build time. */
const DUMMY_HASH =
  '$argon2id$v=19$m=65536,t=3,p=1$c29tZXNhbHR2YWx1ZXh4$0JxDY3VlyC0A4hSaHcFvOZ3Uc4ggDBmEnC5qL3zVbOk';

/** Compare two buffers in constant time, tolerating length mismatch safely. */
export function buffersMatch(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
