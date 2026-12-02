import { and, asc, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { uploads } from '../../db/schema.js';
import type { FileExtractor } from '../../ingestion/files.js';
import type { Connector, SourceDocument, SyncContext } from '../types.js';

/**
 * Uploaded files (PDF, Word, PowerPoint, Excel, text, Markdown, CSV). Each person has one
 * "Uploaded files" connection per workspace; uploads are stored in the `uploads` table.
 *
 * The file itself is kept only until it has been read: the connector extracts its text (with the
 * same Python parser Drive uses), saves the text, and deletes the bytes. Keeping the text (not the
 * file) saves database space and still lets the file be re-indexed later, e.g. when the connection
 * is shared with the workspace. Visible to the uploader, or the workspace if shared.
 */

const BATCH = 20;

type UploadRow = typeof uploads.$inferSelect;

export function createUploadConnector(opts: { db: Db; extract?: FileExtractor }): Connector {
  const { db } = opts;

  /** Reads a pending upload's bytes into text (once), then drops the bytes. */
  async function ensureText(u: UploadRow, signal: AbortSignal): Promise<UploadRow> {
    if (u.text !== null || u.error !== null) return u;
    let text: string | null = null;
    let error: string | null = null;
    const bytes = u.content ? Buffer.from(u.content) : null;
    if (!bytes) {
      error = 'the file was lost before it could be read';
    } else if (!opts.extract) {
      error = 'no file reader is available on this server';
    } else {
      const result = await opts.extract(
        {
          externalId: u.id,
          type: 'file',
          title: u.filename,
          url: '',
          createdAt: u.createdAt,
          updatedAt: u.createdAt,
          acl: [],
          content: {
            kind: 'file',
            mimeType: u.mimeType,
            sizeBytes: u.sizeBytes,
            filename: u.filename,
            download: async () => bytes,
          },
        },
        signal,
      );
      if (result.ok && result.text.trim()) text = result.text;
      else if (result.ok) error = 'no text found (a scanned document?)';
      else error = result.reason;
    }
    const [updated] = await db
      .update(uploads)
      .set({ text, error, content: null })
      .where(eq(uploads.id, u.id))
      .returning();
    return updated ?? { ...u, text, error, content: null };
  }

  function toSource(u: UploadRow, ctx: SyncContext): SourceDocument {
    return {
      externalId: u.id,
      type: 'file',
      title: u.filename,
      url: '',
      container: 'Uploads',
      createdAt: u.createdAt,
      updatedAt: u.createdAt,
      acl:
        ctx.visibility === 'workspace'
          ? [`workspace:${ctx.workspaceId}`]
          : [`user:${ctx.ownerUserId}`],
      revision: `${u.id}:${ctx.visibility}`,
      // A file that couldn't be read is still findable by its name.
      content: { kind: 'text', text: u.text ?? u.filename, format: 'markdown' },
      ...(u.error && { metadata: { parseError: u.error } }),
    };
  }

  async function toBatch(rows: UploadRow[], ctx: SyncContext) {
    const docs: SourceDocument[] = [];
    for (const row of rows) docs.push(toSource(await ensureText(row, ctx.signal), ctx));
    return docs;
  }

  const markIndexed = (ids: string[]) =>
    Promise.all(
      ids.map((id) => db.update(uploads).set({ indexedAt: new Date() }).where(eq(uploads.id, id))),
    );

  return {
    provider: 'upload',

    async getIncrementalCursor() {
      return {};
    },

    /** Every upload (re-indexing from the saved text), plus reading any still pending. */
    async *fullSync(ctx, resume) {
      let offset = (resume as { offset?: number } | undefined)?.offset ?? 0;
      for (;;) {
        const rows = await db
          .select()
          .from(uploads)
          .where(eq(uploads.connectionId, ctx.connectionId))
          .orderBy(asc(uploads.createdAt), asc(uploads.id))
          .limit(BATCH)
          .offset(offset);
        if (!rows.length) break;
        offset += rows.length;
        yield { upserts: await toBatch(rows, ctx), deletions: [], cursor: { offset } };
        // Code after `yield` runs only once the batch was saved, so a failed batch is retried.
        await markIndexed(rows.map((r) => r.id));
      }
      yield { upserts: [], deletions: [], cursor: { offset } };
    },

    /** Only uploads not indexed yet. */
    async *incrementalSync(ctx, cursor) {
      for (;;) {
        const rows = await db
          .select()
          .from(uploads)
          .where(and(eq(uploads.connectionId, ctx.connectionId), isNull(uploads.indexedAt)))
          .orderBy(asc(uploads.createdAt), asc(uploads.id))
          .limit(BATCH);
        if (!rows.length) break;
        yield { upserts: await toBatch(rows, ctx), deletions: [], cursor };
        await markIndexed(rows.map((r) => r.id));
      }
      yield { upserts: [], deletions: [], cursor };
    },
  };
}
