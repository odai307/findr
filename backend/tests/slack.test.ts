import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { keysForSlackEvent, slackToText } from '../src/connectors/slack/index.js';
import { createSlackEventQueue, createSlackLive } from '../src/connectors/slack/socket.js';
import { connections, documents, users } from '../src/db/schema.js';
import { createFakeEmbedder } from '../src/ingestion/embedder.js';
import { defaultConnectorRegistry } from '../src/connectors/registry.js';
import { generateMasterKey } from '../src/shared/secrets.js';
import { fakeSlack } from './fake-slack.js';
import { createTestApp, devLogin, type TestContext } from './helpers.js';
import { silentLog } from './ingestion-helpers.js';

describe('Slack helpers', () => {
  it('turns Slack markup into readable text', () => {
    const users = new Map([
      ['U1', { id: 'U1', name: 'ama', profile: { real_name: 'Ama Mensah' } }],
    ]);
    expect(
      slackToText('<@U1> see <#C9|design> and <https://x.example|the doc> &amp; <!here>', users),
    ).toBe('@Ama Mensah see #design and the doc (https://x.example) & @here');
  });

  it('maps events to the documents they affect', () => {
    const day = new Date(1_700_000_000 * 1000).toISOString().slice(0, 10);
    expect(keysForSlackEvent({ type: 'message', channel: 'C1', ts: '1700000000.0001' })).toEqual([
      `C1:day:${day}`,
      'C1:thread:1700000000.0001',
    ]);
    expect(
      keysForSlackEvent({
        type: 'message',
        channel: 'C1',
        ts: '1700000500.0001',
        thread_ts: '1700000000.0001',
      }),
    ).toEqual(['C1:thread:1700000000.0001', `C1:day:${day}`]);
    expect(keysForSlackEvent({ type: 'reaction_added', channel: 'C1', ts: '1' })).toEqual([]);
  });
});

