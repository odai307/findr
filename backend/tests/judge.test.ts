import { eq, isNotNull } from 'drizzle-orm';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openConversation, streamAnswer } from '../src/ai/answer.js';
import { createFakeChatModel, type ChatModel } from '../src/ai/chat-model.js';
import { judgeAnswer, parseJudgement, scoreClaims } from '../src/ai/judge.js';
import { messages, users } from '../src/db/schema.js';
import { createFakeEmbedder } from '../src/ingestion/embedder.js';
import { connectDemoAndWait, createTestApp, devLogin, type TestContext } from './helpers.js';

/** A judge that always returns the same verdict, and records what it was shown. */
function stubJudge(reply: string) {
  const seen: string[] = [];
  const model: ChatModel = {
    model: 'stub-judge',
    async *stream(request) {
      seen.push(request.messages.at(-1)!.text);
      yield { type: 'text', text: reply };
      yield { type: 'done', model: 'stub-judge', promptTokens: 1, completionTokens: 1 };
    },
  };
  return { model, seen };
}

const VERDICT = JSON.stringify({
  claims: [
    {
      claim: 'Outage lasted 47 minutes',
      cited: [1],
      supported_by_cited: true,
      supported_by_any: true,
    },
    { claim: 'Caused by DNS', cited: [2], supported_by_cited: false, supported_by_any: true },
    { claim: 'Nobody was paged', cited: [], supported_by_cited: false, supported_by_any: false },
  ],
  matches_expected: true,
});

describe('answer judge (D3)', () => {
  it('parses verdicts, tolerating code fences and junk', () => {
    expect(parseJudgement('```json\n' + VERDICT + '\n```')!.claims).toHaveLength(3);
    expect(parseJudgement('no json here')).toBeNull();
    expect(parseJudgement('{"claims": "nope"}')).toBeNull();
  });

  it('scores faithfulness and citation accuracy', () => {
    const { claims } = parseJudgement(VERDICT)!;
    expect(scoreClaims(claims)).toEqual({
      faithfulness: 2 / 3,
      citationAccuracy: 1 / 2,
      unsupportedClaims: ['Nobody was paged'],
    });
    expect(scoreClaims([])).toEqual({
      faithfulness: null,
      citationAccuracy: null,
      unsupportedClaims: [],
    });
  });

  it('shows the judge the sources, the answer and the expected answer', async () => {
    const { model, seen } = stubJudge(VERDICT);
    const q = await judgeAnswer(model, {
      question: 'How long was the outage?',
      answer: 'It lasted 47 minutes [1].',
      sources: [
        {
          n: 1,
          documentId: 'd1',
          title: 'Postmortem',
          url: null,
          provider: 'demo',
          type: 'doc',
          author: null,
          updatedAt: null,
          snippet: '',
          chunkIds: ['c1'],
          text: 'The outage lasted 47 minutes.',
        },
      ],
      expected: '47 minutes',
    });
    expect(seen[0]).toContain('The outage lasted 47 minutes.');
    expect(seen[0]).toContain('EXPECTED ANSWER:\n47 minutes');
    expect(q).toMatchObject({ faithfulness: 2 / 3, matchesExpected: true, judgedBy: 'stub-judge' });
    expect(
      await judgeAnswer(stubJudge('sorry').model, { question: 'x', answer: 'y', sources: [] }),
    ).toBeNull();
  });
});

describe('sampled quality checks on real answers', () => {
  let ctx: TestContext;
  let workspaceId: string;
  let userId: string;
  let token: string;

  beforeAll(async () => {
    ctx = await createTestApp(
      {},
      { chat: { chat: createFakeChatModel(), rewriter: createFakeChatModel() } },
    );
    token = (await devLogin(ctx.app, 'ama@example.com')).accessToken;
    ({ workspaceId } = await connectDemoAndWait(ctx.app, token));
    const [u] = await ctx.database.db
      .select()
      .from(users)
      .where(eq(users.email, 'ama@example.com'));
    userId = u!.id;
  }, 120_000);
  afterAll(() => ctx.close());

  async function ask(sampleRate: number) {
    const { model } = stubJudge(VERDICT);
    const deps = {
      db: ctx.database.db,
      embedder: createFakeEmbedder(),
      chat: createFakeChatModel(),
      rewriter: createFakeChatModel(),
      log: pino({ level: 'silent' }),
      judge: { model, sampleRate, random: () => 0.5 },
    };
    const question = 'How long did INC-2041 last?';
    const conv = await openConversation(ctx.database.db, { workspaceId, userId, question });
    await streamAnswer(
      deps,
      { workspaceId, userId, userName: 'Ama', question, conversationId: conv.id },
      () => {},
      new AbortController().signal,
    );
  }

  it('judges a sampled answer in the background and reports averages to admins', async () => {
    await ask(0.1); // 0.5 is not below 0.1: not sampled
    await ask(1); // always sampled
    let judged: (typeof messages.$inferSelect)[] = [];
    for (let i = 0; i < 50 && !judged.length; i++) {
      await new Promise((r) => setTimeout(r, 20));
      judged = await ctx.database.db.select().from(messages).where(isNotNull(messages.quality));
    }
    expect(judged).toHaveLength(1);
    expect(judged[0]!.quality).toMatchObject({
      faithfulness: 2 / 3,
      unsupportedClaims: ['Nobody was paged'],
    });

    const usage = await ctx.app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/usage?days=7`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(usage.json().quality).toEqual({
      judged: 1,
      faithfulness: 2 / 3,
      citationAccuracy: 0.5,
      flagged: 1,
    });
  });
});
