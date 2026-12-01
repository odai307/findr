import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Envelope encryption for connection credentials (design §11.3).
 *
 * Each secret gets its own random 256-bit data key; the data is encrypted with it (AES-256-GCM),
 * and the data key is itself encrypted with the master key from CREDENTIALS_KEY. Stored together:
 * { v, iv, tag, ek, eiv, etag, ct }. Rotating the master key only means re-encrypting the small
 * data keys, and a database leak alone reveals nothing.
 */

interface Envelope {
  v: 1;
  /** Encrypted data key + its IV and auth tag. */
  ek: string;
  eiv: string;
  etag: string;
  /** Encrypted payload + its IV and auth tag. */
  ct: string;
  iv: string;
  tag: string;
}

function masterKey(keyB64: string): Buffer {
  const key = Buffer.from(keyB64, 'base64');
  if (key.length !== 32) throw new Error('CREDENTIALS_KEY must be 32 bytes, base64-encoded');
  return key;
}

function seal(key: Buffer, plain: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { ct, iv, tag: cipher.getAuthTag() };
}

function open(key: Buffer, ct: Buffer, iv: Buffer, tag: Buffer) {
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

export function encryptSecret(masterKeyB64: string, value: unknown): string {
  const dataKey = randomBytes(32);
  const payload = seal(dataKey, Buffer.from(JSON.stringify(value), 'utf8'));
  const wrapped = seal(masterKey(masterKeyB64), dataKey);
  const envelope: Envelope = {
    v: 1,
    ek: wrapped.ct.toString('base64'),
    eiv: wrapped.iv.toString('base64'),
    etag: wrapped.tag.toString('base64'),
    ct: payload.ct.toString('base64'),
    iv: payload.iv.toString('base64'),
    tag: payload.tag.toString('base64'),
  };
  return Buffer.from(JSON.stringify(envelope)).toString('base64');
}

export function decryptSecret<T>(masterKeyB64: string, sealed: string): T {
  const e = JSON.parse(Buffer.from(sealed, 'base64').toString('utf8')) as Envelope;
  const b = (s: string) => Buffer.from(s, 'base64');
  const dataKey = open(masterKey(masterKeyB64), b(e.ek), b(e.eiv), b(e.etag));
  return JSON.parse(open(dataKey, b(e.ct), b(e.iv), b(e.tag)).toString('utf8')) as T;
}

/** A fresh master key for .env (`pnpm --filter backend gen:keys` prints one). */
export function generateMasterKey(): string {
  return randomBytes(32).toString('base64');
}
