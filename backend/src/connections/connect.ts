import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { connections } from '../db/schema.js';
import { recordAudit } from '../shared/audit.js';
import { randomToken } from '../shared/crypto.js';
import { AppError } from '../shared/errors.js';
import { decryptSecret, encryptSecret } from '../shared/secrets.js';
import { getWorkspaceForUser } from '../workspaces/service.js';

/**
 * Connecting real apps. Two ways in:
 * - OAuth (Google Drive, Gmail): Findr sends the user to Google's consent screen and gets tokens
 *   back on /v1/oauth/google/callback.
 * - Token (Slack, Notion, GitHub): the user pastes a token from the app's settings; Findr checks
 *   it with the app before saving. Simpler to set up for local use, and nothing public is needed.
 * Either way the credentials are stored encrypted, and a first full sync starts.
 */

export type ProviderId = 'demo' | 'upload' | 'gdrive' | 'gmail' | 'slack' | 'notion' | 'github';

export interface NewConnection {
  workspaceId: string;
  userId: string;
  provider: ProviderId;
  externalAccountId: string;
  displayName: string;
  visibility: 'personal' | 'workspace';
  credentials: Record<string, unknown>;
}

/**
 * Saves a newly connected account. Reconnecting the same account replaces its credentials and
 * reactivates it (e.g. after access was revoked). Someone else's connection of the same account
 * can't be taken over.
 */
export async function saveConnection(db: Db, key: string, input: NewConnection) {
  await getWorkspaceForUser(db, input.workspaceId, input.userId);
  const encrypted = encryptSecret(key, input.credentials);
  const [existing] = await db
    .select()
    .from(connections)
    .where(
      and(
        eq(connections.workspaceId, input.workspaceId),
        eq(connections.provider, input.provider),
        eq(connections.externalAccountId, input.externalAccountId),
      ),
    );
  if (existing && existing.ownerUserId !== input.userId) {
    throw new AppError('CONFLICT', 'Someone in this workspace already connected that account.');
  }
  let id: string;
  if (existing) {
    await db
      .update(connections)
      .set({
        encryptedCredentials: encrypted,
        status: 'active',
        errorCode: null,
        errorMessage: null,
        lockExpiresAt: null,
        displayName: input.displayName,
      })
      .where(eq(connections.id, existing.id));
    id = existing.id;
  } else {
    const [row] = await db
      .insert(connections)
      .values({
        workspaceId: input.workspaceId,
        ownerUserId: input.userId,
        provider: input.provider,
        visibility: input.visibility,
        externalAccountId: input.externalAccountId,
        displayName: input.displayName,
        encryptedCredentials: encrypted,
      })
      .returning({ id: connections.id });
    id = row!.id;
  }
  await recordAudit(db, {
    action: existing ? 'connection.reconnected' : 'connection.created',
    actorUserId: input.userId,
    workspaceId: input.workspaceId,
    targetType: 'connection',
    targetId: id,
  });
  return { id, reconnected: Boolean(existing) };
}

// --- OAuth state ---------------------------------------------------------------------------
// The `state` sent to the provider is a random nonce; the details live in an encrypted, httpOnly
// cookie bound to this browser. The callback must present both (CSRF / login-swap protection).

export interface OAuthState {
  nonce: string;
  workspaceId: string;
  userId: string;
  provider: ProviderId;
  codeVerifier: string;
  expiresAt: number;
}

export function createOAuthState(
  key: string,
  input: Omit<OAuthState, 'nonce' | 'codeVerifier' | 'expiresAt'>,
) {
  const state: OAuthState = {
    ...input,
    nonce: randomToken(16),
    codeVerifier: randomToken(48),
    expiresAt: Date.now() + 10 * 60_000,
  };
  return { state, cookie: encryptSecret(key, state) };
}

export function readOAuthState(
  key: string,
  cookie: string | undefined,
  nonce: string | undefined,
): OAuthState {
  if (!cookie || !nonce)
    throw new AppError('OAUTH_FAILED', 'The connection attempt expired. Try again.');
  let state: OAuthState;
  try {
    state = decryptSecret<OAuthState>(key, cookie);
  } catch {
    throw new AppError('OAUTH_FAILED', 'The connection attempt is invalid. Try again.');
  }
  if (state.nonce !== nonce || state.expiresAt < Date.now()) {
    throw new AppError('OAUTH_FAILED', 'The connection attempt expired. Try again.');
  }
  return state;
}
