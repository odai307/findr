import { and, eq, isNull, lt, ne, notInArray, or, sql } from 'drizzle-orm';
import type { FastifyBaseLogger as Logger } from 'fastify';
import type { ConnectorRegistry } from '../connectors/registry.js';
import {
  ConnectorAuthError,
  ConnectorRateLimitError,
  ConnectorSetupError,
  type SyncBatch,
  type SyncContext,
} from '../connectors/types.js';
import { openCredentials, saveCredentials } from '../connections/credentials.js';
import type { Db } from '../db/client.js';
import {
  connections,
  groupMemberships,
  syncRuns,
  type Connection,
  type SyncState,
} from '../db/schema.js';
import type { FileExtractor } from './files.js';
import { prepareDocument } from './prepare.js';
import {
  backfillEmbeddings,
  indexDocument,
  softDeleteDocuments,
  type IndexTarget,
} from './indexer.js';
import type { Embedder } from './embedder.js';

export type SyncKind = 'full' | 'incremental';

export interface SyncDeps {
  db: Db;
  embedder: Embedder;
  connectors: ConnectorRegistry;
  log: Logger;
  /** Decrypts connection credentials (CREDENTIALS_KEY). Not needed for the demo connector. */
  credentialsKey?: string;
  /** Converts files (PDF, Word…) to text. Without it, files are searchable by title only. */
  fileExtractor?: FileExtractor;
  /**
   * Documents indexed in parallel within one batch (default 4). Their embedding calls overlap;
   * their transactions are still safe on PGlite, which queues queries behind an open transaction.
   */
  indexConcurrency?: number;
}

export interface SyncOutcome {
  status:
    | 'succeeded'
    | 'skipped_locked'
    | 'skipped_inactive'
    | 'revoked'
    | 'rate_limited'
    | 'setup_needed';
  runId?: string;
  kind?: SyncKind;
}

/** A sync owns its connection for this long; a heartbeat keeps renewing it while it runs. */
const LOCK_TTL_MS = 5 * 60_000;
const HEARTBEAT_MS = 60_000;

/**
 * Database-level lock (no Redis needed): claim the connection only if no other sync holds an
 * unexpired lock. If a worker crashes, its lock simply expires and the next attempt takes over.
 */
async function acquireLock(db: Db, connectionId: string): Promise<Connection | undefined> {
  const [row] = await db
    .update(connections)
    .set({
      status: 'syncing',
      lockExpiresAt: sql`now() + make_interval(secs => ${LOCK_TTL_MS / 1000})`,
    })
    .where(
      and(
        eq(connections.id, connectionId),
        notInArray(connections.status, ['paused', 'revoked']),
        or(isNull(connections.lockExpiresAt), lt(connections.lockExpiresAt, sql`now()`)),
      ),
    )
    .returning();
  return row;
}

async function mapWithConcurrency<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  });
  await Promise.all(workers);
}

/**
 * Runs one sync for a connection. Safe to call twice at once (the second is skipped) and safe to
 * retry after a crash: the cursor is saved only after each batch commits, and indexing is
 * idempotent, so a retry re-processes at most one batch and never loses data.
 */
