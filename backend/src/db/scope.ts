import { sql } from 'drizzle-orm';
import type { Db } from './client.js';

/**
 * Runs `fn` as the restricted database role `findr_search`, scoped to one workspace and one
 * set of principals (design fix S5, migration 0007). Row-level security policies then hide
 * every chunk and document outside that scope — a second lock behind the query's own
 * permission filter. Everything is transaction-local (SET LOCAL / set_config(..., true)),
 * so pooled connections never keep the role or settings.
 */
export async function withSearchScope<T>(
  db: Db,
  scope: { workspaceId: string; principals: string[] },
  fn: (tx: Db) => Promise<T>,
): Promise<T> {
  const principals = sql`ARRAY[${sql.join(
    scope.principals.map((p) => sql`${p}`),
    sql`, `,
  )}]::text[]`;
  return db.transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    await tx.execute(sql`SELECT set_config('findr.workspace_id', ${scope.workspaceId}, true),
      set_config('findr.principals', (${principals})::text, true)`);
    await tx.execute(sql`SET LOCAL ROLE findr_search`);
    return fn(tx);
  });
}
