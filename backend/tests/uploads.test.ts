import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanFilename } from '../src/api/routes/uploads.js';
import { uploads, users, workspaceMembers } from '../src/db/schema.js';
import { createTestApp, devLogin, type TestContext } from './helpers.js';

describe('uploaded files', () => {
  let ctx: TestContext;
  let ama: string;
  let kofi: string;
  let ws: string;

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const upload = (token: string, filename: string, body: Buffer | string) =>
    ctx.app.inject({
      method: 'POST',
      url: `/v1/workspaces/${ws}/uploads`,
      headers: {
        ...auth(token),
        'content-type': 'application/octet-stream',
        'x-filename': encodeURIComponent(filename),
      },
      payload: Buffer.isBuffer(body) ? body : Buffer.from(body),
    });
  const list = async (token: string) =>
    (
      await ctx.app.inject({
        method: 'GET',
        url: `/v1/workspaces/${ws}/uploads`,
        headers: auth(token),
      })
    ).json().data as { id: string; filename: string; status: string; error: string | null }[];
  const search = async (token: string, query: string) =>
    (
      await ctx.app.inject({
        method: 'POST',
        url: `/v1/workspaces/${ws}/search`,
        headers: auth(token),
        payload: { query, mode: 'keyword' },
      })
    ).json().data as { title: string; url: string | null }[];
  async function waitUntilSettled(token: string) {
    for (let i = 0; i < 300; i++) {
      const rows = await list(token);
      if (rows.length && rows.every((r) => r.status !== 'processing')) return rows;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('uploads never finished processing');
  }

  beforeAll(async () => {
    ctx = await createTestApp();
    ama = (await devLogin(ctx.app, 'ama@example.com')).accessToken;
    kofi = (await devLogin(ctx.app, 'kofi@example.com')).accessToken;
    ws = (await ctx.app.inject({ method: 'GET', url: '/v1/me', headers: auth(ama) })).json()
      .workspaces[0].id;
    const [k] = await ctx.database.db
      .select()
      .from(users)
      .where(eq(users.email, 'kofi@example.com'));
    await ctx.database.db
      .insert(workspaceMembers)
      .values({ workspaceId: ws, userId: k!.id, role: 'member' });
  }, 60_000);
  afterAll(() => ctx.close());

  it('cleans file names', () => {
    expect(cleanFilename(encodeURIComponent('../../etc/Q3 report.pdf'))).toBe('Q3 report.pdf');
    expect(cleanFilename('C:\\Users\\me\\notes.md')).toBe('notes.md');
    expect(cleanFilename('a\u0000b.txt')).toBe('ab.txt');
  });

  it('refuses unsupported or empty files', async () => {
    const exe = await upload(ama, 'virus.exe', 'MZ');
    expect(exe.statusCode).toBe(400);
    expect(exe.json().error.message).toMatch(/PDF, Word/);
    expect((await upload(ama, 'empty.txt', '')).statusCode).toBe(400);
  });

  it('reads, indexes and keeps uploads private to the uploader', async () => {
    const res = await upload(
      ama,
      'Harbor rollout notes.md',
      '# Harbor rollout\n\nThe route optimizer ships to Harbor on 14 March after the pilot.',
    );
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ filename: 'Harbor rollout notes.md', status: 'processing' });

    const rows = await waitUntilSettled(ama);
    expect(rows[0]).toMatchObject({ status: 'ready', error: null });

    // The file itself is gone once read; only the text is kept.
    const [stored] = await ctx.database.db.select().from(uploads);
    expect(stored!.content).toBeNull();
    expect(stored!.text).toContain('route optimizer');

    const hits = await search(ama, 'route optimizer Harbor');
    expect(hits[0]).toMatchObject({ title: 'Harbor rollout notes.md', url: null });
    expect(await search(kofi, 'route optimizer Harbor')).toHaveLength(0);
    expect(await list(kofi)).toEqual([]);
  });

  it('shares uploads with the workspace when the connection is shared', async () => {
    const conns = (
      await ctx.app.inject({
        method: 'GET',
        url: `/v1/workspaces/${ws}/connections`,
        headers: auth(ama),
      })
    ).json().data as { id: string; provider: string; displayName: string }[];
    const mine = conns.find((c) => c.provider === 'upload')!;
    expect(mine.displayName).toBe('Uploaded files');
    const patch = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/workspaces/${ws}/connections/${mine.id}`,
      headers: auth(ama),
      payload: { visibility: 'workspace' },
    });
    expect(patch.statusCode).toBe(200);
    for (let i = 0; i < 300; i++) {
      if ((await search(kofi, 'route optimizer Harbor')).length) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect((await search(kofi, 'route optimizer Harbor'))[0]?.title).toBe(
      'Harbor rollout notes.md',
    );
  });

  it('keeps an unreadable file findable by its name', async () => {
    await upload(ama, 'Broken scan.pdf', Buffer.from('%PDF-1.4 not really a pdf'));
    const rows = await waitUntilSettled(ama);
    const broken = rows.find((r) => r.filename === 'Broken scan.pdf')!;
    expect(broken.status).toBe('unreadable');
    expect(broken.error).toBeTruthy();
    expect((await search(ama, 'Broken scan'))[0]?.title).toBe('Broken scan.pdf');
  }, 60_000);

  it('deletes an upload and removes it from search', async () => {
    const target = (await list(ama)).find((r) => r.filename === 'Harbor rollout notes.md')!;
    const other = await ctx.app.inject({
      method: 'DELETE',
      url: `/v1/workspaces/${ws}/uploads/${target.id}`,
      headers: auth(kofi),
    });
    expect(other.statusCode).toBe(404); // not Kofi's file
    const del = await ctx.app.inject({
      method: 'DELETE',
      url: `/v1/workspaces/${ws}/uploads/${target.id}`,
      headers: auth(ama),
    });
    expect(del.statusCode).toBe(204);
    expect(await search(ama, 'route optimizer Harbor')).toHaveLength(0);
  });
});
