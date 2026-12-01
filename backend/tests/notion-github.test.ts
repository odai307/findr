import { eq, isNull } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGitHubConnector, verifyGitHubToken } from '../src/connectors/github/index.js';
import {
  blockToMarkdown,
  createNotionConnector,
  verifyNotionToken,
} from '../src/connectors/notion/index.js';
import { saveCredentials } from '../src/connections/credentials.js';
import { chunks, connections, documents } from '../src/db/schema.js';
import { runSync } from '../src/ingestion/sync.js';
import { generateMasterKey } from '../src/shared/secrets.js';
import { countingEmbedder, createFixture, silentLog, type Fixture } from './ingestion-helpers.js';

const rt = (text: string) => [{ plain_text: text }];
const key = generateMasterKey();

function json(handler: (url: URL, init: RequestInit) => unknown) {
  return (async (input: string, init: RequestInit = {}) => {
    const out = handler(new URL(input), init);
    if (out instanceof Response) return out;
    return typeof out === 'string' ? new Response(out) : Response.json(out);
  }) as unknown as typeof fetch;
}

describe('Notion', () => {
  let fx: Fixture;
  beforeEach(async () => {
    fx = await createFixture('notion');
    await saveCredentials(fx.database.db, key, fx.connectionId, { token: 'ntn_x' });
  });
  afterEach(() => fx.database.close());

  it('converts blocks to Markdown', () => {
    expect(
      blockToMarkdown({
        id: '1',
        type: 'heading_2',
        has_children: false,
        heading_2: { rich_text: rt('Goals') },
      }),
    ).toBe('## Goals');
    expect(
      blockToMarkdown({
        id: '1',
        type: 'to_do',
        has_children: false,
        to_do: { rich_text: rt('Ship'), checked: true },
      }),
    ).toBe('- [x] Ship');
    expect(
      blockToMarkdown({
        id: '1',
        type: 'paragraph',
        has_children: false,
        paragraph: { rich_text: [] },
      }),
    ).toBe('');
  });

  it('verifies tokens', async () => {
    await expect(verifyNotionToken({ token: 'nope' }, fetch)).rejects.toThrow(/ntn_/);
    const ok = await verifyNotionToken(
      { token: 'ntn_abc' },
      json(() => ({ id: 'bot-1', bot: { workspace_name: 'Tamarind' } })),
    );
    expect(ok).toMatchObject({ externalAccountId: 'bot-1', displayName: 'Notion (Tamarind)' });
  });

  it('indexes pages with nested blocks; permissions follow the connection', async () => {
    let edited = '2026-11-20T10:00:00.000Z';
    const fetchImpl = json((url) => {
      if (url.pathname === '/v1/search') {
        return {
          results: [
            {
              id: 'p1',
              url: 'https://notion.so/p1',
              created_time: '2026-10-01T00:00:00.000Z',
              last_edited_time: edited,
              properties: { Name: { type: 'title', title: rt('Onboarding checklist') } },
            },
          ],
          has_more: false,
          next_cursor: null,
        };
      }
      if (url.pathname === '/v1/blocks/p1/children') {
        return {
          results: [
            {
              id: 'b1',
              type: 'heading_1',
              has_children: false,
              heading_1: { rich_text: rt('Week one') },
            },
            {
              id: 'b2',
              type: 'toggle',
              has_children: true,
              toggle: { rich_text: rt('Laptop setup') },
            },
          ],
          has_more: false,
          next_cursor: null,
        };
      }
      if (url.pathname === '/v1/blocks/b2/children') {
        return {
          results: [
            {
              id: 'b3',
              type: 'bulleted_list_item',
              has_children: false,
              bulleted_list_item: { rich_text: rt('Enable disk encryption') },
            },
          ],
          has_more: false,
          next_cursor: null,
        };
      }
      return new Response('nope', { status: 404 });
    });
    const connector = createNotionConnector({ fetchImpl });
    const { embedder, counter } = countingEmbedder();
    const deps = {
      db: fx.database.db,
      embedder,
      connectors: () => connector,
      log: silentLog,
      credentialsKey: key,
    };
    await fx.database.db
      .update(connections)
      .set({ visibility: 'personal' })
      .where(eq(connections.id, fx.connectionId));
    await runSync(deps, fx.connectionId, 'full');

    const [c] = await fx.database.db.select().from(chunks);
    expect(c!.content).toContain('# Week one');
    expect(c!.content).toContain('- Laptop setup\n  - Enable disk encryption');
    expect(c!.acl).toEqual([`user:${fx.userId}`]);

    // Sharing the connection re-indexes with workspace permissions, without re-embedding.
    const embedded = counter.texts;
    await fx.database.db
      .update(connections)
      .set({ visibility: 'workspace', syncState: {} })
      .where(eq(connections.id, fx.connectionId));
    await runSync(deps, fx.connectionId, 'full');
    const [c2] = await fx.database.db.select().from(chunks);
    expect(c2!.acl).toEqual([`workspace:${fx.workspaceId}`]);
    expect(counter.texts).toBe(embedded);

    edited = new Date(Date.now() + 60_000).toISOString(); // edited after the last sync
    await runSync(deps, fx.connectionId, 'incremental');
    expect((await fx.database.db.select().from(documents))[0]!.sourceUpdatedAt?.toISOString()).toBe(
      edited,
    );
  });
});

