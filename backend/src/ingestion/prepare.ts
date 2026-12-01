import { and, eq } from 'drizzle-orm';
import type { SourceDocument } from '../connectors/types.js';
import type { Db } from '../db/client.js';
import { documentAcl, documents } from '../db/schema.js';
import type { FileDocument, FileExtractor } from './files.js';
import { normalizeAcl } from './normalize.js';

export type Prepared = { skip: true } | { skip: false; doc: SourceDocument };

/**
 * Gets a document ready for the indexer:
 * - Unchanged revision (same Drive `version`, etag…) → skip without downloading anything.
 * - Files → downloaded and converted to text by the extractor.
 * - A file that can't be read (too big, unsupported, broken) stays searchable by its title and
 *   records why, so the UI can show it (design §8.4: "the document stays searchable by title").
 */
export async function prepareDocument(
  db: Db,
  connectionId: string,
  doc: SourceDocument,
  extract: FileExtractor | undefined,
  signal?: AbortSignal,
): Promise<Prepared> {
  if (doc.revision) {
    const [existing] = await db
      .select({
        id: documents.id,
        metadata: documents.metadata,
        indexStatus: documents.indexStatus,
        deletedAt: documents.deletedAt,
      })
      .from(documents)
      .where(
        and(eq(documents.connectionId, connectionId), eq(documents.externalId, doc.externalId)),
      )
      .limit(1);
    if (
      existing &&
      !existing.deletedAt &&
      existing.indexStatus === 'indexed' &&
      existing.metadata.revision === doc.revision
    ) {
      // Same content. Skip only if who may see it is also the same; a sharing change is
      // re-indexed (the indexer then updates permissions without re-embedding).
      const current = await db
        .select({ principal: documentAcl.principal })
        .from(documentAcl)
        .where(eq(documentAcl.documentId, existing.id));
      const before = current.map((r) => r.principal).sort();
      const after = normalizeAcl(doc.acl);
      if (before.length === after.length && before.every((p, i) => p === after[i])) {
        return { skip: true };
      }
    }
  }

  const metadata = { ...doc.metadata, ...(doc.revision && { revision: doc.revision }) };
  if (doc.content.kind !== 'file') return { skip: false, doc: { ...doc, metadata } };

  const file = doc as FileDocument;
  const result = extract
    ? await extract(file, signal)
    : ({ ok: false, reason: 'no file parser configured' } as const);
  if (result.ok && result.text.trim()) {
    return {
      skip: false,
      doc: {
        ...doc,
        metadata: {
          ...metadata,
          mimeType: file.content.mimeType,
          ...(result.needsOcr && { needsOcr: true }),
        },
        content: { kind: 'text', text: result.text, format: result.format },
      },
    };
  }
  const reason = result.ok ? 'the file has no readable text' : result.reason;
  return {
    skip: false,
    doc: {
      ...doc,
      metadata: { ...metadata, mimeType: file.content.mimeType, parseError: reason },
      content: { kind: 'text', text: `${doc.title ?? file.content.filename}`, format: 'plain' },
    },
  };
}
