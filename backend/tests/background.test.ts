import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connections, documents, invites, syncRuns } from '../src/db/schema.js';
import { dueConnections, runCleanup } from '../src/ingestion/background.js';
import { indexDocument } from '../src/ingestion/indexer.js';
import { countingEmbedder, createFixture, doc, type Fixture } from './ingestion-helpers.js';

describe('background jobs', () => {
  let fx: Fixture;
  beforeEach(async () => {
    fx = await createFixture();
  });
  afterEach(() => fx.database.close());

  const setConn = (values: Partial<typeof connections.$inferInsert>) =>
    fx.database.db.update(connections).set(values).where(eq(connections.id, fx.connectionId));

  it('finds connections that are due for a scheduled sync', async () => {
    const tenMin = 10 * 60_000;
    expect(await dueConnections(fx.database.db, tenMin)).toEqual([fx.connectionId]); // never synced
    await setConn({ lastFullSyncAt: new Date() });
    expect(await dueConnections(fx.database.db, tenMin)).toEqual([]);
    await setConn({
      lastFullSyncAt: new Date(Date.now() - 2 * 3_600_000),
      lastIncrementalSyncAt: new Date(Date.now() - 30 * 60_000),
    });
    expect(await dueConnections(fx.database.db, tenMin)).toEqual([fx.connectionId]);
    await setConn({ status: 'paused' });
    expect(await dueConnections(fx.database.db, tenMin)).toEqual([]);
    await setConn({ status: 'revoked' });
    expect(await dueConnections(fx.database.db, tenMin)).toEqual([]);
    await setConn({ status: 'active', lockExpiresAt: new Date(Date.now() + 60_000) });
    expect(await dueConnections(fx.database.db, tenMin)).toEqual([]);
  });

  it('cleans up old deleted documents, invites and sync history', async () => {
    const { embedder } = countingEmbedder();
    const target = { connectionId: fx.connectionId, workspaceId: fx.workspaceId, provider: 'test' };
    await indexDocument(fx.database.db, embedder, target, doc('old', 'Deleted long ago'));
    await indexDocument(fx.database.db, embedder, target, doc('recent', 'Deleted just now'));
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
    await fx.database.db
      .update(documents)
      .set({ deletedAt: twoDaysAgo })
      .where(eq(documents.externalId, 'old'));
    await fx.database.db
      .update(documents)
      .set({ deletedAt: new Date() })
      .where(eq(documents.externalId, 'recent'));

    await fx.database.db.insert(invites).values({
      workspaceId: fx.workspaceId,
      email: 'x@example.com',
      role: 'member',
      tokenHash: 'h',
      expiresAt: new Date(Date.now() - 10 * 86_400_000),
    });
    await fx.database.db.insert(syncRuns).values(
      Array.from({ length: 55 }, (_, i) => ({
        connectionId: fx.connectionId,
        kind: 'incremental' as const,
        status: 'succeeded' as const,
        startedAt: new Date(Date.now() - i * 60_000),
      })),
    );

    const r = await runCleanup(fx.database.db);
    expect(r).toEqual({ documents: 1, invites: 1, emailTokens: 0, syncRuns: 5 });
    const left = await fx.database.db.select({ ext: documents.externalId }).from(documents);
    expect(left.map((d) => d.ext)).toEqual(['recent']);
  });
});
