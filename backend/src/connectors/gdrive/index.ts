import { createConnectorHttp } from '../http.js';
import { googleSession, type GoogleClient, type GoogleCredentials } from '../google/oauth.js';
import type { Connector, SourceDocument, SyncBatch, SyncContext } from '../types.js';

/**
 * Google Drive (design §7.4): every file the connected account can open — its own files and
 * files shared with it — except folders, trash and types Findr can't read.
 *
 * - Full sync pages through files.list; incremental sync reads the changes feed from the
 *   startPageToken captured before the full sync began, so nothing changed meanwhile is lost.
 * - Google Docs/Sheets/Slides are exported as text/CSV; PDF, Word, PowerPoint, Excel and text
 *   files are downloaded and converted by the parser. `version` lets unchanged files be skipped.
 * - Permissions: the connecting user, plus every person a file is shared with by email. Files
 *   shared as "anyone with the link" are NOT opened up to the whole workspace (fix S3), and
 *   domain-wide sharing is ignored until domains can be verified (fix S2).
 */

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const API = 'https://www.googleapis.com/drive/v3';
const PAGE_SIZE = 100;

const FIELDS =
  'id,name,mimeType,createdTime,modifiedTime,webViewLink,size,version,trashed,owners(displayName,emailAddress),permissions(type,emailAddress,role)';

interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  createdTime: string;
  modifiedTime: string;
  webViewLink?: string;
  size?: string;
  version?: string;
  trashed?: boolean;
  owners?: { displayName?: string; emailAddress?: string }[];
  permissions?: {
    type: 'user' | 'group' | 'domain' | 'anyone';
    emailAddress?: string;
    role: string;
  }[];
}

/** Google-native types and how to export them as text. */
const EXPORTS: Record<string, { mimeType: string; label: string }> = {
  'application/vnd.google-apps.document': { mimeType: 'text/plain', label: 'Google Doc' },
  'application/vnd.google-apps.presentation': { mimeType: 'text/plain', label: 'Google Slides' },
  'application/vnd.google-apps.spreadsheet': { mimeType: 'text/csv', label: 'Google Sheet' },
};

/** Uploaded files the parser can read. */
const DOWNLOADABLE = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain',
  'text/markdown',
  'text/csv',
]);

export function isIndexable(mimeType: string) {
  return mimeType in EXPORTS || DOWNLOADABLE.has(mimeType);
}

export function driveAcl(file: DriveFile, ownerUserId: string): string[] {
  const acl = new Set([`user:${ownerUserId}`]);
  for (const p of file.permissions ?? []) {
    if ((p.type === 'user' || p.type === 'group') && p.emailAddress) {
      acl.add(`email:${p.emailAddress.toLowerCase()}`);
    }
    // 'anyone' (link sharing) and 'domain' deliberately add nothing: see the file comment.
  }
  for (const o of file.owners ?? [])
    if (o.emailAddress) acl.add(`email:${o.emailAddress.toLowerCase()}`);
  return [...acl];
}

export function createDriveConnector(client: GoogleClient): Connector {
  const httpFor = (ctx: SyncContext) => {
    const session = googleSession(client, ctx);
    return createConnectorHttp({
      allowedHosts: ['www.googleapis.com'],
      ...(client.fetchImpl && { fetchImpl: client.fetchImpl }),
      auth: session.auth,
      onUnauthorized: session.onUnauthorized,
    });
  };

  function toSource(
    file: DriveFile,
    ctx: SyncContext,
    http: ReturnType<typeof httpFor>,
  ): SourceDocument {
    const exportAs = EXPORTS[file.mimeType];
    const owner = file.owners?.[0];
    return {
      externalId: file.id,
      type: 'file',
      title: file.name,
      url: file.webViewLink ?? `https://drive.google.com/file/d/${file.id}/view`,
      author: {
        ...(owner?.displayName && { name: owner.displayName }),
        ...(owner?.emailAddress && { email: owner.emailAddress }),
      },
      container: exportAs?.label ?? 'Google Drive',
      createdAt: new Date(file.createdTime),
      updatedAt: new Date(file.modifiedTime),
      acl: driveAcl(file, ctx.ownerUserId),
      ...(file.version && { revision: file.version }),
      content: {
        kind: 'file',
        mimeType: exportAs?.mimeType ?? file.mimeType,
        sizeBytes: Number(file.size ?? 0),
        filename: file.name,
        download: () =>
          exportAs
            ? http.bytes(
                `${API}/files/${file.id}/export?mimeType=${encodeURIComponent(exportAs.mimeType)}`,
                { signal: ctx.signal },
              )
            : http.bytes(`${API}/files/${file.id}?alt=media`, { signal: ctx.signal }),
      },
      metadata: { driveMimeType: file.mimeType },
    };
  }

  return {
    provider: 'gdrive',

    async getIncrementalCursor(ctx) {
      const r = await httpFor(ctx).json<{ startPageToken: string }>(
        `${API}/changes/startPageToken`,
        {
          signal: ctx.signal,
        },
      );
      return { pageToken: r.startPageToken };
    },

    async *fullSync(ctx, resume) {
      const http = httpFor(ctx);
      let pageToken = (resume as { pageToken?: string } | undefined)?.pageToken;
      do {
        const params = new URLSearchParams({
          q: "trashed = false and mimeType != 'application/vnd.google-apps.folder'",
          fields: `nextPageToken,files(${FIELDS})`,
          pageSize: String(PAGE_SIZE),
          orderBy: 'modifiedTime desc',
          ...(pageToken && { pageToken }),
        });
        const page = await http.json<{ files: DriveFile[]; nextPageToken?: string }>(
          `${API}/files?${params}`,
          {
            signal: ctx.signal,
          },
        );
        pageToken = page.nextPageToken;
        yield {
          upserts: page.files
            .filter((f) => isIndexable(f.mimeType))
            .map((f) => toSource(f, ctx, http)),
          deletions: [],
          // The full sync is finished when there is no next page.
          cursor: pageToken ? { pageToken } : { done: true },
        } satisfies SyncBatch;
      } while (pageToken);
    },

    async *incrementalSync(ctx, cursor) {
      const http = httpFor(ctx);
      let pageToken = (cursor as { pageToken: string }).pageToken;
      for (;;) {
        const params = new URLSearchParams({
          pageToken,
          fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FIELDS}))`,
          pageSize: String(PAGE_SIZE),
          includeRemoved: 'true',
        });
        const page = await http.json<{
          changes: { fileId: string; removed?: boolean; file?: DriveFile }[];
          nextPageToken?: string;
          newStartPageToken?: string;
        }>(`${API}/changes?${params}`, { signal: ctx.signal });

        const upserts: SourceDocument[] = [];
        const deletions: string[] = [];
        for (const c of page.changes) {
          if (c.removed || !c.file || c.file.trashed) deletions.push(c.fileId);
          else if (isIndexable(c.file.mimeType)) upserts.push(toSource(c.file, ctx, http));
        }
        const next = page.nextPageToken ?? page.newStartPageToken!;
        yield { upserts, deletions, cursor: { pageToken: next } };
        if (!page.nextPageToken) return;
        pageToken = page.nextPageToken;
      }
    },
  };
}

export type { GoogleCredentials };
