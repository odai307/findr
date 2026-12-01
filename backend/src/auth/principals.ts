import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { groupMemberships, users } from '../db/schema.js';

/**
 * The set of principals a user acts as inside one workspace. A document is visible when its
 * access list shares at least one principal with this set.
 *
 * Fix S2: `email:` and group principals are added only for an address that was verified (by
 * Google, or by our verification link). Unverified accounts get only `user:` and `workspace:`.
 * Groups (private Slack channels, GitHub teams…) come from `group_memberships`, matched by email.
 * Callers must already have checked that the user is a member of the workspace.
 */
export async function principalsFor(
  db: Db,
  userId: string,
  workspaceId: string,
): Promise<string[]> {
  const [user] = await db
    .select({ email: users.email, emailVerifiedAt: users.emailVerifiedAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const principals = new Set([`user:${userId}`, `workspace:${workspaceId}`]);
  if (user?.emailVerifiedAt) {
    principals.add(`email:${user.email}`);
    const groups = await db
      .selectDistinct({ principal: groupMemberships.principal })
      .from(groupMemberships)
      .where(
        and(eq(groupMemberships.workspaceId, workspaceId), eq(groupMemberships.email, user.email)),
      );
    for (const g of groups) principals.add(g.principal);
  }
  return [...principals];
}
