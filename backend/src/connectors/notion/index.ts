import { createConnectorHttp } from '../http.js';
import {
  ConnectorAuthError,
  type Connector,
  type SourceDocument,
  type SyncContext,
} from '../types.js';

/**
 * Notion (design §7.4). Reads every page shared with the Findr integration and turns its blocks
 * into Markdown (headings kept, toggles flattened, empty blocks skipped).
 *
 * Notion's API doesn't say who can see a page, so pages are visible to the person who connected
 * Notion, or to the whole workspace if they share the connection.
 * Incremental sync re-reads pages edited since the last run (Notion has no change feed).
 */

const API = 'https://api.notion.com/v1';
const VERSION = '2022-06-28';
/** Nested blocks deeper than this are skipped (keeps very large pages bounded). */
const MAX_DEPTH = 3;

export interface NotionCredentials extends Record<string, unknown> {
  token: string;
}

interface RichText {
  plain_text: string;
}
interface NotionPage {
  id: string;
  url: string;
  created_time: string;
  last_edited_time: string;
  archived?: boolean;
  in_trash?: boolean;
  properties: Record<string, { type: string; title?: RichText[] }>;
}
interface NotionBlock {
  id: string;
  type: string;
  has_children: boolean;
  [type: string]: unknown;
}

const plain = (rt: RichText[] | undefined) => (rt ?? []).map((t) => t.plain_text).join('');

export function pageTitle(page: NotionPage): string {
  const title = Object.values(page.properties).find((p) => p.type === 'title');
  return plain(title?.title) || 'Untitled';
}

/** One block to a Markdown line ('' for blocks with no text). */
export function blockToMarkdown(block: NotionBlock, depth = 0): string {
  const data = block[block.type] as
    | { rich_text?: RichText[]; checked?: boolean; language?: string; cells?: RichText[][] }
    | undefined;
  const text = plain(data?.rich_text);
  const indent = '  '.repeat(depth);
  switch (block.type) {
    case 'heading_1':
      return `# ${text}`;
    case 'heading_2':
      return `## ${text}`;
    case 'heading_3':
      return `### ${text}`;
    case 'bulleted_list_item':
    case 'toggle':
      return text ? `${indent}- ${text}` : '';
    case 'numbered_list_item':
      return text ? `${indent}1. ${text}` : '';
    case 'to_do':
      return text ? `${indent}- [${data?.checked ? 'x' : ' '}] ${text}` : '';
    case 'quote':
    case 'callout':
      return text ? `> ${text}` : '';
    case 'code':
      return text ? `\`\`\`${data?.language ?? ''}\n${text}\n\`\`\`` : '';
    case 'table_row':
      return `| ${(data?.cells ?? []).map((c) => plain(c).replace(/\|/g, '\\|')).join(' | ')} |`;
    case 'paragraph':
      return text;
    default:
      return text;
  }
}

