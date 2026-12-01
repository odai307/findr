import { htmlToText } from '../../ingestion/normalize.js';
import { googleSession, type GoogleClient } from '../google/oauth.js';
import { createConnectorHttp } from '../http.js';
import type { Connector, SourceDocument, SyncContext } from '../types.js';

/**
 * Gmail (design §7.4, §8.3). One document per email thread, visible only to the person who
 * connected it (mail is private), for the last 365 days, skipping spam and trash.
 * Bodies are cleaned before indexing: quoted earlier replies, signatures and unsubscribe footers
 * are removed, so search finds what was actually said in each message.
 * `gmail.readonly` is a restricted Google scope: in testing mode it works for up to 100 test users.
 */

export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const QUERY = 'newer_than:365d -in:spam -in:trash';

interface Part {
  mimeType: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string; size?: number };
  parts?: Part[];
}
interface Message {
  id: string;
  threadId: string;
  internalDate: string;
  labelIds?: string[];
  payload: Part;
}
interface Thread {
  id: string;
  historyId: string;
  messages: Message[];
}

const decode = (data: string) =>
  Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

const header = (m: Message, name: string) =>
  m.payload.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';

function findPart(part: Part, mimeType: string): Part | undefined {
  if (part.mimeType === mimeType && part.body?.data && !part.filename) return part;
  for (const child of part.parts ?? []) {
    const found = findPart(child, mimeType);
    if (found) return found;
  }
  return undefined;
}

/** Plain-text body, from text/plain if present, else converted from text/html. */
export function messageBody(m: Message): string {
  const plain = findPart(m.payload, 'text/plain');
  if (plain?.body?.data) return decode(plain.body.data);
  const html = findPart(m.payload, 'text/html');
  return html?.body?.data ? htmlToText(decode(html.body.data)) : '';
}

/** Removes quoted replies, signatures and footers (design §8.3). */
export function cleanEmailBody(body: string): string {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // "On Mon, 2 Feb 2026 at 10:14, Ama <ama@x.com> wrote:" (may wrap onto the next line)
    if (
      /^On .{5,200}(wrote|schrieb|a écrit):?\s*$/i.test(line) ||
      (/^On .{5,120}$/.test(line) && /wrote:\s*$/.test(lines[i + 1] ?? ''))
    )
      break;
    if (
      /^-{2,}\s*Original Message\s*-{2,}/i.test(line) ||
      (/^From: .+/.test(line) && /^(Sent|Date): /.test(lines[i + 1] ?? ''))
    )
      break;
    if (/^--\s*$/.test(line)) break; // signature separator
    if (/^(Sent from my |Get Outlook for )/i.test(line)) break;
    if (/unsubscribe|manage (your )?(email )?preferences/i.test(line) && i > lines.length - 8)
      break;
    if (line.startsWith('>')) continue; // inline quoting
    out.push(line);
  }
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const nameOf = (from: string) =>
  from
    .replace(/\s*<[^>]+>\s*$/, '')
    .replace(/^"|"$/g, '')
    .trim() || from;
const emailOf = (from: string) =>
  /<([^>]+)>/.exec(from)?.[1] ?? (from.includes('@') ? from.trim() : undefined);

export function threadToSource(thread: Thread, ctx: SyncContext): SourceDocument | null {
  const messages = [...thread.messages].sort(
    (a, b) => Number(a.internalDate) - Number(b.internalDate),
  );
  const first = messages[0];
  if (!first) return null;
  const last = messages.at(-1)!;
  const subject = header(first, 'Subject') || '(no subject)';
  const text = messages
    .map((m) => {
      const date = new Date(Number(m.internalDate)).toISOString().slice(0, 10);
      return `From: ${nameOf(header(m, 'From'))} · ${date}\n${cleanEmailBody(messageBody(m))}`;
    })
    .join('\n\n---\n\n');
  const from = header(first, 'From');
  const fromEmail = emailOf(from);
  return {
    externalId: thread.id,
    type: 'email',
    title: subject,
    url: `https://mail.google.com/mail/u/0/#all/${thread.id}`,
    author: { name: nameOf(from), ...(fromEmail && { email: fromEmail }) },
    container: first.labelIds?.includes('SENT') ? 'Sent' : 'Inbox',
    createdAt: new Date(Number(first.internalDate)),
    updatedAt: new Date(Number(last.internalDate)),
    // Mail is private to whoever connected it, even in a shared workspace.
    acl: [`user:${ctx.ownerUserId}`],
    revision: thread.historyId,
    content: { kind: 'text', text, format: 'plain' },
    metadata: { messages: messages.length },
  };
}

