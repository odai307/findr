import { eq, isNull } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanEmailBody, createGmailConnector } from '../src/connectors/gmail/index.js';
import { saveCredentials } from '../src/connections/credentials.js';
import { chunks, documents } from '../src/db/schema.js';
import { runSync } from '../src/ingestion/sync.js';
import { generateMasterKey } from '../src/shared/secrets.js';
import { countingEmbedder, createFixture, silentLog, type Fixture } from './ingestion-helpers.js';

const b64 = (s: string) => Buffer.from(s).toString('base64url');

describe('email cleaning', () => {
  it('drops quoted replies, signatures and footers', () => {
    const body = [
      'Hi Ama,',
      '',
      'Confirmed for March 15.',
      '',
      '--',
      'Lena Brandt | Harbor Logistics',
      '',
      'On Mon, 2 Feb 2026 at 10:14, Ama Mensah <ama@x.com> wrote:',
      '> Can you confirm the date?',
    ].join('\n');
    expect(cleanEmailBody(body)).toBe('Hi Ama,\n\nConfirmed for March 15.');
    expect(cleanEmailBody('Thanks!\n\nSent from my iPhone')).toBe('Thanks!');
    expect(cleanEmailBody('Reply above\n> quoted line\nmore')).toBe('Reply above\nmore');
  });
});

function fakeGmail() {
  const threads = new Map<string, object>();
  const history: { messages: { id: string; threadId: string }[] }[] = [];
  let historyId = 100;
  const msg = (
    id: string,
    threadId: string,
    from: string,
    subject: string,
    body: string,
    date: number,
    html = false,
  ) => ({
    id,
    threadId,
    internalDate: String(date),
    labelIds: ['INBOX'],
    payload: {
      mimeType: 'multipart/alternative',
      headers: [
        { name: 'From', value: from },
        { name: 'Subject', value: subject },
      ],
      parts: [
        html
          ? { mimeType: 'text/html', body: { data: b64(body) } }
          : { mimeType: 'text/plain', body: { data: b64(body) } },
      ],
    },
  });
  const fetchImpl = (async (input: string) => {
    const url = new URL(input);
    const path = url.pathname.replace('/gmail/v1/users/me', '');
    if (path === '/profile') return Response.json({ historyId: String(historyId) });
    if (path === '/threads')
      return Response.json({ threads: [...threads.keys()].map((id) => ({ id })) });
    const t = /^\/threads\/(.+)$/.exec(path);
    if (t) {
      const thread = threads.get(t[1]!);
      return thread ? Response.json(thread) : new Response('not found', { status: 404 });
    }
    if (path === '/history') {
      const from = Number(url.searchParams.get('startHistoryId'));
      return Response.json({ history: history.slice(from - 100), historyId: String(historyId) });
    }
    return new Response('nope', { status: 404 });
  }) as unknown as typeof fetch;
  return {
    fetchImpl,
    addThread(id: string, messages: object[]) {
      threads.set(id, { id, historyId: String(++historyId), messages });
      history.push({
        messages: messages.map((m) => ({ id: (m as { id: string }).id, threadId: id })),
      });
    },
    removeThread(id: string) {
      threads.delete(id);
      historyId++;
      history.push({ messages: [{ id: 'gone', threadId: id }] });
    },
    msg,
  };
}

describe('Gmail connector', () => {
  let fx: Fixture;
  const key = generateMasterKey();
  beforeEach(async () => {
    fx = await createFixture('gmail');
    await saveCredentials(fx.database.db, key, fx.connectionId, {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: Date.now() + 3_600_000,
      email: 'ama@example.com',
    });
  });
  afterEach(() => fx.database.close());

  it('indexes one private document per thread, cleaned, and follows history', async () => {
    const gmail = fakeGmail();
    gmail.addThread('t1', [
      gmail.msg(
        'm1',
        't1',
        'Lena Brandt <lena@harbor.example>',
        'Delivery date',
        'Can we move to March 22?\n\n--\nLena',
        1_770_000_000_000,
      ),
      gmail.msg(
        'm2',
        't1',
        'Ama Mensah <ama@example.com>',
        'Re: Delivery date',
        'We keep March 15.\n\nOn Tue Lena wrote:\n> Can we move',
        1_770_100_000_000,
      ),
    ]);
    gmail.addThread('t2', [
      gmail.msg(
        'm3',
        't2',
        'news@shop.example',
        'Weekly deals',
        '<p>Big <b>sale</b></p><p>Unsubscribe here</p>',
        1_770_000_000_000,
        true,
      ),
    ]);

    const connector = createGmailConnector({
      clientId: 'c',
      clientSecret: 's',
      fetchImpl: gmail.fetchImpl,
    });
    const deps = {
      db: fx.database.db,
      embedder: countingEmbedder().embedder,
      connectors: () => connector,
      log: silentLog,
      credentialsKey: key,
    };
    await runSync(deps, fx.connectionId, 'full');

    const docs = await fx.database.db.select().from(documents);
    const t1 = docs.find((d) => d.externalId === 't1')!;
    expect(t1).toMatchObject({ title: 'Delivery date', type: 'email', authorName: 'Lena Brandt' });
    const [c] = await fx.database.db.select().from(chunks).where(eq(chunks.documentId, t1.id));
    expect(c!.content).toContain('Can we move to March 22?');
    expect(c!.content).toContain('We keep March 15.');
    expect(c!.content).not.toContain('> Can we move');
    expect(c!.acl).toEqual([`user:${fx.userId}`]);
    const [c2] = await fx.database.db
      .select()
      .from(chunks)
      .where(eq(chunks.documentId, docs.find((d) => d.externalId === 't2')!.id));
    expect(c2!.content).toContain('Big sale');
    expect(c2!.content).not.toMatch(/Unsubscribe/);

    gmail.addThread('t3', [
      gmail.msg(
        'm4',
        't3',
        'Esi <esi@example.com>',
        'Budget approved',
        'Approved: $84,000.',
        1_770_200_000_000,
      ),
    ]);
    gmail.removeThread('t2');
    await runSync(deps, fx.connectionId, 'incremental');
    const live = await fx.database.db
      .select({ ext: documents.externalId })
      .from(documents)
      .where(isNull(documents.deletedAt));
    expect(live.map((d) => d.ext).sort()).toEqual(['t1', 't3']);
  });
});
