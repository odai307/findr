import { and, eq, isNotNull } from 'drizzle-orm';
import { openCredentials } from '../../connections/credentials.js';
import { connections } from '../../db/schema.js';
import { applyItems, refreshGroups, type SyncDeps } from '../../ingestion/sync.js';
import { keysForSlackEvent, type SlackCredentials } from './index.js';

/**
 * Live Slack updates over Socket Mode: Slack pushes events to Findr over a WebSocket that Findr
 * opens, so no public URL is needed (works on a laptop). Every active Slack connection with an
 * app-level token gets one socket. Events are batched for 2 s, then only the affected
 * days/threads are re-indexed; membership changes update permissions right away (fix S4).
 */

export interface SlackEvent {
  type: string;
  subtype?: string;
  channel?: string;
  ts?: string;
  thread_ts?: string;
  message?: { ts: string; thread_ts?: string };
  previous_message?: { ts: string; thread_ts?: string };
  deleted_ts?: string;
}

const MEMBERSHIP_EVENTS = new Set([
  'member_joined_channel',
  'member_left_channel',
  'group_left',
  'channel_left',
]);

/** Collects events per connection and applies them in one go after a short pause. */
export function createSlackEventQueue(deps: SyncDeps, delayMs = 2000) {
  const pending = new Map<string, { keys: Set<string>; groups: boolean; timer: NodeJS.Timeout }>();

  async function flush(connectionId: string) {
    const item = pending.get(connectionId);
    pending.delete(connectionId);
    if (!item) return;
    try {
      if (item.groups) await refreshGroups(deps, connectionId);
      if (item.keys.size) await applyItems(deps, connectionId, [...item.keys]);
    } catch (err) {
      deps.log.warn(
        { err, connectionId },
        'Applying Slack events failed; the scheduled sync will catch up',
      );
    }
  }

  return {
    push(connectionId: string, event: SlackEvent) {
      let item = pending.get(connectionId);
      if (!item) {
        item = {
          keys: new Set(),
          groups: false,
          timer: setTimeout(() => void flush(connectionId), delayMs),
        };
        pending.set(connectionId, item);
      }
      if (MEMBERSHIP_EVENTS.has(event.type)) item.groups = true;
      for (const key of keysForSlackEvent(event)) item.keys.add(key);
    },
    /** Applies everything waiting now (tests, shutdown). */
    async flushAll() {
      for (const [id, item] of [...pending]) {
        clearTimeout(item.timer);
        await flush(id);
      }
    },
    stop() {
      for (const item of pending.values()) clearTimeout(item.timer);
      pending.clear();
    },
  };
}

interface Envelope {
  envelope_id?: string;
  type: 'hello' | 'events_api' | 'disconnect' | string;
  payload?: { event?: SlackEvent };
}

/** Keeps one Socket Mode connection open per Slack connection that has an app-level token. */
export function createSlackLive(
  deps: SyncDeps,
  opts: { fetchImpl?: typeof fetch; WebSocketImpl?: typeof WebSocket } = {},
) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const WS = opts.WebSocketImpl ?? globalThis.WebSocket;
  const queue = createSlackEventQueue(deps);
  const sockets = new Map<string, { close: () => void }>();
  let stopped = false;

  async function open(connectionId: string, appToken: string, attempt = 0): Promise<void> {
    if (stopped) return;
    const res = await fetchImpl('https://slack.com/api/apps.connections.open', {
      method: 'POST',
      headers: { Authorization: `Bearer ${appToken}` },
    });
    const body = (await res.json()) as { ok: boolean; url?: string; error?: string };
    if (!body.ok || !body.url) throw new Error(`Socket Mode unavailable: ${body.error}`);

    const ws = new WS(body.url);
    let closedByUs = false;
    sockets.set(connectionId, {
      close: () => {
        closedByUs = true;
        ws.close();
      },
    });
    ws.addEventListener('message', (msg) => {
      let env: Envelope;
      try {
        env = JSON.parse(String(msg.data)) as Envelope;
      } catch {
        return;
      }
      // Slack expects an acknowledgement for every envelope within 3 s.
      if (env.envelope_id) ws.send(JSON.stringify({ envelope_id: env.envelope_id }));
      if (env.type === 'events_api' && env.payload?.event)
        queue.push(connectionId, env.payload.event);
      if (env.type === 'disconnect') ws.close(); // Slack asks us to reconnect.
    });
    ws.addEventListener('close', () => {
      sockets.delete(connectionId);
      if (closedByUs || stopped) return;
      const wait = Math.min(60_000, 1000 * 2 ** attempt);
      setTimeout(() => void open(connectionId, appToken, attempt + 1).catch(() => undefined), wait);
    });
  }

  return {
    queue,
    /** Opens sockets for new Slack connections and closes ones that were removed or paused. */
    async refresh() {
      if (stopped || !WS) return;
      const rows = await deps.db
        .select({
          id: connections.id,
          status: connections.status,
          creds: connections.encryptedCredentials,
        })
        .from(connections)
        .where(and(eq(connections.provider, 'slack'), isNotNull(connections.encryptedCredentials)));
      const wanted = new Map<string, string>();
      for (const r of rows) {
        if (r.status === 'paused' || r.status === 'revoked') continue;
        try {
          const creds = openCredentials(deps.credentialsKey, r.creds) as SlackCredentials | null;
          if (creds?.appToken) wanted.set(r.id, creds.appToken);
        } catch {
          // Undecryptable credentials (key changed): skip; the sync marks the connection.
        }
      }
      for (const [id, s] of sockets) if (!wanted.has(id)) s.close();
      for (const [id, token] of wanted) {
        if (!sockets.has(id)) {
          await open(id, token).catch((err: unknown) =>
            deps.log.warn(
              { err: (err as Error).message, connectionId: id },
              'Slack live updates unavailable',
            ),
          );
        }
      }
    },
    stop() {
      stopped = true;
      queue.stop();
      for (const s of sockets.values()) s.close();
      sockets.clear();
    },
  };
}
