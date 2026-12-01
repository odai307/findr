import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Password hashing with argon2id, using Node's built-in implementation (no native add-on).
 * Parameters follow OWASP's minimum: 19 MiB memory, 2 passes, parallelism 1 (design §11.1).
 * Stored in the standard PHC format: $argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>.
 */

const PARAMS = { memory: 19_456, passes: 2, parallelism: 1, tagLength: 32 };

function derive(password: string, salt: Buffer, p = PARAMS): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    argon2('argon2id', { message: password, nonce: salt, ...p }, (err, key) =>
      err ? reject(err) : resolve(key),
    ),
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await derive(password, salt);
  const b64 = (b: Buffer) => b.toString('base64').replace(/=+$/, '');
  return `$argon2id$v=19$m=${PARAMS.memory},t=${PARAMS.passes},p=${PARAMS.parallelism}$${b64(salt)}$${b64(hash)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const m = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([^$]+)\$([^$]+)$/.exec(stored);
  if (!m) return false;
  const expected = Buffer.from(m[5]!, 'base64');
  const actual = await derive(password, Buffer.from(m[4]!, 'base64'), {
    memory: Number(m[1]),
    passes: Number(m[2]),
    parallelism: Number(m[3]),
    tagLength: expected.length,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** A hash to compare against when the account doesn't exist, so timing doesn't reveal that. */
let dummy: Promise<string> | null = null;
export function dummyHash() {
  return (dummy ??= hashPassword('not-a-real-password-just-for-timing'));
}

/** Very common passwords (a tiny subset of breached-password lists), always rejected. */
const COMMON = new Set([
  '1234567890',
  '12345678910',
  'password123',
  'password1234',
  'qwertyuiop',
  'iloveyou123',
  'abcdefghij',
  '1q2w3e4r5t',
  'qwerty12345',
  'passw0rd123',
  'letmein1234',
  'welcome1234',
  '0987654321',
  'aaaaaaaaaa',
]);

/** Returns why a password is too weak, or null if it's acceptable. */
export function passwordProblem(password: string, email?: string): string | null {
  if (password.length < 10) return 'Use at least 10 characters.';
  if (password.length > 200) return 'Use at most 200 characters.';
  if (COMMON.has(password.toLowerCase()))
    return 'That password is too common. Pick something less guessable.';
  if (/^(.)\1+$/.test(password)) return 'That password is too easy to guess.';
  if (
    email &&
    password.toLowerCase().includes(email.split('@')[0]!.toLowerCase()) &&
    email.split('@')[0]!.length >= 4
  ) {
    return "Don't include your email name in the password.";
  }
  return null;
}
