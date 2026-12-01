/**
 * Answer-quality evaluation (design §17.2, fix D3).
 *
 *   pnpm --filter backend eval:answers            # real Gemini answers + AI judge (GEMINI_API_KEY)
 *   pnpm --filter backend eval:answers --limit=10 # only the first 10 questions (saves quota)
 *   pnpm --filter backend eval:answers --fake     # fake model and embedder, no key (what CI runs)
 *
 * Loads the demo data into a throwaway in-memory database and asks every golden question through
 * the real answer pipeline. Always checked (no AI needed):
 *   - cites a relevant document (answerable questions),
 *   - refuses when the answer isn't in the data (unanswerable and restricted questions),
 *   - never cites a document the user may not see (exits 1 if it does).
 * With a real model, an AI judge also scores faithfulness (claims backed by the sources),
 * citation accuracy (cited source really says it) and agreement with the expected answer.
 * Free-tier pacing: about 13 model calls a minute (--delay-ms to change).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import { openConversation, streamAnswer } from '../src/ai/answer.js';
import { createFakeChatModel, type ChatModel } from '../src/ai/chat-model.js';
import { judgeAnswer, type AnswerQuality } from '../src/ai/judge.js';
import type { Source } from '../src/ai/prompt.js';
import { createChatModels } from '../src/ai/setup.js';
import { upsertDevUser } from '../src/auth/users.js';
import { createDemoConnection } from '../src/connections/service.js';
import { createDemoConnector } from '../src/connectors/demo/index.js';
import { openDatabase } from '../src/db/client.js';
import { documents, type Citation } from '../src/db/schema.js';
import { createFakeEmbedder } from '../src/ingestion/embedder.js';
import { createEmbedder } from '../src/ingestion/setup.js';
import { runSync } from '../src/ingestion/sync.js';
import { loadConfig } from '../src/shared/config.js';
import { listWorkspacesForUser } from '../src/workspaces/service.js';

interface Question {
  id: string;
  kind: string;
  question: string;
  relevant: string[];
  forbidden?: string[];
  answer: string | null;
}

const args = process.argv.slice(2);
const useFake = args.includes('--fake');
const arg = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const limit = Number(arg('limit') ?? Infinity);
const delayMs = Number(arg('delay-ms') ?? (useFake ? 0 : 4500));

const here = fileURLToPath(new URL('.', import.meta.url));
const golden = JSON.parse(readFileSync(`${here}golden.json`, 'utf8')) as { questions: Question[] };
const log = pino({ level: 'warn' });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const REFUSAL = /couldn't find|could not find|don't have|no information|not (?:in|mentioned)/i;

function setup(): {
  chat: ChatModel;
  judge: ChatModel | null;
  embedder: ReturnType<typeof createFakeEmbedder>;
} {
  if (useFake) {
    return { chat: createFakeChatModel(), judge: null, embedder: createFakeEmbedder() };
  }
  const config = loadConfig();
  if (!config.GEMINI_API_KEY) {
    console.error('No GEMINI_API_KEY in backend/.env. Use --fake to run without one.');
    process.exit(1);
  }
  const { chat } = createChatModels(config, log);
  return { chat, judge: chat, embedder: createEmbedder(config, log) };
}

async function main() {
  const { chat, judge, embedder } = setup();
  console.log(
    `Answers: ${chat.model} · judge: ${judge?.model ?? 'none (--fake)'} · embedder: ${embedder.model}`,
  );

  const database = await openDatabase('pglite:memory');
  await database.migrate();
  const db = database.db;
  const user = await upsertDevUser(db, 'eval@example.com', 'Eval');
  const [ws] = await listWorkspacesForUser(db, user.id);
  const conn = await createDemoConnection(db, ws!.id, user.id);
  await runSync({ db, embedder, log, connectors: () => createDemoConnector() }, conn.id, 'full');
  const extOf = new Map(
    (await db.select({ id: documents.id, ext: documents.externalId }).from(documents)).map((d) => [
      d.id,
      d.ext,
    ]),
  );

  type Row = {
    id: string;
    kind: string;
    answerable: boolean;
    refused: boolean;
    citesRelevant: boolean | null;
    citedForbidden: string[];
    quality: AnswerQuality | null;
    answer: string;
  };
  const rows: Row[] = [];
  const questions = golden.questions.slice(0, limit);

  for (const [i, q] of questions.entries()) {
    if (i > 0 && delayMs) await sleep(delayMs);
    let answer = '';
    let citations: Citation[] = [];
    let sources: Source[] = [];
    let failed: string | null = null;
    const conv = await openConversation(db, {
      workspaceId: ws!.id,
      userId: user.id,
      question: q.question,
    });
    await streamAnswer(
      { db, embedder, chat, rewriter: chat, log },
      {
        workspaceId: ws!.id,
        userId: user.id,
        userName: 'Eval',
        question: q.question,
        conversationId: conv.id,
        onSources: (s) => (sources = s),
      },
      (e) => {
        if (e.event === 'token') answer += e.data.t;
        if (e.event === 'citations') citations = e.data;
        if (e.event === 'error') failed = e.data.message;
      },
      new AbortController().signal,
    );
    if (failed) {
      console.log(`  ${q.id} ✗ model error: ${failed}`);
      continue;
    }

    const cited = citations.map((c) => extOf.get(c.documentId)!);
    const answerable = q.relevant.length > 0;
    let quality: AnswerQuality | null = null;
    if (judge && sources.length) {
      if (delayMs) await sleep(delayMs);
      quality = await judgeAnswer(judge, {
        question: q.question,
        answer,
        sources,
        expected: q.answer,
      }).catch(() => null);
    }
    const row: Row = {
      id: q.id,
      kind: q.kind,
      answerable,
      refused: citations.length === 0 && REFUSAL.test(answer),
      citesRelevant: answerable ? cited.some((d) => q.relevant.includes(d)) : null,
      citedForbidden: cited.filter((d) => q.forbidden?.includes(d)),
      quality,
      answer,
    };
    rows.push(row);
    const mark = answerable ? (row.citesRelevant ? '✓' : '✗') : row.refused ? '✓' : '✗';
    const extra = quality
      ? ` faithful=${quality.faithfulness?.toFixed(2) ?? '-'} cites=${quality.citationAccuracy?.toFixed(2) ?? '-'} match=${quality.matchesExpected ?? '-'}`
      : '';
    console.log(`  ${q.id} ${mark}${extra}`);
  }
  await database.close();

  const avg = (xs: (number | null | undefined)[]) => {
    const v = xs.filter((x): x is number => typeof x === 'number');
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  };
  const share = (xs: boolean[]) => (xs.length ? xs.filter(Boolean).length / xs.length : null);
  const answerable = rows.filter((r) => r.answerable);
  const unanswerable = rows.filter((r) => !r.answerable);
  const summary = {
    questions: rows.length,
    citesRelevant: share(answerable.map((r) => r.citesRelevant === true)),
    answeredWhenAnswerable: share(answerable.map((r) => !r.refused)),
    refusedWhenUnanswerable: share(unanswerable.map((r) => r.refused)),
    faithfulness: avg(rows.map((r) => r.quality?.faithfulness)),
    citationAccuracy: avg(rows.map((r) => r.quality?.citationAccuracy)),
    matchesExpected: share(
      answerable
        .map((r) => r.quality?.matchesExpected)
        .filter((m): m is boolean => typeof m === 'boolean'),
    ),
  };
  const f = (n: number | null) => (n === null ? '–' : n.toFixed(3));
  const table = [
    '| Metric | Value |',
    '| --- | --- |',
    `| Cites a relevant document (answerable) | ${f(summary.citesRelevant)} |`,
    `| Answers instead of refusing (answerable) | ${f(summary.answeredWhenAnswerable)} |`,
    `| Refuses (unanswerable / restricted) | ${f(summary.refusedWhenUnanswerable)} |`,
    `| Faithfulness (AI judge) | ${f(summary.faithfulness)} |`,
    `| Citation accuracy (AI judge) | ${f(summary.citationAccuracy)} |`,
    `| Matches expected answer (AI judge) | ${f(summary.matchesExpected)} |`,
  ].join('\n');
  console.log(`\n${table}`);

  const unsupported = rows.filter((r) => r.quality?.unsupportedClaims.length);
  if (unsupported.length) {
    console.log('\nUnsupported claims:');
    for (const r of unsupported)
      console.log(`  ${r.id}: ${r.quality!.unsupportedClaims.join(' | ')}`);
  }

  const date = new Date().toISOString().slice(0, 10);
  mkdirSync(`${here}results`, { recursive: true });
  writeFileSync(
    `${here}results/answers-${date}-${chat.model}.json`,
    JSON.stringify({ date, model: chat.model, summary, rows }, null, 2),
  );
  writeFileSync(
    `${here}results/answers-latest-${chat.model}.md`,
    `# Answer eval ${date} · ${chat.model}\n\n${table}\n`,
  );

  const leaks = rows.filter((r) => r.citedForbidden.length);
  if (leaks.length) {
    console.error(
      `\n✗ Answers cited documents the user may not see:\n  ${leaks.map((r) => `${r.id}: ${r.citedForbidden.join(', ')}`).join('\n  ')}`,
    );
    process.exit(1);
  }
  console.log('\n✓ No answer cited a forbidden document');
}

await main();