describe('GitHub', () => {
  let fx: Fixture;
  beforeEach(async () => {
    fx = await createFixture('github');
    await saveCredentials(fx.database.db, key, fx.connectionId, {
      token: 'github_pat_x',
      login: 'ama',
    });
  });
  afterEach(() => fx.database.close());

  it('verifies tokens', async () => {
    await expect(verifyGitHubToken({ token: 'oops' }, fetch)).rejects.toThrow(/github_pat_/);
    const ok = await verifyGitHubToken(
      { token: 'github_pat_1' },
      json(() => ({ id: 7, login: 'ama' })),
    );
    expect(ok).toMatchObject({ externalAccountId: '7', displayName: 'GitHub (ama)' });
  });

  it('indexes READMEs, issues and PRs with comments; private repos stay with the owner', async () => {
    const fetchImpl = json((url) => {
      const p = url.pathname;
      if (p === '/user/repos') {
        return [
          {
            id: 1,
            full_name: 'tamarind/router',
            private: true,
            html_url: 'https://github.com/tamarind/router',
            pushed_at: '2026-11-20T00:00:00Z',
            created_at: '2025-01-01T00:00:00Z',
          },
          {
            id: 2,
            full_name: 'tamarind/docs',
            private: false,
            html_url: 'https://github.com/tamarind/docs',
            pushed_at: '2026-11-19T00:00:00Z',
            created_at: '2025-01-01T00:00:00Z',
          },
        ];
      }
      if (p === '/repos/tamarind/router/readme') return '# Router\n\nComputes delivery routes.';
      if (p === '/repos/tamarind/docs/readme') return new Response('not found', { status: 404 });
      if (p === '/repos/tamarind/router/issues') {
        return [
          {
            number: 12,
            title: 'Optimizer times out on 500 stops',
            body: 'Repro attached.',
            html_url: 'https://github.com/tamarind/router/issues/12',
            state: 'open',
            user: { login: 'kofi' },
            created_at: '2026-11-01T00:00:00Z',
            updated_at: '2026-11-02T00:00:00Z',
            comments: 1,
            comments_url: 'https://api.github.com/repos/tamarind/router/issues/12/comments',
            labels: [{ name: 'bug' }],
          },
        ];
      }
      if (p === '/repos/tamarind/router/issues/12/comments')
        return [
          {
            user: { login: 'ama' },
            body: 'Caching should fix it.',
            created_at: '2026-11-02T00:00:00Z',
          },
        ];
      if (p === '/repos/tamarind/docs/issues') {
        return [
          {
            number: 3,
            title: 'Add onboarding page',
            body: null,
            html_url: 'https://github.com/tamarind/docs/pull/3',
            state: 'closed',
            user: { login: 'priya' },
            created_at: '2026-11-01T00:00:00Z',
            updated_at: '2026-11-01T00:00:00Z',
            comments: 0,
            comments_url: '',
            pull_request: {},
          },
        ];
      }
      return new Response('nope', { status: 404 });
    });
    const connector = createGitHubConnector({ fetchImpl });
    await fx.database.db
      .update(connections)
      .set({ visibility: 'personal' })
      .where(eq(connections.id, fx.connectionId));
    await runSync(
      {
        db: fx.database.db,
        embedder: countingEmbedder().embedder,
        connectors: () => connector,
        log: silentLog,
        credentialsKey: key,
      },
      fx.connectionId,
      'full',
    );

    const docs = await fx.database.db.select().from(documents).where(isNull(documents.deletedAt));
    expect(docs.map((d) => d.externalId).sort()).toEqual([
      'tamarind/docs#3',
      'tamarind/router#12',
      'tamarind/router:README',
    ]);
    const issue = docs.find((d) => d.externalId === 'tamarind/router#12')!;
    expect(issue).toMatchObject({
      type: 'issue',
      title: 'tamarind/router#12: Optimizer times out on 500 stops',
    });
    const [ic] = await fx.database.db.select().from(chunks).where(eq(chunks.documentId, issue.id));
    expect(ic!.content).toContain('Caching should fix it.');
    expect(ic!.acl).toEqual([`user:${fx.userId}`]);
    const pr = docs.find((d) => d.externalId === 'tamarind/docs#3')!;
    expect(pr.type).toBe('pull_request');
    const [pc] = await fx.database.db.select().from(chunks).where(eq(chunks.documentId, pr.id));
    expect(pc!.acl).toEqual([`workspace:${fx.workspaceId}`]);
  });
});
