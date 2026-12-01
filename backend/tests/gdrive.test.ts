import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connections, documentAcl, documents } from '../src/db/schema.js';
import { generateMasterKey } from '../src/shared/secrets.js';
import { fakeGoogle } from './fake-google.js';
import { createTestApp, devLogin, type TestContext } from './helpers.js';

describe('Google Drive: connect, sync, update, refresh, revoke', () => {
  let ctx: TestContext;
  let token: string;
  let ws: string;
  let connectionId: string;
  const google = fakeGoogle();
  const as = () => ({ authorization: `Bearer ${token}` });

  async function waitForSync(minRuns = 1) {
    for (let i = 0; i < 600; i++) {
      const c = (
        await ctx.app.inject({
          method: 'GET',
          url: `/v1/workspaces/${ws}/connections/${connectionId}`,
          headers: as(),
        })
      ).json();
      if (c.lastRun && c.lastRun.status !== 'running' && c.status !== 'syncing') {
        const runs = (
          await ctx.app.inject({
            method: 'GET',
            url: `/v1/workspaces/${ws}/connections/${connectionId}/sync-runs`,
            headers: as(),
          })
        ).json().data;
        if (runs.length >= minRuns) return c;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('sync did not finish');
  }
  const search = async (query: string) =>
    (
      await ctx.app.inject({
        method: 'POST',
        url: `/v1/workspaces/${ws}/search`,
        headers: as(),
        payload: { query },
      })
    ).json().data as { title: string }[];

  beforeAll(async () => {
    google.state.files.set('doc1', {
      id: 'doc1',
      name: 'Harbor contract notes',
      mimeType: 'application/vnd.google-apps.document',
      content: 'The Harbor contract renews on May 1 with a 3-year term.',
      version: 1,
      shareWith: ['kofi@example.com'],
    });
    google.state.files.set('sheet1', {
      id: 'sheet1',
      name: 'Hiring budget',
      mimeType: 'application/vnd.google-apps.spreadsheet',
      content: 'Role,Budget\nBackend engineer,90000',
      version: 3,
    });
    google.state.files.set('txt1', {
      id: 'txt1',
      name: 'notes.txt',
      mimeType: 'text/plain',
      content: 'Zebra crossing install plan',
      version: 1,
    });
    google.state.files.set('img1', {
      id: 'img1',
      name: 'logo.png',
      mimeType: 'image/png',
      content: 'png',
      version: 1,
    });

    ctx = await createTestApp(
      {
        GOOGLE_CLIENT_ID: 'client-id',
        GOOGLE_CLIENT_SECRET: 'client-secret',
        CREDENTIALS_KEY: generateMasterKey(),
      },
      { fetchImpl: google.fetchImpl },
    );
    token = (await devLogin(ctx.app, 'ama@example.com')).accessToken;
    ws = (await ctx.app.inject({ method: 'GET', url: '/v1/me', headers: as() })).json()
      .workspaces[0].id;
  }, 180_000);
  afterAll(() => ctx.close());

  it('lists Google Drive as ready to connect, with the redirect URI to register', async () => {
    const res = await ctx.app.inject({
      method: 'GET',
      url: `/v1/workspaces/${ws}/integrations`,
      headers: as(),
    });
    const drive = res.json().data.find((i: { provider: string }) => i.provider === 'gdrive');
    expect(drive).toMatchObject({
      method: 'oauth',
      setupNeeded: null,
      redirectUri: 'http://localhost:5173/v1/oauth/google/callback',
    });
  });

  it('rejects a callback without the matching browser cookie', async () => {
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/v1/oauth/google/callback?code=x&state=forged',
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toMatch(/\/connections\?error=/);
  });

  it('connects through Google and indexes readable files with their sharing', async () => {
    const auth = await ctx.app.inject({
      method: 'POST',
      url: `/v1/workspaces/${ws}/connections/gdrive/authorize`,
      headers: as(),
    });
    const url = new URL(auth.json().authorizeUrl);
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('scope')).toContain('drive.readonly');
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    const cookie = /findr_connect=([^;]+)/.exec(String(auth.headers['set-cookie']))![1]!;

    const cb = await ctx.app.inject({
      method: 'GET',
      url: `/v1/oauth/google/callback?code=auth-code&state=${url.searchParams.get('state')}`,
      cookies: { findr_connect: cookie },
    });
    expect(cb.headers.location).toBe('http://localhost:5173/connections?connected=gdrive');

    const [conn] = await ctx.database.db
      .select()
      .from(connections)
      .where(eq(connections.provider, 'gdrive'));
    connectionId = conn!.id;
    expect(conn).toMatchObject({
      displayName: 'Google Drive (ama@example.com)',
      visibility: 'personal',
    });
    expect(conn!.encryptedCredentials).not.toContain('refresh-1');

    const done = await waitForSync();
    expect(done.status).toBe('active');
    expect(done.documentCount).toBe(3); // the PNG is skipped
    expect((await search('Harbor contract renewal')).map((h) => h.title)).toContain(
      'Harbor contract notes',
    );
    expect((await search('backend engineer budget')).map((h) => h.title)).toContain(
      'Hiring budget',
    );

    const [d] = await ctx.database.db
      .select()
      .from(documents)
      .where(eq(documents.externalId, 'doc1'));
    expect(d!.url).toBe('https://docs.google.com/d/doc1');
  });

  it('shares a document with exactly the people it is shared with in Drive (not "anyone")', async () => {
    const [d] = await ctx.database.db
      .select()
      .from(documents)
      .where(eq(documents.externalId, 'doc1'));
    const principals = (
      await ctx.database.db.select().from(documentAcl).where(eq(documentAcl.documentId, d!.id))
    ).map((r) => r.principal);
    expect(principals).toContain('email:kofi@example.com');
    expect(principals).toContain('email:ama@example.com');
    expect(principals.some((p) => p.startsWith('workspace:'))).toBe(false);
  });

  it('applies changes incrementally: edits, deletions; unchanged files are not downloaded', async () => {
    const before = google.state.downloads;
    google.state.files.get('txt1')!.content =
      'Zebra crossing install plan, now with traffic lights';
    google.state.files.get('txt1')!.version = 2;
    google.state.changes.push({ fileId: 'txt1' }, { fileId: 'sheet1' });
    google.state.files.delete('doc1');
    google.state.changes.push({ fileId: 'doc1', removed: true });

    await ctx.app.inject({
      method: 'POST',
      url: `/v1/workspaces/${ws}/connections/${connectionId}/sync`,
      headers: as(),
      payload: { kind: 'incremental' },
    });
    const done = await waitForSync(2);
    expect(done.lastRun).toMatchObject({
      kind: 'incremental',
      status: 'succeeded',
      itemsDeleted: 1,
    });
    expect(google.state.downloads - before).toBe(1); // only the edited file; the sheet is unchanged
    expect((await search('traffic lights')).map((h) => h.title)).toContain('notes.txt');
    expect((await search('Harbor contract renewal')).map((h) => h.title)).not.toContain(
      'Harbor contract notes',
    );
  });

  it('refreshes an expired access token and keeps going', async () => {
    google.state.tokenExpired = true;
    google.state.changes.push({ fileId: 'txt1' });
    await ctx.app.inject({
      method: 'POST',
      url: `/v1/workspaces/${ws}/connections/${connectionId}/sync`,
      headers: as(),
      payload: { kind: 'incremental' },
    });
    const done = await waitForSync(3);
    expect(done.status).toBe('active');
    expect(google.state.refreshes).toBe(1);
  });

  it('marks the connection for reconnecting when Google access is revoked', async () => {
    google.state.tokenExpired = true;
    google.state.revoked = true;
    await ctx.app.inject({
      method: 'POST',
      url: `/v1/workspaces/${ws}/connections/${connectionId}/sync`,
      headers: as(),
      payload: { kind: 'incremental' },
    });
    const done = await waitForSync(4);
    expect(done.status).toBe('revoked');
    expect(done.errorMessage).toMatch(/Reconnect/);
  });
});