export async function runSync(
  deps: SyncDeps,
  connectionId: string,
  requestedKind: SyncKind,
  signal: AbortSignal = new AbortController().signal,
): Promise<SyncOutcome> {
  const { db, log } = deps;
  const exists = await db
    .select({ status: connections.status })
    .from(connections)
    .where(eq(connections.id, connectionId))
    .limit(1);
  if (!exists[0] || exists[0].status === 'paused' || exists[0].status === 'revoked') {
    return { status: 'skipped_inactive' };
  }

  const conn = await acquireLock(db, connectionId);
  if (!conn) return { status: 'skipped_locked' };

  const state: SyncState = { ...conn.syncState };
  // An unfinished full sync is always resumed; an incremental sync needs a starting point.
  const kind: SyncKind =
    state.fullCursor !== undefined || state.incremental === undefined ? 'full' : requestedKind;

  const [run] = await db
    .insert(syncRuns)
    .values({ connectionId, kind, status: 'running' })
    .returning({ id: syncRuns.id });
  const runId = run!.id;
  const runLog = log.child({ connectionId, runId, kind });

  const heartbeat = setInterval(() => {
    void db
      .update(connections)
      .set({ lockExpiresAt: sql`now() + make_interval(secs => ${LOCK_TTL_MS / 1000})` })
      .where(eq(connections.id, connectionId))
      .catch((err: unknown) => runLog.warn({ err }, 'Lock heartbeat failed'));
  }, HEARTBEAT_MS);

  let credentials = openCredentials(deps.credentialsKey, conn.encryptedCredentials);
  const ctx: SyncContext = {
    connectionId,
    workspaceId: conn.workspaceId,
    ownerUserId: conn.ownerUserId,
    visibility: conn.visibility,
    signal,
    get credentials() {
      return credentials;
    },
    async saveCredentials(next) {
      credentials = next;
      if (deps.credentialsKey) await saveCredentials(db, deps.credentialsKey, connectionId, next);
    },
  };
  const target: IndexTarget = {
    connectionId,
    workspaceId: conn.workspaceId,
    provider: conn.provider,
  };
  const totals = {
    itemsSeen: 0,
    itemsUpserted: 0,
    itemsUnchanged: 0,
    itemsDeleted: 0,
    chunksEmbedded: 0,
    chunksReused: 0,
  };

  try {
    const connector = deps.connectors(conn.provider);
    let batches: AsyncGenerator<SyncBatch>;
    if (kind === 'full') {
      if (state.fullCursor === undefined) {
        // Fresh full sync: capture the change token first so nothing changed during it is missed.
        state.pendingIncremental = await connector.getIncrementalCursor(ctx);
        await saveState(db, connectionId, state);
      }
      runLog.info({ resuming: state.fullCursor !== undefined }, 'Full sync started');
      batches = connector.fullSync(ctx, state.fullCursor);
    } else {
      runLog.info('Incremental sync started');
      batches = connector.incrementalSync(ctx, state.incremental);
    }

    for await (const batch of batches) {
      signal.throwIfAborted();
      totals.itemsSeen += batch.upserts.length;
      await mapWithConcurrency(batch.upserts, deps.indexConcurrency ?? 4, async (source) => {
        const prepared = await prepareDocument(
          db,
          connectionId,
          source,
          deps.fileExtractor,
          signal,
        );
        if (prepared.skip) {
          totals.itemsUnchanged++;
          return;
        }
        const r = await indexDocument(db, deps.embedder, target, prepared.doc, signal);
        if (r.outcome === 'unchanged') totals.itemsUnchanged++;
        else totals.itemsUpserted++;
        totals.chunksEmbedded += r.chunksEmbedded;
        totals.chunksReused += r.chunksReused;
      });
      totals.itemsDeleted += await softDeleteDocuments(db, connectionId, batch.deletions);

      // Only now that the batch is committed does the cursor move forward.
      if (kind === 'full') state.fullCursor = batch.cursor;
      else state.incremental = batch.cursor;
      await saveState(db, connectionId, state);
      await db.update(syncRuns).set(totals).where(eq(syncRuns.id, runId));
    }

    if (kind === 'full') {
      state.incremental = state.pendingIncremental;
      delete state.fullCursor;
      delete state.pendingIncremental;
    }
    // Group memberships (private channels, teams) decide who sees group-shared documents.
    if (connector.listGroups) {
      const groups = await connector.listGroups(ctx);
      await replaceGroupMemberships(db, conn, groups);
    }
    // Fill in vectors that are missing (outage, quota) or from an older model, a page at a time.
    try {
      for (let round = 0; round < 20; round++) {
        const filled = await backfillEmbeddings(db, deps.embedder, {
          workspaceId: conn.workspaceId,
        });
        totals.chunksEmbedded += filled;
        if (filled === 0) break;
      }
    } catch (err) {
      runLog.warn({ err }, 'Embedding backfill stopped; it continues on the next sync');
    }

    const now = new Date();
    await db
      .update(connections)
      .set({
        syncState: state,
        status: 'active',
        lockExpiresAt: null,
        errorCode: null,
        errorMessage: null,
        ...(kind === 'full' ? { lastFullSyncAt: now } : { lastIncrementalSyncAt: now }),
      })
      .where(eq(connections.id, connectionId));
    await db
      .update(syncRuns)
      .set({ ...totals, status: 'succeeded', finishedAt: now })
      .where(eq(syncRuns.id, runId));
    runLog.info(totals, 'Sync finished');
    return { status: 'succeeded', runId, kind };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Access revoked at the provider: stop syncing until the user reconnects. Not retried.
    if (err instanceof ConnectorAuthError || err instanceof ConnectorRateLimitError) {
      const revoked = err instanceof ConnectorAuthError;
      runLog.warn({ err: message }, revoked ? 'Connection access revoked' : 'Provider rate limit');
      await db
        .update(connections)
        .set({
          status: revoked ? 'revoked' : 'error',
          lockExpiresAt: null,
          errorCode: revoked ? 'REVOKED' : 'RATE_LIMITED',
          errorMessage: revoked
            ? 'Access was revoked or expired. Reconnect to resume syncing.'
            : 'The app is rate limiting Findr. The next scheduled sync continues where this one stopped.',
          syncState: state,
        })
        .where(eq(connections.id, connectionId));
      await db
        .update(syncRuns)
        .set({ ...totals, status: 'failed', finishedAt: new Date(), error: message })
        .where(eq(syncRuns.id, runId));
      return { status: revoked ? 'revoked' : 'rate_limited', runId, kind };
    }
    if (err instanceof ConnectorSetupError) {
      runLog.warn({ err: message }, 'Connection needs setup at the provider');
      await db
        .update(connections)
        .set({
          status: 'error',
          lockExpiresAt: null,
          errorCode: 'SETUP_NEEDED',
          errorMessage: message,
          syncState: state,
        })
        .where(eq(connections.id, connectionId));
      await db
        .update(syncRuns)
        .set({ ...totals, status: 'failed', finishedAt: new Date(), error: message })
        .where(eq(syncRuns.id, runId));
      return { status: 'setup_needed', runId, kind };
    }
    runLog.error({ err }, 'Sync failed');
    await db
      .update(connections)
      .set({
        status: 'error',
        lockExpiresAt: null,
        errorCode: 'SYNC_FAILED',
        errorMessage: message,
      })
      .where(and(eq(connections.id, connectionId), ne(connections.status, 'revoked')));
    await db
      .update(syncRuns)
      .set({ ...totals, status: 'failed', finishedAt: new Date(), error: message })
      .where(eq(syncRuns.id, runId));
    throw err;
  } finally {
    clearInterval(heartbeat);
  }
}

