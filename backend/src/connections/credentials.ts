import { eq } from 'drizzle-orm';
import type { Credentials } from '../connectors/types.js';
import type { Db } from '../db/client.js';
import { connections } from '../db/schema.js';
import { AppError } from '../shared/errors.js';
import { decryptSecret, encryptSecret } from '../shared/secrets.js';

/**
 * Connection credentials are stored encrypted (envelope encryption, design §11.3) and only
 * decrypted in memory while a sync or a connect flow needs them. They are never logged.
 */

export function requireKey(key: string | undefined): string {
  if (!key) {
    throw new AppError(
      'CONFLICT',
      'CREDENTIALS_KEY is not set on the server, so app accounts cannot be connected. Run `pnpm --filter backend gen:keys` and add it to backend/.env.',
    );
  }
  return key;
}

export async function saveCredentials(
  db: Db,
  key: string,
  connectionId: string,
  credentials: Credentials,
) {
  await db
    .update(connections)
    .set({ encryptedCredentials: encryptSecret(key, credentials) })
    .where(eq(connections.id, connectionId));
}

export function openCredentials(
  key: string | undefined,
  sealed: string | null,
): Credentials | null {
  if (!sealed) return null;
  return decryptSecret<Credentials>(requireKey(key), sealed);
}