export function createGmailConnector(client: GoogleClient): Connector {
  const httpFor = (ctx: SyncContext) => {
    const session = googleSession(client, ctx);
    return createConnectorHttp({
      allowedHosts: ['gmail.googleapis.com'],
      ...(client.fetchImpl && { fetchImpl: client.fetchImpl }),
      auth: session.auth,
      onUnauthorized: session.onUnauthorized,
    });
  };

  async function getThread(http: ReturnType<typeof httpFor>, id: string, signal: AbortSignal) {
    try {
      return await http.json<Thread>(`${API}/threads/${id}?format=full`, { signal });
    } catch (err) {
      if (/HTTP 404/.test((err as Error).message)) return null;
      throw err;
    }
  }

  return {
    provider: 'gmail',

    async getIncrementalCursor(ctx) {
      const p = await httpFor(ctx).json<{ historyId: string }>(`${API}/profile`, {
        signal: ctx.signal,
      });
      return { historyId: p.historyId };
    },

    async *fullSync(ctx, resume) {
      const http = httpFor(ctx);
      let pageToken = (resume as { pageToken?: string } | undefined)?.pageToken;
      do {
        const params = new URLSearchParams({
          q: QUERY,
          maxResults: '50',
          ...(pageToken && { pageToken }),
        });
        const page = await http.json<{ threads?: { id: string }[]; nextPageToken?: string }>(
          `${API}/threads?${params}`,
          {
            signal: ctx.signal,
          },
        );
        const upserts: SourceDocument[] = [];
        for (const t of page.threads ?? []) {
          const thread = await getThread(http, t.id, ctx.signal);
          const doc = thread && threadToSource(thread, ctx);
          if (doc) upserts.push(doc);
        }
        pageToken = page.nextPageToken;
        yield { upserts, deletions: [], cursor: pageToken ? { pageToken } : { done: true } };
      } while (pageToken);
    },

    async *incrementalSync(ctx, cursor) {
      const http = httpFor(ctx);
      const start = (cursor as { historyId: string }).historyId;
      let pageToken: string | undefined;
      const threadIds = new Set<string>();
      let latest: string;
      do {
        const params = new URLSearchParams({
          startHistoryId: start,
          ...(pageToken && { pageToken }),
        });
        for (const t of ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved'])
          params.append('historyType', t);
        const page = await http.json<{
          history?: { messages?: { id: string; threadId: string }[] }[];
          historyId: string;
          nextPageToken?: string;
        }>(`${API}/history?${params}`, { signal: ctx.signal });
        for (const h of page.history ?? [])
          for (const m of h.messages ?? []) threadIds.add(m.threadId);
        latest = page.historyId;
        pageToken = page.nextPageToken;
      } while (pageToken);

      const upserts: SourceDocument[] = [];
      const deletions: string[] = [];
      for (const id of threadIds) {
        const thread = await getThread(http, id, ctx.signal);
        const inTrash = thread?.messages.every((m) =>
          m.labelIds?.some((l) => l === 'TRASH' || l === 'SPAM'),
        );
        const doc = thread && !inTrash ? threadToSource(thread, ctx) : null;
        if (doc) upserts.push(doc);
        else deletions.push(id);
      }
      yield { upserts, deletions, cursor: { historyId: latest } };
    },
  };
}
