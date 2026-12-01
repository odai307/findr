import { createHash } from 'node:crypto';
import type { SyncContext } from '../types.js';
import { ConnectorAuthError } from '../types.js';

/**
 * Google OAuth for connecting Drive and Gmail (not sign-in, which only needs basic scopes).
 * Uses the same OAuth client as Google sign-in. `access_type=offline` + `prompt=consent` makes
 * Google return a refresh token, so Findr keeps access without asking again.
 */

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';

export interface GoogleCredentials extends Record<string, unknown> {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  email: string;
}

export interface GoogleClient {
  clientId: string;
  clientSecret: string;
  fetchImpl?: typeof fetch;
}

export function pkceChallenge(verifier: string) {
  return createHash('sha256').update(verifier).digest('base64url');
}

export function googleAuthorizeUrl(
  client: GoogleClient,
  opts: {
    redirectUri: string;
    scopes: string[];
    state: string;
    codeVerifier: string;
    loginHint?: string;
  },
) {
  const url = new URL(GOOGLE_AUTH_URL);
  url.search = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    scope: ['openid', 'email', ...opts.scopes].join(' '),
    state: opts.state,
    code_challenge: pkceChallenge(opts.codeVerifier),
    code_challenge_method: 'S256',
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    ...(opts.loginHint && { login_hint: opts.loginHint }),
  }).toString();
  return url.toString();
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope?: string;
}

async function tokenRequest(
  client: GoogleClient,
  body: Record<string, string>,
): Promise<TokenResponse> {
  const res = await (client.fetchImpl ?? fetch)(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      ...body,
    }),
  });
  const json = (await res.json().catch(() => ({}))) as TokenResponse & { error?: string };
  if (!res.ok) {
    // invalid_grant = the user revoked access, or the refresh token expired.
    if (json.error === 'invalid_grant') throw new ConnectorAuthError('Google access was revoked');
    throw new Error(`Google token request failed: ${json.error ?? res.status}`);
  }
  return json;
}

/** Exchanges the code from the consent screen for tokens, and finds out which account it is. */
export async function exchangeGoogleCode(
  client: GoogleClient,
  opts: { code: string; codeVerifier: string; redirectUri: string; requiredScopes: string[] },
): Promise<GoogleCredentials & { sub: string; name: string }> {
  const tokens = await tokenRequest(client, {
    grant_type: 'authorization_code',
    code: opts.code,
    code_verifier: opts.codeVerifier,
    redirect_uri: opts.redirectUri,
  });
  if (!tokens.refresh_token)
    throw new Error('Google did not return a refresh token. Try connecting again.');
  const granted = new Set((tokens.scope ?? '').split(' '));
  const missing = opts.requiredScopes.filter((s) => !granted.has(s));
  if (missing.length) {
    throw new Error(
      'Findr needs read access to continue. Connect again and allow every permission on the Google screen.',
    );
  }
  const res = await (client.fetchImpl ?? fetch)(USERINFO_URL, {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  const me = (await res.json()) as { sub: string; email: string; name?: string };
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: Date.now() + tokens.expires_in * 1000,
    email: me.email.toLowerCase(),
    sub: me.sub,
    name: me.name ?? me.email,
  };
}

/**
 * Auth for a Google connector during a sync: a valid access token (refreshed a minute before
 * it expires, or after a 401), saved back encrypted so the next sync reuses it.
 */
export function googleSession(client: GoogleClient, ctx: SyncContext) {
  const creds = () => {
    const c = ctx.credentials as GoogleCredentials | null;
    if (!c?.refreshToken) throw new ConnectorAuthError('This connection has no Google credentials');
    return c;
  };
  let refreshing: Promise<void> | null = null;
  const refresh = () =>
    (refreshing ??= (async () => {
      try {
        const current = creds();
        const t = await tokenRequest(client, {
          grant_type: 'refresh_token',
          refresh_token: current.refreshToken,
        });
        await ctx.saveCredentials({
          ...current,
          accessToken: t.access_token,
          expiresAt: Date.now() + t.expires_in * 1000,
          ...(t.refresh_token && { refreshToken: t.refresh_token }),
        });
      } finally {
        refreshing = null;
      }
    })());

  return {
    async auth(): Promise<Record<string, string>> {
      if (creds().expiresAt - Date.now() < 60_000) await refresh();
      return { Authorization: `Bearer ${creds().accessToken}` };
    },
    async onUnauthorized() {
      await refresh();
      return true;
    },
  };
}
