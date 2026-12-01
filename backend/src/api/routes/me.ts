import { eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { changePassword, deleteAccount } from '../../auth/accounts.js';
import type { Db } from '../../db/client.js';
import { users } from '../../db/schema.js';
import { AppError } from '../../shared/errors.js';
import { listWorkspacesForUser } from '../../workspaces/service.js';
import { recordAudit } from '../../shared/audit.js';
import { userIdOf } from '../plugins/auth.js';
import { workspaceSchema } from './workspaces.js';

export const meRoutes: FastifyPluginAsync<{ db: Db }> = async (fastify, { db }) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/me',
    {
      onRequest: app.authenticate,
      schema: {
        response: {
          200: z.object({
            user: z.object({
              id: z.string(),
              email: z.string(),
              name: z.string(),
              avatarUrl: z.string().nullable(),
              emailVerified: z.boolean(),
              hasPassword: z.boolean(),
              signInWithGoogle: z.boolean(),
            }),
            workspaces: z.array(workspaceSchema),
          }),
        },
      },
    },
    async (request) => {
      const userId = userIdOf(request);
      const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
      if (!user) throw new AppError('UNAUTHENTICATED', 'Sign in required.');
      return {
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          avatarUrl: user.avatarUrl,
          emailVerified: user.emailVerifiedAt !== null,
          hasPassword: user.passwordHash !== null,
          signInWithGoogle: user.googleSub !== null,
        },
        workspaces: await listWorkspacesForUser(db, userId),
      };
    },
  );

  /** Account settings: display name. */
  app.patch(
    '/me',
    {
      onRequest: app.authenticate,
      schema: { body: z.object({ name: z.string().trim().min(1).max(100) }) },
    },
    async (request, reply) => {
      const userId = userIdOf(request);
      await db.update(users).set({ name: request.body.name }).where(eq(users.id, userId));
      await recordAudit(db, { action: 'account.renamed', actorUserId: userId });
      return reply.status(204).send();
    },
  );

  /** Set or change the password (the current one is needed if there is one). */
  app.post(
    '/me/password',
    {
      onRequest: app.authenticate,
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
      schema: {
        body: z.object({
          currentPassword: z.string().max(200).optional(),
          newPassword: z.string().min(1).max(200),
        }),
      },
    },
    async (request, reply) => {
      const userId = userIdOf(request);
      await changePassword(db, userId, request.body.currentPassword, request.body.newPassword);
      await recordAudit(db, { action: 'account.password_changed', actorUserId: userId });
      return reply.status(204).send();
    },
  );

  /**
   * Deletes the account. The user types their email to confirm. Owned workspaces pass to
   * another member, or are deleted if nobody else is in them.
   */
  app.delete(
    '/me',
    {
      onRequest: app.authenticate,
      config: { rateLimit: { max: 3, timeWindow: '1 minute' } },
      schema: {
        body: z.object({ confirmEmail: z.string().max(254) }),
        response: {
          200: z.object({
            deletedWorkspaces: z.array(z.string()),
            transferred: z.array(z.object({ workspaceId: z.string(), toUserId: z.string() })),
          }),
        },
      },
    },
    async (request, reply) => {
      const userId = userIdOf(request);
      const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
      if (!user) throw new AppError('UNAUTHENTICATED', 'Sign in required.');
      if (request.body.confirmEmail.trim().toLowerCase() !== user.email) {
        throw new AppError('VALIDATION_FAILED', 'Type your email address exactly to confirm.');
      }
      const result = await deleteAccount(db, userId);
      for (const t of result.transferred) {
        await recordAudit(db, {
          action: 'workspace.ownership_transferred',
          actorUserId: null,
          workspaceId: t.workspaceId,
          targetType: 'user',
          targetId: t.toUserId,
        });
      }
      await recordAudit(db, {
        action: 'account.deleted',
        actorUserId: null,
        targetType: 'user',
        targetId: userId,
      });
      reply.clearCookie('findr_rt', { path: '/v1/auth' });
      return result;
    },
  );
};
