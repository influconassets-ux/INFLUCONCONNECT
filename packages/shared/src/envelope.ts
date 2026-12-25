import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * The envelope format for secrets at rest.
 *
 * Lives here, not in the API, because two processes read these envelopes —
 * the API writes a channel's access token, and the worker decrypts it to
 * send. A second implementation of a ciphertext format is how the two drift
 * until one of them cannot read what the other wrote, and the first symptom
 * is a business's channel silently failing to send.
 *
 * Construction: AES-256-GCM.
 *
 *  - A fresh 96-bit nonce per encryption, from the CSPRNG. GCM nonce reuse
 *    under one key leaks the keystream, so a nonce is never derived,
 *    counted or cached.
 *  - The 128-bit tag is verified on decrypt, so tampered ciphertext fails
 *    loudly rather than decrypting to garbage.
 *  - Additional authenticated data binds the ciphertext to its purpose and
 *    its owning row, so a secret lifted from one row and pasted into another
 *    will not decrypt. The database cannot be used to move secrets between
 *    tenants.
 *  - The key id travels with the ciphertext, so rotation is additive and old
 *    ciphertext stays readable while a re-wrap runs.
 *
 * Serialised form:  v1.<keyId>.<nonce>.<tag>.<ciphertext>, base64url.
 */

export const ENVELOPE_VERSION = 'v1';
export const ENVELOPE_KEY_BYTES = 32;

const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export interface EncryptionAad {
  /** What this secret is, e.g. 'channel.credentials'. */
  readonly purpose: string;
  /** The row that owns it. Binds ciphertext to its location. */
  readonly recordId: string;
}

/**
 * AAD is the key id plus a canonical, unambiguous encoding of the context.
 * Length prefixes prevent the classic boundary confusion where ("ab", "c")
 * and ("a", "bc") would otherwise produce identical bytes.
 */
function encodeAad(keyId: string, aad: EncryptionAad): Buffer {
  const parts = [ENVELOPE_VERSION, keyId, aad.purpose, aad.recordId];
  return Buffer.from(parts.map((part) => `${String(part.length)}:${part}`).join('|'), 'utf8');
}

export function sealEnvelope(
  plaintext: string,
  key: Buffer,
  keyId: string,
  aad: EncryptionAad,
): string {
  if (key.length !== ENVELOPE_KEY_BYTES) {
    throw new Error(`Encryption key must be exactly ${String(ENVELOPE_KEY_BYTES)} bytes`);
  }

  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(encodeAad(keyId, aad));

  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);

  return [
    ENVELOPE_VERSION,
    keyId,
    nonce.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    ciphertext.toString('base64url'),
  ].join('.');
}

/**
 * Open an envelope.
 *
 * Throws on any failure — unknown version, unknown key, tampered tag or
 * mismatched AAD. No error message here contains ciphertext or key material,
 * so they are all safe to log.
 */
export function openEnvelope(
  envelope: string,
  keys: ReadonlyMap<string, Buffer>,
  aad: EncryptionAad,
): string {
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

  if (version !== ENVELOPE_VERSION) {
    throw new Error(`Unsupported ciphertext version "${version}"`);
  }

  const key = keys.get(keyId);
  if (!key) {
    throw new Error(`Ciphertext references unknown key id "${keyId}"`);
  }

  const nonce = Buffer.from(nonceB64, 'base64url');
  const tag = Buffer.from(tagB64, 'base64url');
  if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) {
    throw new Error('Malformed ciphertext envelope');
  }

  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(encodeAad(keyId, aad));
  decipher.setAuthTag(tag);

  try {
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertextB64, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    // GCM tag mismatch: tampering, or an AAD that does not match — a secret
    // being read from the wrong row, for instance.
    throw new Error('Ciphertext failed authentication');
  }
}

/** The key id an envelope was sealed with, without decrypting it. */
export function envelopeKeyId(envelope: string): string | null {
  return envelope.split('.')[1] ?? null;
}
