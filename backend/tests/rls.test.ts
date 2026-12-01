import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withSearchScope } from '../src/db/scope.js';
import { connectDemoAndWait, createTestApp, devLogin, type TestContext } from './helpers.js';

const count = async (db: TestContext['database']['db'], table: 'chunks' | 'documents') => {
  const r = await db.execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)}`,
  );
  const rows = Array.isArray(r) ? r : (r as unknown as { rows: { n: number }[] }).rows;
  return Number(rows[0]!.n);
};

describe('row-level security for search (S5)', () => {
  let ctx: TestContext;
  let workspaceId: string;
  let userId: string;
  let otherWorkspace: string;

  beforeAll(async () => {
    ctx = await createTestApp();
    const ama = await devLogin(ctx.app, 'ama@example.com');
    ({ workspaceId } = await connectDemoAndWait(ctx.app, ama.accessToken));
    const me = await ctx.app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${ama.accessToken}` },
    });
    userId = me.json().user.id;
    const kofi = await devLogin(ctx.app, 'kofi@example.com');
    otherWorkspace = (
      await ctx.app.inject({
        method: 'GET',
        url: '/v1/me',
        headers: { authorization: `Bearer ${kofi.accessToken}` },
      })
    ).json().workspaces[0].id;
  }, 120_000);
  afterAll(() => ctx.close());

  it('even an unfiltered query only sees the scoped workspace and principals', async () => {
    const db = ctx.database.db;
    const all = await count(db, 'chunks');
    expect(all).toBeGreaterThan(0);

    const principals = [`user:${userId}`, `workspace:${workspaceId}`];
    const own = await withSearchScope(db, { workspaceId, principals }, (tx) => count(tx, 'chunks'));
    expect(own).toBeGreaterThan(0);

    // Another workspace (even with the right principals) sees nothing.
    expect(
      await withSearchScope(db, { workspaceId: otherWorkspace, principals }, (tx) =>
        count(tx, 'chunks'),
      ),
    ).toBe(0);
    expect(
      await withSearchScope(db, { workspaceId: otherWorkspace, principals }, (tx) =>
        count(tx, 'documents'),
      ),
    ).toBe(0);
    // The right workspace with principals that match no ACL sees no chunks.
    expect(
      await withSearchScope(db, { workspaceId, principals: ['user:nobody'] }, (tx) =>
        count(tx, 'chunks'),
      ),
    ).toBe(0);
  });

  it('the search role cannot read other tables, and the setting ends with the transaction', async () => {
    const db = ctx.database.db;
    const err = await withSearchScope(db, { workspaceId, principals: [] }, (tx) =>
      tx.execute(sql`SELECT * FROM users`),
    ).catch((e: Error & { cause?: Error }) => e);
    expect(String((err as Error & { cause?: Error }).cause?.message)).toMatch(/permission denied/);
    // Back outside: the normal role sees everything again.
    expect(await count(db, 'chunks')).toBeGreaterThan(0);
    const r = await db.execute<{ r: string }>(sql`SELECT current_user AS r`);
    const rows = Array.isArray(r) ? r : (r as unknown as { rows: { r: string }[] }).rows;
    expect(rows[0]!.r).not.toBe('findr_search');
  });
});