async function saveState(db: Db, connectionId: string, state: SyncState) {
  await db.update(connections).set({ syncState: state }).where(eq(connections.id, connectionId));
}

/** Replaces this connection's group memberships with the provider's current list. */
export async function replaceGroupMemberships(
  db: Db,
  conn: Pick<Connection, 'id' | 'workspaceId'>,
  groups: { principal: string; emails: string[] }[],
) {
  const rows = groups.flatMap((g) =>
    [...new Set(g.emails.map((e) => e.toLowerCase()))].map((email) => ({
      workspaceId: conn.workspaceId,
      connectionId: conn.id,
      principal: g.principal,
      email,
    })),
  );
  await db.transaction(async (tx) => {
    await tx.delete(groupMemberships).where(eq(groupMemberships.connectionId, conn.id));
    for (let i = 0; i < rows.length; i += 500) {
      await tx.insert(groupMemberships).values(rows.slice(i, i + 500));
    }
  });
}

/** A sync context outside a full sync run (live events): credentials, no lock. */
async function contextFor(deps: SyncDeps, connectionId: string, signal: AbortSignal) {
  const [conn] = await deps.db.select().from(connections).where(eq(connections.id, connectionId));
  if (!conn || conn.status === 'paused' || conn.status === 'revoked') return null;
  let credentials = openCredentials(deps.credentialsKey, conn.encryptedCredentials);
  const ctx: SyncContext = {
    connectionId,
    workspaceId: conn.workspaceId,
    ownerUserId: conn.ownerUserId,
    visibility: conn.visibility,
    signal,
    get credentials() {
      return credentials;
    },
    async saveCredentials(next) {
      credentials = next;
      if (deps.credentialsKey)
        await saveCredentials(deps.db, deps.credentialsKey, connectionId, next);
    },
  };
  return { conn, ctx, connector: deps.connectors(conn.provider) };
}

/**
 * Re-indexes just the documents a live event touched (e.g. one Slack day or thread), without a
 * full sync run. Returns how many documents changed.
 */
export async function applyItems(
  deps: SyncDeps,
  connectionId: string,
  keys: string[],
  signal: AbortSignal = new AbortController().signal,
): Promise<number> {
  const found = await contextFor(deps, connectionId, signal);
  const refresh = found?.connector.refreshItems?.bind(found.connector);
  if (!found || !refresh || !keys.length) return 0;
  const { conn, ctx } = found;
  const batch = await refresh(ctx, keys);
  const target: IndexTarget = {
    connectionId,
    workspaceId: conn.workspaceId,
    provider: conn.provider,
  };
  let changed = 0;
  for (const source of batch.upserts) {
    const prepared = await prepareDocument(
      deps.db,
      connectionId,
      source,
      deps.fileExtractor,
      signal,
    );
    if (prepared.skip) continue;
    const r = await indexDocument(deps.db, deps.embedder, target, prepared.doc, signal);
    if (r.outcome !== 'unchanged') changed++;
  }
  changed += await softDeleteDocuments(deps.db, connectionId, batch.deletions);
  return changed;
}

/** Re-reads group memberships right away (e.g. someone left a private channel: fix S4). */
export async function refreshGroups(
  deps: SyncDeps,
  connectionId: string,
  signal: AbortSignal = new AbortController().signal,
) {
  const found = await contextFor(deps, connectionId, signal);
  if (!found?.connector.listGroups) return;
  await replaceGroupMemberships(deps.db, found.conn, await found.connector.listGroups(found.ctx));
}