export function createNotionConnector(opts: { fetchImpl?: typeof fetch } = {}): Connector {
  const httpFor = (ctx: SyncContext) => {
    const creds = ctx.credentials as NotionCredentials | null;
    if (!creds?.token) throw new ConnectorAuthError('This connection has no Notion token');
    return createConnectorHttp({
      allowedHosts: ['api.notion.com'],
      ...(opts.fetchImpl && { fetchImpl: opts.fetchImpl }),
      auth: async () => ({ Authorization: `Bearer ${creds.token}`, 'Notion-Version': VERSION }),
    });
  };

  async function pageMarkdown(
    http: ReturnType<typeof httpFor>,
    pageId: string,
    signal: AbortSignal,
  ) {
    const lines: string[] = [];
    let tableHeaderDone = false;
    async function walk(blockId: string, depth: number) {
      let cursor: string | undefined;
      do {
        const qs = new URLSearchParams({
          page_size: '100',
          ...(cursor && { start_cursor: cursor }),
        });
        const r = await http.json<{
          results: NotionBlock[];
          has_more: boolean;
          next_cursor: string | null;
        }>(`${API}/blocks/${blockId}/children?${qs}`, { signal });
        for (const block of r.results) {
          if (block.type === 'child_page' || block.type === 'child_database') continue;
          if (block.type === 'table') tableHeaderDone = false;
          const line = blockToMarkdown(block, depth);
          if (line) {
            lines.push(line);
            if (block.type === 'table_row' && !tableHeaderDone) {
              const cols = ((block.table_row as { cells?: unknown[] })?.cells ?? []).length;
              lines.push(`| ${Array(cols).fill('---').join(' | ')} |`);
              tableHeaderDone = true;
            }
          }
          if (block.has_children && depth < MAX_DEPTH) {
            await walk(
              block.id,
              block.type === 'table'
                ? depth
                : depth + (block.type.includes('list') || block.type === 'toggle' ? 1 : 0),
            );
          }
        }
        cursor = r.has_more && r.next_cursor ? r.next_cursor : undefined;
      } while (cursor);
    }
    await walk(pageId, 0);
    // Table rows belong together on consecutive lines; everything else is its own paragraph.
    return lines.reduce((acc, line, i) => {
      if (i === 0) return line;
      const tight = line.startsWith('|') && lines[i - 1]!.startsWith('|');
      const listy = /^\s*(- |1\. )/.test(line) && /^\s*(- |1\. )/.test(lines[i - 1]!);
      return acc + (tight || listy ? '\n' : '\n\n') + line;
    }, '');
  }

  async function toSource(
    http: ReturnType<typeof httpFor>,
    page: NotionPage,
    ctx: SyncContext,
  ): Promise<SourceDocument> {
    return {
      externalId: page.id,
      type: 'page',
      title: pageTitle(page),
      url: page.url,
      container: 'Notion',
      createdAt: new Date(page.created_time),
      updatedAt: new Date(page.last_edited_time),
      acl:
        ctx.visibility === 'workspace'
          ? [`workspace:${ctx.workspaceId}`]
          : [`user:${ctx.ownerUserId}`],
      revision: `${page.last_edited_time}:${ctx.visibility}`,
      content: {
        kind: 'text',
        text: await pageMarkdown(http, page.id, ctx.signal),
        format: 'markdown',
      },
    };
  }

  async function* pages(
    http: ReturnType<typeof httpFor>,
    ctx: SyncContext,
    start?: string,
    since?: string,
  ) {
    let cursor = start;
    for (;;) {
      const r = await http.json<{
        results: NotionPage[];
        has_more: boolean;
        next_cursor: string | null;
      }>(`${API}/search`, {
        method: 'POST',
        json: {
          filter: { property: 'object', value: 'page' },
          sort: { direction: 'descending', timestamp: 'last_edited_time' },
          page_size: 25,
          ...(cursor && { start_cursor: cursor }),
        },
        signal: ctx.signal,
      });
      const fresh = since ? r.results.filter((p) => p.last_edited_time > since) : r.results;
      const next = r.has_more && r.next_cursor ? r.next_cursor : undefined;
      const reachedOld = Boolean(since) && fresh.length < r.results.length;
      yield { pages: fresh, next: reachedOld ? undefined : next };
      if (!next || reachedOld) return;
      cursor = next;
    }
  }

  return {
    provider: 'notion',

    async getIncrementalCursor() {
      return { since: new Date().toISOString() };
    },

    async *fullSync(ctx, resume) {
      const http = httpFor(ctx);
      for await (const page of pages(
        http,
        ctx,
        (resume as { cursor?: string } | undefined)?.cursor,
      )) {
        const upserts: SourceDocument[] = [];
        const deletions: string[] = [];
        for (const p of page.pages) {
          if (p.archived || p.in_trash) deletions.push(p.id);
          else upserts.push(await toSource(http, p, ctx));
        }
        yield { upserts, deletions, cursor: page.next ? { cursor: page.next } : { done: true } };
      }
    },

    async *incrementalSync(ctx, cursor) {
      const http = httpFor(ctx);
      const since = (cursor as { since: string }).since;
      const next = new Date().toISOString();
      for await (const page of pages(http, ctx, undefined, since)) {
        const upserts: SourceDocument[] = [];
        const deletions: string[] = [];
        for (const p of page.pages) {
          if (p.archived || p.in_trash) deletions.push(p.id);
          else upserts.push(await toSource(http, p, ctx));
        }
        yield { upserts, deletions, cursor: { since } };
      }
      yield { upserts: [], deletions: [], cursor: { since: next } };
    },
  };
}

/** Checks a pasted Notion integration token and finds the workspace name. */
export async function verifyNotionToken(values: Record<string, string>, fetchImpl: typeof fetch) {
  const token = values.token ?? '';
  if (!/^(secret_|ntn_)/.test(token))
    throw new Error('A Notion integration token starts with ntn_ or secret_.');
  const res = await fetchImpl(`${API}/users/me`, {
    headers: { Authorization: `Bearer ${token}`, 'Notion-Version': VERSION },
  });
  if (!res.ok) throw new Error('Notion rejected the token.');
  const me = (await res.json()) as { id: string; bot?: { workspace_name?: string } };
  return {
    externalAccountId: me.id,
    displayName: `Notion (${me.bot?.workspace_name ?? 'workspace'})`,
    credentials: { token } satisfies NotionCredentials,
  };
}
