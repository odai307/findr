import { and, inArray, isNotNull, isNull, lt, notInArray, or, sql } from 'drizzle-orm';
import type { FastifyBaseLogger as Logger } from 'fastify';
import type { Db } from '../db/client.js';
import { chunks, connections, documents, emailTokens, invites, syncRuns } from '../db/schema.js';
import type { SyncScheduler } from './scheduler.js';

/**
 * Background jobs (design §13.2), run by the API process:
 * - Every minute: start an incremental sync for each connection whose last sync is older than
 *   SYNC_INTERVAL_MINUTES. This is how changes reach Findr without public webhooks, and it's the
 *   safety net when webhooks or live events are missed.
 * - Every hour: clean up soft-deleted documents (after 24 h), used or expired invites and email
 *   links (after 7 days), and old sync-run history (keep the last 50 per connection).
 */

const DAY = 86_400_000;

/** Connections due for a sync: not paused/revoked, not locked, not synced within `intervalMs`. */
export async function dueConnections(db: Db, intervalMs: number, now = new Date()) {
  const cutoff = new Date(now.getTime() - intervalMs);
  const rows = await db
    .select({ id: connections.id })
    .from(connections)
    .where(
      and(
        notInArray(connections.status, ['paused', 'revoked', 'syncing']),
        or(isNull(connections.lockExpiresAt), lt(connections.lockExpiresAt, now)),
        or(
          isNull(connections.lastFullSyncAt),
          lt(
            sql`greatest(${connections.lastFullSyncAt}, coalesce(${connections.lastIncrementalSyncAt}, ${connections.lastFullSyncAt}))`,
            cutoff,
          ),
        ),
      ),
    );
  return rows.map((r) => r.id);
}

export interface CleanupResult {
  documents: number;
  invites: number;
  emailTokens: number;
  syncRuns: number;
}

export async function runCleanup(db: Db, now = new Date()): Promise<CleanupResult> {
  const dayAgo = new Date(now.getTime() - DAY);
  const weekAgo = new Date(now.getTime() - 7 * DAY);

  // Chunks of deleted documents are already hidden; this removes them for good (cascade).
  const deletedDocs = await db
    .delete(documents)
    .where(and(isNotNull(documents.deletedAt), lt(documents.deletedAt, dayAgo)))
    .returning({ id: documents.id });
  await db.delete(chunks).where(and(isNotNull(chunks.deletedAt), lt(chunks.deletedAt, dayAgo)));

  const oldInvites = await db
    .delete(invites)
    .where(
      or(
        lt(invites.expiresAt, weekAgo),
        and(isNotNull(invites.acceptedAt), lt(invites.acceptedAt, weekAgo)),
        and(isNotNull(invites.revokedAt), lt(invites.revokedAt, weekAgo)),
      ),
    )
    .returning({ id: invites.id });

  const oldTokens = await db
    .delete(emailTokens)
    .where(
      or(
        lt(emailTokens.expiresAt, weekAgo),
        and(isNotNull(emailTokens.usedAt), lt(emailTokens.usedAt, weekAgo)),
      ),
    )
    .returning({ id: emailTokens.id });

  // Keep the newest 50 runs per connection.
  const stale = await db.execute<{ id: string }>(sql`
    SELECT id FROM (
      SELECT id, row_number() OVER (PARTITION BY connection_id ORDER BY started_at DESC) AS n
      FROM sync_runs
    ) r WHERE n > 50`);
  const staleIds = (Array.isArray(stale) ? stale : (stale as { rows: { id: string }[] }).rows).map(
    (r) => r.id,
  );
  if (staleIds.length) await db.delete(syncRuns).where(inArray(syncRuns.id, staleIds));

  return {
    documents: deletedDocs.length,
    invites: oldInvites.length,
    emailTokens: oldTokens.length,
    syncRuns: staleIds.length,
  };
}

/** Starts the timers. Returns a function that stops them. */
export function startBackgroundJobs(opts: {
  db: Db;
  scheduler: SyncScheduler;
  log: Logger;
  syncIntervalMinutes: number;
  /** Live connections (Slack Socket Mode) to open/close as connections change. */
  live?: { refresh(): Promise<void>; stop(): void };
}) {
  const { db, scheduler, log } = opts;
  const timers: NodeJS.Timeout[] = [];
  let busy = false;

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      if (opts.syncIntervalMinutes > 0) {
        for (const id of await dueConnections(db, opts.syncIntervalMinutes * 60_000)) {
          await scheduler.enqueue(id, 'incremental');
        }
      }
      await opts.live?.refresh();
    } catch (err) {
      log.warn({ err }, 'Scheduled sync check failed');
    } finally {
      busy = false;
    }
  };
  const cleanup = async () => {
    try {
      const r = await runCleanup(db);
      if (Object.values(r).some((n) => n > 0)) log.info(r, 'Cleanup finished');
    } catch (err) {
      log.warn({ err }, 'Cleanup failed');
    }
  };

  timers.push(setInterval(() => void tick(), 60_000));
  timers.push(setInterval(() => void cleanup(), 60 * 60_000));
  void cleanup();
  void opts.live?.refresh();
  return () => {
    timers.forEach(clearInterval);
    opts.live?.stop();
  };
}
