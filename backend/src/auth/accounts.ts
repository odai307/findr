import { and, asc, eq, gt, isNull, ne } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { emailTokens, users, workspaceMembers, workspaces, type User } from '../db/schema.js';
import { randomToken, sha256 } from '../shared/crypto.js';
import { AppError } from '../shared/errors.js';
import { dummyHash, hashPassword, passwordProblem, verifyPassword } from './passwords.js';
import { createUserWithWorkspace } from './users.js';

/** Password accounts, email links (verify / reset) and account deletion (design §11.1). */

export type EmailTokenKind = 'verify_email' | 'reset_password';

const TOKEN_TTL_MS: Record<EmailTokenKind, number> = {
  verify_email: 24 * 60 * 60_000,
  reset_password: 30 * 60_000,
};

function assertStrong(password: string, email: string) {
  const problem = passwordProblem(password, email);
  if (problem) throw new AppError('WEAK_PASSWORD', problem);
}

export async function registerWithPassword(
  db: Db,
  input: { email: string; name: string; password: string },
): Promise<User> {
  const email = input.email.trim().toLowerCase();
  assertStrong(input.password, email);
  const [existing] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  // Refusing (rather than attaching a password to the existing account) stops someone from
  // planting a password on another person's account before they ever sign in.
  if (existing) {
    throw new AppError(
      'EMAIL_TAKEN',
      'An account with this email already exists. Sign in, or reset your password.',
    );
  }
  return createUserWithWorkspace(db, {
    email,
    name: input.name.trim(),
    passwordHash: await hashPassword(input.password),
  });
}

/**
 * Failed-login counter per email address (on top of the per-IP limit): 10 failures in
 * 15 minutes lock that address for the rest of the window. In memory: one API process.
 */
export function createLoginThrottle(
  opts: { max?: number; windowMs?: number; now?: () => number } = {},
) {
  const max = opts.max ?? 10;
  const windowMs = opts.windowMs ?? 15 * 60_000;
  const now = opts.now ?? Date.now;
  const failures = new Map<string, { count: number; resetAt: number }>();
  return {
    check(email: string) {
      const entry = failures.get(email);
      if (entry && entry.resetAt > now() && entry.count >= max) {
        throw new AppError(
          'RATE_LIMITED',
          'Too many failed sign-in attempts. Wait 15 minutes or reset your password.',
        );
      }
    },
    fail(email: string) {
      const entry = failures.get(email);
      if (!entry || entry.resetAt <= now())
        failures.set(email, { count: 1, resetAt: now() + windowMs });
      else entry.count++;
      if (failures.size > 10_000) {
        for (const [k, v] of failures) if (v.resetAt <= now()) failures.delete(k);
      }
    },
    succeed(email: string) {
      failures.delete(email);
    },
  };
}
export type LoginThrottle = ReturnType<typeof createLoginThrottle>;

export async function loginWithPassword(
  db: Db,
  throttle: LoginThrottle,
  emailInput: string,
  password: string,
): Promise<User> {
  const email = emailInput.trim().toLowerCase();
  throttle.check(email);
  const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  // Always run a hash comparison so response time doesn't reveal whether the account exists.
  const ok = await verifyPassword(password, user?.passwordHash ?? (await dummyHash()));
  if (!user?.passwordHash || !ok) {
    throttle.fail(email);
    throw new AppError('INVALID_CREDENTIALS', 'Wrong email or password.');
  }
  throttle.succeed(email);
  return user;
}

/** Creates a single-use email link token. Only its hash is stored. Older unused ones are voided. */
export async function createEmailToken(db: Db, userId: string, kind: EmailTokenKind) {
  const token = randomToken();
  await db
    .update(emailTokens)
    .set({ usedAt: new Date() })
    .where(
      and(eq(emailTokens.userId, userId), eq(emailTokens.kind, kind), isNull(emailTokens.usedAt)),
    );
  await db.insert(emailTokens).values({
    userId,
    kind,
    tokenHash: sha256(token),
    expiresAt: new Date(Date.now() + TOKEN_TTL_MS[kind]),
  });
  return token;
}

