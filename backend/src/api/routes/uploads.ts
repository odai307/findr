import { and, count, desc, eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { connections, uploads } from '../../db/schema.js';
import { softDeleteDocuments } from '../../ingestion/indexer.js';
import type { SyncScheduler } from '../../ingestion/scheduler.js';
import { recordAudit } from '../../shared/audit.js';
import { AppError } from '../../shared/errors.js';
import { getWorkspaceForUser } from '../../workspaces/service.js';
import { userIdOf } from '../plugins/auth.js';

/** Largest file accepted. Vercel forwards request bodies up to about this size. */
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
/** Files one person can keep uploaded per workspace (keeps the free database small). */
const MAX_UPLOADS = 1000;

const TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
};

/** A safe display name: no folders, no control characters, at most 200 characters. */
export function cleanFilename(raw: string): string {
  let name = raw;
  try {
    name = decodeURIComponent(raw);
  } catch {
    // Not percent-encoded: use as is.
  }
  name = name
    .split(/[\\/]/)
    .pop()!
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  return name.slice(0, 200);
}

const uploadView = (u: typeof uploads.$inferSelect) => ({
  id: u.id,
  filename: u.filename,
  sizeBytes: u.sizeBytes,
  status: u.error
    ? ('unreadable' as const)
    : u.indexedAt
      ? ('ready' as const)
      : ('processing' as const),
  error: u.error,
  createdAt: u.createdAt,
});

const uploadSchema = z.object({
  id: z.string(),
  filename: z.string(),
  sizeBytes: z.number(),
  status: z.enum(['processing', 'ready', 'unreadable']),
  error: z.string().nullable(),
  createdAt: z.date(),
});

/** Routes under /v1/workspaces/:workspaceId/uploads: upload, list and delete your files. */
export const uploadRoutes: FastifyPluginAsync<{ db: Db; scheduler: SyncScheduler }> = async (
  fastify,
  { db, scheduler },
) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  app.addHook('onRequest', app.authenticate);

  // The file is the raw request body; its name travels in the X-Filename header.
  app.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: MAX_UPLOAD_BYTES },
    (_request, body, done) => done(null, body),
  );

  const wsParams = z.object({ workspaceId: z.uuid() });

  /** The person's "Uploaded files" connection in this workspace, or null. */
  async function findConnection(workspaceId: string, userId: string) {
    const [conn] = await db
      .select()
      .from(connections)
      .where(
        and(
          eq(connections.workspaceId, workspaceId),
          eq(connections.provider, 'upload'),
          eq(connections.ownerUserId, userId),
        ),
      )
      .limit(1);
    return conn ?? null;
  }

  app.post(
    '/',
    {
      bodyLimit: MAX_UPLOAD_BYTES,
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: { params: wsParams, response: { 201: uploadSchema } },
    },
    async (request, reply) => {
      const { workspaceId } = request.params;
      const userId = userIdOf(request);
      await getWorkspaceForUser(db, workspaceId, userId);

      const body = request.body;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        throw new AppError('VALIDATION_FAILED', 'Send the file as the request body.');
      }
      const filename = cleanFilename(String(request.headers['x-filename'] ?? ''));
      const ext = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase() ?? '';
      const mimeType = TYPES[ext];
      if (!filename || !mimeType) {
        throw new AppError(
          'VALIDATION_FAILED',
          'Findr can read PDF, Word (.docx), PowerPoint (.pptx), Excel (.xlsx), .txt, .md and .csv files.',
        );
      }

      let conn = await findConnection(workspaceId, userId);
      if (!conn) {
        await db
          .insert(connections)
          .values({
            workspaceId,
            ownerUserId: userId,
            provider: 'upload',
            visibility: 'personal',
            externalAccountId: userId,
            displayName: 'Uploaded files',
          })
          .onConflictDoNothing();
        conn = await findConnection(workspaceId, userId);
        await recordAudit(db, {
          action: 'connection.created',
          actorUserId: userId,
          workspaceId,
          targetType: 'connection',
          ...(conn && { targetId: conn.id }),
        });
      }
      if (!conn) throw new AppError('INTERNAL', 'Could not create the uploads connection.');

      const [{ n } = { n: 0 }] = await db
        .select({ n: count() })
        .from(uploads)
        .where(eq(uploads.connectionId, conn.id));
      if (n >= MAX_UPLOADS) {
        throw new AppError(
          'CONFLICT',
          `You can keep up to ${MAX_UPLOADS} uploaded files here. Delete some first.`,
        );
      }

      const [row] = await db
        .insert(uploads)
        .values({
          workspaceId,
          connectionId: conn.id,
          uploadedBy: userId,
          filename,
          mimeType,
          sizeBytes: body.length,
          content: body,
        })
        .returning();
      await scheduler.enqueue(conn.id, 'incremental');
      return reply.status(201).send(uploadView(row!));
    },
  );

  app.get(
    '/',
    {
      schema: { params: wsParams, response: { 200: z.object({ data: z.array(uploadSchema) }) } },
    },
    async (request) => {
      const { workspaceId } = request.params;
      const userId = userIdOf(request);
      await getWorkspaceForUser(db, workspaceId, userId);
      const conn = await findConnection(workspaceId, userId);
      if (!conn) return { data: [] };
      const rows = await db
        .select()
        .from(uploads)
        .where(eq(uploads.connectionId, conn.id))
        .orderBy(desc(uploads.createdAt));
      return { data: rows.map(uploadView) };
    },
  );

  /** Deletes the upload and removes it from search right away. */
  app.delete(
    '/:uploadId',
    { schema: { params: z.object({ workspaceId: z.uuid(), uploadId: z.uuid() }) } },
    async (request, reply) => {
      const { workspaceId, uploadId } = request.params;
      const userId = userIdOf(request);
      await getWorkspaceForUser(db, workspaceId, userId);
      const conn = await findConnection(workspaceId, userId);
      const [deleted] = conn
        ? await db
            .delete(uploads)
            .where(and(eq(uploads.id, uploadId), eq(uploads.connectionId, conn.id)))
            .returning({ id: uploads.id })
        : [];
      if (!conn || !deleted) throw new AppError('NOT_FOUND', 'File not found.');
      await softDeleteDocuments(db, conn.id, [uploadId]);
      return reply.status(204).send();
    },
  );
};