describe('Slack connector', () => {
  let ctx: TestContext;
  let token: string;
  let ws: string;
  let connectionId: string;
  const slack = fakeSlack();
  const key = generateMasterKey();
  const as = () => ({ authorization: `Bearer ${token}` });
  const search = async (query: string, t = token) =>
    (
      await ctx.app.inject({
        method: 'POST',
        url: `/v1/workspaces/${ws}/search`,
        headers: { authorization: `Bearer ${t}` },
        payload: { query },
      })
    ).json().data as { title: string }[];
  const titles = async (q: string, t = token) => (await search(q, t)).map((h) => h.title);

  const parent = slack.ts(3, 9);
  beforeAll(async () => {
    slack.state.messages.C1 = [
      { ts: slack.ts(2, 9), user: 'U1', text: 'Morning! The Harbor demo moved to Thursday.' },
      { ts: slack.ts(2, 11), user: 'U2', text: 'Thanks <@U1>, noted.' },
      { ts: parent, user: 'U2', text: 'Who owns the zebra migration?' },
      { ts: slack.ts(3, 10), user: 'U1', text: 'I do, finishing Friday.', thread_ts: parent },
    ];
    slack.state.messages.C2 = [
      { ts: slack.ts(1, 9), user: 'U1', text: 'Board meeting moved; runway is 18 months.' },
    ];
    slack.state.messages.C3 = [
      { ts: slack.ts(1, 9), user: 'U2', text: 'Bot is not in this channel.' },
    ];

    ctx = await createTestApp({ CREDENTIALS_KEY: key }, { fetchImpl: slack.fetchImpl });
    token = (await devLogin(ctx.app, 'ama@example.com')).accessToken;
    ws = (await ctx.app.inject({ method: 'GET', url: '/v1/me', headers: as() })).json()
      .workspaces[0].id;
  }, 180_000);
  afterAll(() => ctx.close());

  async function waitIdle() {
    for (let i = 0; i < 600; i++) {
      const [c] = await ctx.database.db
        .select()
        .from(connections)
        .where(eq(connections.id, connectionId));
      if (
        c &&
        c.status !== 'syncing' &&
        (c.lastFullSyncAt || c.status === 'revoked' || c.status === 'error')
      )
        return c;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('sync did not finish');
  }

  it('rejects a malformed token, then connects with a valid one', async () => {
    const bad = await ctx.app.inject({
      method: 'POST',
      url: `/v1/workspaces/${ws}/connections/slack/token`,
      headers: as(),
      payload: { botToken: 'not-a-token' },
    });
    expect(bad.statusCode).toBe(400);
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/v1/workspaces/${ws}/connections/slack/token`,
      headers: as(),
      payload: { botToken: 'xoxb-123' },
    });
    expect(res.statusCode).toBe(201);
    connectionId = res.json().id;
    const conn = await waitIdle();
    expect(conn).toMatchObject({
      displayName: 'Slack (Tamarind)',
      visibility: 'workspace',
      status: 'active',
    });
  });

  it('indexes one document per thread and per channel-day (D1), only for channels the bot is in', async () => {
    const docs = await ctx.database.db
      .select()
      .from(documents)
      .where(eq(documents.connectionId, connectionId));
    const ids = docs.map((d) => d.externalId).sort();
    expect(ids).toHaveLength(3);
    expect(ids.filter((i) => i.startsWith('C1:day:'))).toHaveLength(1);
    expect(ids).toContain(`C1:thread:${parent}`);
    expect(ids.some((i) => i.startsWith('C3'))).toBe(false);
    const day = docs.find((d) => d.externalId.startsWith('C1:day:'))!;
    expect(day.title).toMatch(/^#general — \d{4}-\d{2}-\d{2}$/);
    expect(day.url).toMatch(/^https:\/\/tamarind\.slack\.com\/archives\/C1\/p\d+$/);
    expect(await titles('Harbor demo Thursday')).toContain(day.title);
  });

  it('shows private-channel messages only to verified channel members', async () => {
    // Ama signed in with dev login (unverified email): no group access yet (S2).
    expect((await titles('runway board meeting')).some((t) => t.startsWith('#leadership'))).toBe(
      false,
    );
    await ctx.database.db
      .update(users)
      .set({ emailVerifiedAt: new Date() })
      .where(eq(users.email, 'ama@example.com'));
    expect((await titles('runway board meeting')).some((t) => t.startsWith('#leadership'))).toBe(
      true,
    );
  });

  it('applies live events: a new reply updates its thread, a deleted day disappears', async () => {
    const deps = {
      db: ctx.database.db,
      embedder: createFakeEmbedder(),
      log: silentLog,
      connectors: defaultConnectorRegistry(undefined, slack.fetchImpl),
      credentialsKey: key,
    };
    const queue = createSlackEventQueue(deps, 10_000);

    const reply = {
      ts: slack.ts(0, 8),
      user: 'U2',
      text: 'Quokka checklist attached.',
      thread_ts: parent,
    };
    slack.state.messages.C1!.push(reply);
    queue.push(connectionId, { type: 'message', channel: 'C1', ...reply });

    // Both messages of the earlier day are deleted in Slack.
    const deletedDay = [slack.ts(2, 9), slack.ts(2, 11)];
    slack.state.messages.C1 = slack.state.messages.C1!.filter((m) => !deletedDay.includes(m.ts));
    queue.push(connectionId, {
      type: 'message',
      subtype: 'message_deleted',
      channel: 'C1',
      deleted_ts: deletedDay[0]!,
    });
    await queue.flushAll();

    expect((await titles('quokka checklist')).some((t) => t.startsWith('Thread in #general'))).toBe(
      true,
    );
    const live = await ctx.database.db
      .select()
      .from(documents)
      .where(eq(documents.connectionId, connectionId));
    const dayDocs = live.filter((d) => d.externalId.startsWith('C1:day:') && !d.deletedAt);
    expect(dayDocs).toHaveLength(0);
  });

  it('removes access as soon as someone leaves a private channel (S4)', async () => {
    const deps = {
      db: ctx.database.db,
      embedder: createFakeEmbedder(),
      log: silentLog,
      connectors: defaultConnectorRegistry(undefined, slack.fetchImpl),
      credentialsKey: key,
    };
    const queue = createSlackEventQueue(deps, 10_000);
    slack.state.members.C2 = [];
    queue.push(connectionId, { type: 'member_left_channel', channel: 'C2' });
    await queue.flushAll();
    expect((await titles('runway board meeting')).some((t) => t.startsWith('#leadership'))).toBe(
      false,
    );
  });

  it('acknowledges Socket Mode envelopes and queues their events', async () => {
    await ctx.database.db
      .update(connections)
      .set({ status: 'active' })
      .where(eq(connections.id, connectionId));
    // Reconnect with an app-level token so the live listener picks the connection up.
    await ctx.app.inject({
      method: 'POST',
      url: `/v1/workspaces/${ws}/connections/slack/token`,
      headers: as(),
      payload: { botToken: 'xoxb-123', appToken: 'xapp-456' },
    });
    await waitIdle();

    const sent: string[] = [];
    class FakeSocket extends EventTarget {
      static last: FakeSocket;
      constructor(readonly url: string) {
        super();
        FakeSocket.last = this;
      }
      send(data: string) {
        sent.push(data);
      }
      close() {
        this.dispatchEvent(new Event('close'));
      }
    }
    const fetchImpl = (async (input: string, init?: RequestInit) =>
      String(input).endsWith('apps.connections.open')
        ? Response.json({ ok: true, url: 'wss://wss.slack.example/link' })
        : slack.fetchImpl(input as never, init)) as unknown as typeof fetch;
    const live = createSlackLive(
      {
        db: ctx.database.db,
        embedder: createFakeEmbedder(),
        log: silentLog,
        connectors: defaultConnectorRegistry(undefined, fetchImpl),
        credentialsKey: key,
      },
      { fetchImpl, WebSocketImpl: FakeSocket as unknown as typeof WebSocket },
    );
    await live.refresh();
    expect(FakeSocket.last.url).toBe('wss://wss.slack.example/link');
    const msg = new MessageEvent('message', {
      data: JSON.stringify({
        envelope_id: 'env-1',
        type: 'events_api',
        payload: { event: { type: 'message', channel: 'C1', ts: '1.0' } },
      }),
    });
    FakeSocket.last.dispatchEvent(msg);
    expect(sent).toEqual([JSON.stringify({ envelope_id: 'env-1' })]);
    live.stop();
  });

  it('marks the connection revoked when Slack revokes the token', async () => {
    slack.state.revoked = true;
    await ctx.app.inject({
      method: 'POST',
      url: `/v1/workspaces/${ws}/connections/${connectionId}/sync`,
      headers: as(),
      payload: { kind: 'full' },
    });
    for (let i = 0; i < 600; i++) {
      const [c] = await ctx.database.db
        .select()
        .from(connections)
        .where(eq(connections.id, connectionId));
      if (c?.status === 'revoked') return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('connection was not marked revoked');
  });
});