/** Marks a token used and returns its user, or throws if it's unknown, used or expired. */
export async function consumeEmailToken(db: Db, token: string, kind: EmailTokenKind) {
  const [row] = await db
    .update(emailTokens)
    .set({ usedAt: new Date() })
    .where(
      and(
        eq(emailTokens.tokenHash, sha256(token)),
        eq(emailTokens.kind, kind),
        isNull(emailTokens.usedAt),
        gt(emailTokens.expiresAt, new Date()),
      ),
    )
    .returning({ userId: emailTokens.userId });
  if (!row) {
    throw new AppError('TOKEN_INVALID', 'This link is invalid or has expired. Request a new one.');
  }
  return row.userId;
}

export async function markEmailVerified(db: Db, userId: string) {
  await db
    .update(users)
    .set({ emailVerifiedAt: new Date() })
    .where(and(eq(users.id, userId), isNull(users.emailVerifiedAt)));
}

/** Reset via email link: proves the inbox, so the email also counts as verified. */
export async function resetPassword(db: Db, token: string, password: string) {
  // Check the new password before spending the token, so a weak one can simply be retried.
  const [pending] = await db
    .select({ email: users.email })
    .from(emailTokens)
    .innerJoin(users, eq(users.id, emailTokens.userId))
    .where(eq(emailTokens.tokenHash, sha256(token)))
    .limit(1);
  if (pending) assertStrong(password, pending.email);
  const userId = await consumeEmailToken(db, token, 'reset_password');
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user) throw new AppError('TOKEN_INVALID', 'This link is invalid or has expired.');
  await db
    .update(users)
    .set({
      passwordHash: await hashPassword(password),
      emailVerifiedAt: user.emailVerifiedAt ?? new Date(),
    })
    .where(eq(users.id, userId));
  return user;
}

/** Signed-in password change. Needs the current password if the account already has one. */
export async function changePassword(
  db: Db,
  userId: string,
  current: string | undefined,
  next: string,
) {
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user) throw new AppError('UNAUTHENTICATED', 'Sign in required.');
  if (user.passwordHash && !(current && (await verifyPassword(current, user.passwordHash)))) {
    throw new AppError('INVALID_CREDENTIALS', 'Your current password is wrong.');
  }
  assertStrong(next, user.email);
  await db
    .update(users)
    .set({ passwordHash: await hashPassword(next) })
    .where(eq(users.id, userId));
}

/**
 * Deletes an account. Each workspace the user owns goes to another member (another owner first,
 * then the longest-standing admin, then the longest-standing member); a workspace with nobody
 * else in it is deleted with everything indexed in it. The user's own connections, credentials,
 * conversations and sessions go with the account (database cascades). Audit entries keep the
 * event but lose the link to the person.
 */
export async function deleteAccount(db: Db, userId: string) {
  return db.transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const memberships = await tx
      .select({ workspaceId: workspaceMembers.workspaceId, role: workspaceMembers.role })
      .from(workspaceMembers)
      .where(eq(workspaceMembers.userId, userId));
    const owned = await tx.select().from(workspaces).where(eq(workspaces.ownerId, userId));
    const ownedIds = new Set(owned.map((w) => w.id));
    for (const m of memberships) if (m.role === 'owner') ownedIds.add(m.workspaceId);

    const deleted: string[] = [];
    const transferred: { workspaceId: string; toUserId: string }[] = [];
    for (const workspaceId of ownedIds) {
      const others = await tx
        .select({ userId: workspaceMembers.userId, role: workspaceMembers.role })
        .from(workspaceMembers)
        .where(
          and(eq(workspaceMembers.workspaceId, workspaceId), ne(workspaceMembers.userId, userId)),
        )
        .orderBy(asc(workspaceMembers.createdAt));
      if (!others.length) {
        await tx.delete(workspaces).where(eq(workspaces.id, workspaceId));
        deleted.push(workspaceId);
        continue;
      }
      const rank = { owner: 0, admin: 1, member: 2 } as const;
      const heir = [...others].sort((a, b) => rank[a.role] - rank[b.role])[0]!;
      if (heir.role !== 'owner') {
        await tx
          .update(workspaceMembers)
          .set({ role: 'owner' })
          .where(
            and(
              eq(workspaceMembers.workspaceId, workspaceId),
              eq(workspaceMembers.userId, heir.userId),
            ),
          );
      }
      await tx
        .update(workspaces)
        .set({ ownerId: heir.userId })
        .where(and(eq(workspaces.id, workspaceId), eq(workspaces.ownerId, userId)));
      transferred.push({ workspaceId, toUserId: heir.userId });
    }
    await tx.delete(users).where(eq(users.id, userId));
    return { deletedWorkspaces: deleted, transferred };
  });
}
