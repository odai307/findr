import { createHash } from 'node:crypto';
import { createConnectorHttp, type ConnectorHttp } from '../http.js';
import {
  ConnectorAuthError,
  ConnectorRateLimitError,
  type Connector,
  type GroupMembership,
  type SourceDocument,
  type SyncBatch,
  type SyncContext,
} from '../types.js';

/**
 * Slack (design §7.4, fix D1). Reads the channels the Findr bot has been added to.
 *
 * Documents have stable IDs so edits never duplicate or orphan anything:
 * - one per thread:                       `<channel>:thread:<parent ts>`
 * - one per channel per day (UTC) for messages outside threads: `<channel>:day:<YYYY-MM-DD>`
 *
 * Permissions: public channels are visible to the whole Findr workspace; private channels only
 * to their members (`group:slack:<channel id>`, members matched by verified email).
 * Live updates come over Socket Mode (socket.ts) and refresh just the affected documents; the
 * scheduled sync is the safety net.
 */

export const SLACK_BOT_SCOPES = [
  'channels:read',
  'channels:history',
  'groups:read',
  'groups:history',
  'users:read',
  'users:read.email',
];
const API = 'https://slack.com/api';
/** How far back the first sync reads. */
const HISTORY_DAYS = 365;

export interface SlackCredentials extends Record<string, unknown> {
  botToken: string;
  /** App-level token for Socket Mode (live updates). Optional. */
  appToken?: string;
  teamId: string;
  teamUrl: string;
}

interface SlackChannel {
  id: string;
  name: string;
  is_private: boolean;
  is_member: boolean;
  is_archived?: boolean;
}
interface SlackMessage {
  ts: string;
  user?: string;
  bot_id?: string;
  username?: string;
  text?: string;
  subtype?: string;
  thread_ts?: string;
  reply_count?: number;
  edited?: { ts: string };
}
interface SlackUser {
  id: string;
  deleted?: boolean;
  is_bot?: boolean;
  real_name?: string;
  name: string;
  profile?: { email?: string; real_name?: string; display_name?: string };
}

const SKIP_SUBTYPES = new Set([
  'channel_join',
  'channel_leave',
  'channel_purpose',
  'channel_topic',
  'channel_name',
  'thread_broadcast',
]);

export function slackApi(http: ConnectorHttp, signal?: AbortSignal) {
  return async function call<T>(
    method: string,
    params: Record<string, string | number | undefined> = {},
  ): Promise<T> {
    const qs = new URLSearchParams(
      Object.entries(params)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, String(v)]),
    );
    const res = await http.json<{ ok: boolean; error?: string } & T>(`${API}/${method}?${qs}`, {
      ...(signal && { signal }),
    });
    if (!res.ok) {
      if (
        [
          'invalid_auth',
          'token_revoked',
          'account_inactive',
          'not_authed',
          'token_expired',
        ].includes(res.error ?? '')
      ) {
        throw new ConnectorAuthError(`Slack: ${res.error}`);
      }
      if (res.error === 'ratelimited')
        throw new ConnectorRateLimitError('Slack rate limit', 60_000);
      throw new Error(`Slack ${method} failed: ${res.error}`);
    }
    return res;
  };
}

/** Slack's mrkdwn → readable text: mentions, channel links, URLs and HTML entities. */
export function slackToText(text: string, users: Map<string, SlackUser>): string {
  return text
    .replace(
      /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g,
      (_m, id: string) => `@${displayName(users.get(id)) ?? id}`,
    )
    .replace(/<#[A-Z0-9]+\|([^>]*)>/g, (_m, name: string) => `#${name}`)
    .replace(/<!(here|channel|everyone)>/g, '@$1')
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2 ($1)')
    .replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function displayName(u: SlackUser | undefined) {
  return u ? u.profile?.real_name || u.real_name || u.profile?.display_name || u.name : undefined;
}

const dayOf = (ts: string) => new Date(Number(ts) * 1000).toISOString().slice(0, 10);
const tsLink = (ts: string) => `p${ts.replace('.', '')}`;

export function createSlackConnector(opts: { fetchImpl?: typeof fetch } = {}): Connector & {
  refreshItems(ctx: SyncContext, keys: string[]): Promise<SyncBatch>;
} {
  const session = (ctx: SyncContext) => {
    const creds = ctx.credentials as SlackCredentials | null;
    if (!creds?.botToken) throw new ConnectorAuthError('This connection has no Slack token');
    const http = createConnectorHttp({
      allowedHosts: ['slack.com'],
      ...(opts.fetchImpl && { fetchImpl: opts.fetchImpl }),
      auth: async () => ({ Authorization: `Bearer ${creds.botToken}` }),
    });
    return { creds, call: slackApi(http, ctx.signal) };
  };

  async function listChannels(call: ReturnType<typeof slackApi>): Promise<SlackChannel[]> {
    const out: SlackChannel[] = [];
    let cursor: string | undefined;
    do {
      const r = await call<{
        channels: SlackChannel[];
        response_metadata?: { next_cursor?: string };
      }>('conversations.list', {
        types: 'public_channel,private_channel',
        exclude_archived: 'true',
        limit: 200,
        cursor,
      });
      out.push(...r.channels.filter((c) => c.is_member));
      cursor = r.response_metadata?.next_cursor || undefined;
    } while (cursor);
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  async function listUsers(call: ReturnType<typeof slackApi>): Promise<Map<string, SlackUser>> {
    const users = new Map<string, SlackUser>();
    let cursor: string | undefined;
    do {
      const r = await call<{ members: SlackUser[]; response_metadata?: { next_cursor?: string } }>(
        'users.list',
        { limit: 200, cursor },
      );
      for (const u of r.members) users.set(u.id, u);
      cursor = r.response_metadata?.next_cursor || undefined;
    } while (cursor);
    return users;
  }

  async function history(
    call: ReturnType<typeof slackApi>,
    channel: string,
    oldest: string,
    latest?: string,
  ) {
    const out: SlackMessage[] = [];
    let cursor: string | undefined;
    do {
      const r = await call<{
        messages: SlackMessage[];
        response_metadata?: { next_cursor?: string };
      }>('conversations.history', {
        channel,
        oldest,
        latest,
        inclusive: 'true',
        limit: 200,
        cursor,
      });
      out.push(...r.messages);
      cursor = r.response_metadata?.next_cursor || undefined;
    } while (cursor);
    return out.filter((m) => !SKIP_SUBTYPES.has(m.subtype ?? ''));
  }

  async function replies(call: ReturnType<typeof slackApi>, channel: string, ts: string) {
    const out: SlackMessage[] = [];
    let cursor: string | undefined;
    do {
      const r = await call<{
        messages: SlackMessage[];
        response_metadata?: { next_cursor?: string };
      }>('conversations.replies', {
        channel,
        ts,
        limit: 200,
        cursor,
      });
      out.push(...r.messages);
      cursor = r.response_metadata?.next_cursor || undefined;
    } while (cursor);
    return out.filter((m) => !SKIP_SUBTYPES.has(m.subtype ?? ''));
  }

  const isThreadParent = (m: SlackMessage) =>
    (m.reply_count ?? 0) > 0 && (!m.thread_ts || m.thread_ts === m.ts);
  const isReply = (m: SlackMessage) => Boolean(m.thread_ts) && m.thread_ts !== m.ts;

  function render(messages: SlackMessage[], users: Map<string, SlackUser>) {
    return [...messages]
      .sort((a, b) => Number(a.ts) - Number(b.ts))
      .map((m) => {
        const who = (m.user && displayName(users.get(m.user))) || m.username || 'Someone';
        return `${who}: ${slackToText(m.text ?? '', users)}`;
      })
      .join('\n');
  }

  function revisionOf(messages: SlackMessage[]) {
    const h = createHash('sha256');
    for (const m of messages) h.update(`${m.ts}:${m.edited?.ts ?? ''}:${m.text ?? ''};`);
    return h.digest('hex').slice(0, 16);
  }

  function build(
    ctx: SyncContext,
    creds: SlackCredentials,
    channel: SlackChannel,
    key: string,
    messages: SlackMessage[],
    users: Map<string, SlackUser>,
  ): SourceDocument {
    const sorted = [...messages].sort((a, b) => Number(a.ts) - Number(b.ts));
    const first = sorted[0]!;
    const last = sorted.at(-1)!;
    const author = first.user ? users.get(first.user) : undefined;
    const isThread = key.includes(':thread:');
    const firstText = slackToText(first.text ?? '', users)
      .replace(/\s+/g, ' ')
      .trim();
    return {
      externalId: key,
      type: 'message_thread',
      title: isThread
        ? `Thread in #${channel.name}: ${firstText.slice(0, 60)}${firstText.length > 60 ? '…' : ''}`
        : `#${channel.name} — ${dayOf(first.ts)}`,
      url: `${creds.teamUrl.replace(/\/$/, '')}/archives/${channel.id}/${tsLink(first.ts)}`,
      author: {
        ...(displayName(author) && { name: displayName(author)! }),
        ...(author?.profile?.email && { email: author.profile.email }),
      },
      container: `#${channel.name}`,
      createdAt: new Date(Number(first.ts) * 1000),
      updatedAt: new Date(Number(last.edited?.ts ?? last.ts) * 1000),
      acl: channel.is_private ? [`group:slack:${channel.id}`] : [`workspace:${ctx.workspaceId}`],
      revision: revisionOf(sorted),
      content: { kind: 'text', text: render(sorted, users), format: 'plain' },
    };
  }

  /** All documents for a set of channel messages: day buckets plus one per thread. */
  async function documentsFor(
    ctx: SyncContext,
    call: ReturnType<typeof slackApi>,
    creds: SlackCredentials,
    channel: SlackChannel,
    messages: SlackMessage[],
    users: Map<string, SlackUser>,
  ) {
    const days = new Map<string, SlackMessage[]>();
    const docs: SourceDocument[] = [];
    for (const m of messages) {
      if (isReply(m)) continue;
      if (isThreadParent(m)) {
        const thread = await replies(call, channel.id, m.ts);
        docs.push(build(ctx, creds, channel, `${channel.id}:thread:${m.ts}`, thread, users));
      } else {
        const day = dayOf(m.ts);
        days.set(day, [...(days.get(day) ?? []), m]);
      }
    }
    for (const [day, msgs] of days)
      docs.push(build(ctx, creds, channel, `${channel.id}:day:${day}`, msgs, users));
    return docs;
  }

  return {
    provider: 'slack',

    async getIncrementalCursor() {
      return { since: String(Math.floor(Date.now() / 1000)) };
    },

    async *fullSync(ctx, resume) {
      const { creds, call } = session(ctx);
      const [channels, users] = await Promise.all([listChannels(call), listUsers(call)]);
      const done = (resume as { channels?: number } | undefined)?.channels ?? 0;
      const oldest = String(Math.floor(Date.now() / 1000) - HISTORY_DAYS * 86_400);
      for (let i = done; i < channels.length; i++) {
        const channel = channels[i]!;
        const messages = await history(call, channel.id, oldest);
        yield {
          upserts: await documentsFor(ctx, call, creds, channel, messages, users),
          deletions: [],
          cursor: { channels: i + 1 },
        };
      }
      if (channels.length === 0) yield { upserts: [], deletions: [], cursor: { channels: 0 } };
    },

    /**
     * New activity since the last run. Every day and thread touched since then is rebuilt in full,
     * so edits and new replies to recent threads are picked up. Live events handle older ones.
     */
    async *incrementalSync(ctx, cursor) {
      const { creds, call } = session(ctx);
      const since = (cursor as { since: string }).since;
      const next = String(Math.floor(Date.now() / 1000));
      const [channels, users] = await Promise.all([listChannels(call), listUsers(call)]);
      for (const channel of channels) {
        const recent = await history(call, channel.id, since);
        if (!recent.length) continue;
        const touchedDays = new Set(
          recent.filter((m) => !isReply(m) && !isThreadParent(m)).map((m) => dayOf(m.ts)),
        );
        const docs: SourceDocument[] = [];
        for (const day of touchedDays) {
          const start = String(Date.parse(`${day}T00:00:00Z`) / 1000);
          const end = String(Date.parse(`${day}T00:00:00Z`) / 1000 + 86_400);
          const all = (await history(call, channel.id, start, end)).filter(
            (m) => !isReply(m) && !isThreadParent(m),
          );
          if (all.length)
            docs.push(build(ctx, creds, channel, `${channel.id}:day:${day}`, all, users));
        }
        for (const parent of recent.filter(isThreadParent)) {
          docs.push(
            build(
              ctx,
              creds,
              channel,
              `${channel.id}:thread:${parent.ts}`,
              await replies(call, channel.id, parent.ts),
              users,
            ),
          );
        }
        yield { upserts: docs, deletions: [], cursor: { since } };
      }
      yield { upserts: [], deletions: [], cursor: { since: next } };
    },

    /** Private channels and who is in them (by email), for group permissions (fix S4). */
    async listGroups(ctx): Promise<GroupMembership[]> {
      const { call } = session(ctx);
      const [channels, users] = await Promise.all([listChannels(call), listUsers(call)]);
      const groups: GroupMembership[] = [];
      for (const channel of channels.filter((c) => c.is_private)) {
        const ids: string[] = [];
        let cursor: string | undefined;
        do {
          const r = await call<{ members: string[]; response_metadata?: { next_cursor?: string } }>(
            'conversations.members',
            {
              channel: channel.id,
              limit: 500,
              cursor,
            },
          );
          ids.push(...r.members);
          cursor = r.response_metadata?.next_cursor || undefined;
        } while (cursor);
        groups.push({
          principal: `group:slack:${channel.id}`,
          emails: ids
            .map((id) => users.get(id)?.profile?.email)
            .filter((e): e is string => Boolean(e)),
        });
      }
      return groups;
    },

    /** Rebuilds specific documents (from live events). A day or thread with nothing left is deleted. */
    async refreshItems(ctx, keys) {
      const { creds, call } = session(ctx);
      const [channels, users] = await Promise.all([listChannels(call), listUsers(call)]);
      const byId = new Map(channels.map((c) => [c.id, c]));
      const upserts: SourceDocument[] = [];
      const deletions: string[] = [];
      for (const key of new Set(keys)) {
        const [channelId, kind, value] = key.split(':') as [string, 'day' | 'thread', string];
        const channel = byId.get(channelId);
        if (!channel) continue;
        let messages: SlackMessage[];
        if (kind === 'thread') {
          messages = await replies(call, channelId, value).catch(() => []);
        } else {
          const start = Date.parse(`${value}T00:00:00Z`) / 1000;
          messages = (await history(call, channelId, String(start), String(start + 86_400))).filter(
            (m) => !isReply(m) && !isThreadParent(m),
          );
        }
        if (messages.length) upserts.push(build(ctx, creds, channel, key, messages, users));
        else deletions.push(key);
      }
      return { upserts, deletions, cursor: null };
    },
  };
}

/** Checks a pasted bot token with Slack and identifies the workspace. */
export async function verifySlackToken(values: Record<string, string>, fetchImpl: typeof fetch) {
  const botToken = values.botToken ?? '';
  if (!botToken.startsWith('xoxb-')) throw new Error('The bot token should start with xoxb-.');
  if (values.appToken && !values.appToken.startsWith('xapp-')) {
    throw new Error('The app-level token should start with xapp-.');
  }
  const res = await fetchImpl(`${API}/auth.test`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${botToken}` },
  });
  const me = (await res.json()) as {
    ok: boolean;
    error?: string;
    team_id: string;
    team: string;
    url: string;
  };
  if (!me.ok) throw new Error(`Slack rejected the token (${me.error}).`);
  const credentials: SlackCredentials = {
    botToken,
    teamId: me.team_id,
    teamUrl: me.url,
    ...(values.appToken && { appToken: values.appToken }),
  };
  return { externalAccountId: me.team_id, displayName: `Slack (${me.team})`, credentials };
}

/** Which documents a Slack event affects (keys for refreshItems). */
export function keysForSlackEvent(event: {
  type: string;
  subtype?: string;
  channel?: string;
  ts?: string;
  thread_ts?: string;
  message?: { ts: string; thread_ts?: string };
  previous_message?: { ts: string; thread_ts?: string };
  deleted_ts?: string;
}): string[] {
  if (event.type !== 'message' || !event.channel) return [];
  const m = event.message ??
    event.previous_message ?? {
      ts: event.deleted_ts ?? event.ts ?? '',
      ...(event.thread_ts && { thread_ts: event.thread_ts }),
    };
  if (!m.ts) return [];
  const keys: string[] = [];
  if (m.thread_ts && m.thread_ts !== m.ts) {
    // A reply: rebuild its thread, and the parent's day (the parent moves into the thread doc).
    keys.push(
      `${event.channel}:thread:${m.thread_ts}`,
      `${event.channel}:day:${dayOf(m.thread_ts)}`,
    );
  } else {
    keys.push(`${event.channel}:day:${dayOf(m.ts)}`, `${event.channel}:thread:${m.ts}`);
  }
  return keys;
}
