import { existsSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { principalsFor } from '../src/auth/principals.js';
import { createConnectorHttp } from '../src/connectors/http.js';
import {
  ConnectorAuthError,
  ConnectorSetupError,
  type Connector,
  type SourceDocument,
} from '../src/connectors/types.js';
import { saveCredentials } from '../src/connections/credentials.js';
import { connections, documents, users } from '../src/db/schema.js';
import {
  createFileExtractor,
  createPythonParser,
  type FileDocument,
} from '../src/ingestion/files.js';
import { runSync } from '../src/ingestion/sync.js';
import { decryptSecret, encryptSecret, generateMasterKey } from '../src/shared/secrets.js';
import {
  countingEmbedder,
  createFixture,
  doc,
  silentLog,
  type Fixture,
} from './ingestion-helpers.js';

const key = generateMasterKey();

describe('credential encryption', () => {
  it('round-trips and never stores the secret in readable form', () => {
    const sealed = encryptSecret(key, { accessToken: 'ya29.secret-token' });
    expect(Buffer.from(sealed, 'base64').toString()).not.toContain('ya29');
    expect(decryptSecret(key, sealed)).toEqual({ accessToken: 'ya29.secret-token' });
  });

  it('fails with the wrong key or tampered data', () => {
    const sealed = encryptSecret(key, { a: 1 });
    expect(() => decryptSecret(generateMasterKey(), sealed)).toThrow();
    const env = JSON.parse(Buffer.from(sealed, 'base64').toString());
    env.ct = Buffer.from('tampered').toString('base64');
    expect(() => decryptSecret(key, Buffer.from(JSON.stringify(env)).toString('base64'))).toThrow();
  });
});

describe('connector HTTP client', () => {
  const fake = (responses: (() => Response)[]) => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      return (responses.shift() ?? (() => Response.json({ ok: true })))();
    }) as unknown as typeof fetch;
    return { fetchImpl, calls };
  };

  it('blocks hosts that are not on the allow-list (SSRF protection)', async () => {
    const { fetchImpl } = fake([]);
    const http = createConnectorHttp({ allowedHosts: ['www.googleapis.com'], fetchImpl });
    await expect(http.json('http://169.254.169.254/latest/meta-data')).rejects.toThrow(
      /allow-list/,
    );
  });

  it('retries rate limits and refreshes once on 401', async () => {
    let refreshed = 0;
    const { fetchImpl, calls } = fake([
      () => new Response('slow down', { status: 429, headers: { 'retry-after': '0' } }),
      () => new Response('expired', { status: 401 }),
      () => Response.json({ files: [] }),
    ]);
    const http = createConnectorHttp({
      allowedHosts: ['api.example.com'],
      fetchImpl,
      onUnauthorized: async () => ++refreshed > 0,
    });
    expect(await http.json('https://api.example.com/x')).toEqual({ files: [] });
    expect(calls).toHaveLength(3);
    expect(refreshed).toBe(1);
  });

  it('reports revoked access as ConnectorAuthError', async () => {
    const { fetchImpl } = fake([
      () => new Response('nope', { status: 401 }),
      () => new Response('nope', { status: 401 }),
    ]);
    const http = createConnectorHttp({
      allowedHosts: ['api.example.com'],
      fetchImpl,
      onUnauthorized: async () => true,
    });
    await expect(http.json('https://api.example.com/x')).rejects.toBeInstanceOf(ConnectorAuthError);
  });

  it('tells a switched-off Google API apart from revoked access', async () => {
    const disabled = {
      error: {
        code: 403,
        message: 'Gmail API has not been used in project 123 before or it is disabled.',
        errors: [{ reason: 'accessNotConfigured' }],
        details: [
          {
            reason: 'SERVICE_DISABLED',
            metadata: {
              serviceTitle: 'Gmail API',
              activationUrl:
                'https://console.developers.google.com/apis/api/gmail.googleapis.com/overview?project=123',
            },
          },
        ],
      },
    };
    const { fetchImpl } = fake([
      () => Response.json(disabled, { status: 403 }),
      () =>
        Response.json(
          { error: { code: 403, message: 'Request had insufficient authentication scopes.' } },
          { status: 403 },
        ),
    ]);
    const http = createConnectorHttp({ allowedHosts: ['gmail.googleapis.com'], fetchImpl });
    const setup = await http.json('https://gmail.googleapis.com/x').catch((e: unknown) => e);
    expect(setup).toBeInstanceOf(ConnectorSetupError);
    expect((setup as Error).message).toMatch(
      /Gmail API is turned off.*gmail\.googleapis\.com\/overview/,
    );

    const scopes = await http.json('https://gmail.googleapis.com/x').catch((e: unknown) => e);
    expect(scopes).toBeInstanceOf(ConnectorAuthError);
    expect((scopes as Error).message).toMatch(/insufficient authentication scopes/);
  });
});

const fileDoc = (
  bytes: Buffer,
  mimeType = 'application/pdf',
  sizeBytes = bytes.length,
): FileDocument => ({
  ...doc('f1', ''),
  type: 'file',
  content: { kind: 'file', mimeType, sizeBytes, filename: 'f.pdf', download: async () => bytes },
});

describe('file extractor', () => {
  it('reads text files directly and refuses oversized files without downloading', async () => {
    let downloaded = false;
    const extract = createFileExtractor(async () => ({ ok: true, markdown: 'parsed' }));
    expect(await extract(fileDoc(Buffer.from('hello world'), 'text/plain'))).toMatchObject({
      ok: true,
      text: 'hello world',
    });
    const big = fileDoc(Buffer.from(''), 'application/pdf', 60 * 1024 * 1024);
    big.content.download = async () => {
      downloaded = true;
      return Buffer.from('');
    };
    expect(await extract(big)).toEqual({ ok: false, reason: 'larger than 50 MB' });
    expect(downloaded).toBe(false);
  });

  it('passes the parser result through', async () => {
    const extract = createFileExtractor(async () => ({
      ok: false,
      error: 'the PDF is password-protected',
    }));
    expect(await extract(fileDoc(Buffer.from('%PDF-1.4')))).toEqual({
      ok: false,
      reason: 'the PDF is password-protected',
    });
  });

  // Uses the real Python parser when it's installed (parser/.venv); CI installs it too.
  const venv = existsSync(new URL('../../parser/.venv', import.meta.url));
  it.runIf(venv || process.env.CI)('reads a real file through the Python parser', async () => {
    const extract = createFileExtractor(createPythonParser());
    const junk = await extract(fileDoc(Buffer.from('definitely not a document')));
    expect(junk).toEqual({ ok: false, reason: 'not a PDF, Word, PowerPoint or Excel file' });
  });
});

describe('sync engine with real-connector features', () => {
  let fx: Fixture;
  beforeEach(async () => {
    fx = await createFixture();
  });
  afterEach(() => fx.database.close());

  const deps = (connector: Connector, extra: object = {}) => ({
    db: fx.database.db,
    embedder: countingEmbedder().embedder,
    connectors: () => connector,
    log: silentLog,
    credentialsKey: key,
    ...extra,
  });

  const single = (docs: SourceDocument[], extra: Partial<Connector> = {}): Connector => ({
    provider: 'test',
    async getIncrementalCursor() {
      return 0;
    },
    async *fullSync() {
      yield { upserts: docs, deletions: [], cursor: 1 };
    },
    async *incrementalSync(_ctx, c) {
      yield { upserts: [], deletions: [], cursor: c };
    },
    ...extra,
  });

  it('gives connectors their decrypted credentials and saves refreshed ones', async () => {
    await saveCredentials(fx.database.db, key, fx.connectionId, { accessToken: 'old' });
    let seen: unknown;
    const connector = single([], {
      async getIncrementalCursor(ctx) {
        seen = ctx.credentials;
        await ctx.saveCredentials({ accessToken: 'new' });
        return 0;
      },
    });
    await runSync(deps(connector), fx.connectionId, 'full');
    expect(seen).toEqual({ accessToken: 'old' });
    const [row] = await fx.database.db
      .select()
      .from(connections)
      .where(eq(connections.id, fx.connectionId));
    expect(decryptSecret(key, row!.encryptedCredentials!)).toEqual({ accessToken: 'new' });
  });

  it('marks the connection revoked when the provider rejects its credentials', async () => {
    const connector = single([], {
      async getIncrementalCursor() {
        throw new ConnectorAuthError('invalid_grant');
      },
    });
    const outcome = await runSync(deps(connector), fx.connectionId, 'full');
    expect(outcome.status).toBe('revoked');
    const [row] = await fx.database.db
      .select()
      .from(connections)
      .where(eq(connections.id, fx.connectionId));
    expect(row).toMatchObject({ status: 'revoked', errorCode: 'REVOKED', lockExpiresAt: null });
    expect((await runSync(deps(connector), fx.connectionId, 'full')).status).toBe(
      'skipped_inactive',
    );
  });

  it('shows a setup problem as an error with its message, not as revoked access', async () => {
    const connector = single([], {
      async getIncrementalCursor() {
        throw new ConnectorSetupError('Gmail API is turned off in your Google Cloud project.');
      },
    });
    expect((await runSync(deps(connector), fx.connectionId, 'full')).status).toBe('setup_needed');
    const [row] = await fx.database.db
      .select()
      .from(connections)
      .where(eq(connections.id, fx.connectionId));
    expect(row).toMatchObject({
      status: 'error',
      errorCode: 'SETUP_NEEDED',
      errorMessage: 'Gmail API is turned off in your Google Cloud project.',
    });
  });

  it('converts files, skips unchanged revisions, and keeps unreadable files findable by title', async () => {
    let downloads = 0;
    const pdf: SourceDocument = {
      ...doc('p1', ''),
      title: 'Incident report.pdf',
      type: 'file',
      revision: 'v1',
      content: {
        kind: 'file',
        mimeType: 'application/pdf',
        sizeBytes: 10,
        filename: 'report.pdf',
        download: async () => {
          downloads++;
          return Buffer.from('%PDF');
        },
      },
    };
    const broken: SourceDocument = {
      ...pdf,
      externalId: 'p2',
      title: 'Scanned contract.pdf',
      revision: 'v1',
    };
    const extract = createFileExtractor(async (path) => {
      void path;
      return downloads === 1
        ? { ok: true, markdown: '# Incident\n\nThe database was down for 47 minutes.' }
        : { ok: false, error: 'the PDF is password-protected' };
    });
    const connector = single([pdf, broken]);
    await runSync(
      deps(connector, { fileExtractor: extract, indexConcurrency: 1 }),
      fx.connectionId,
      'full',
    );

    const rows = await fx.database.db.select().from(documents);
    const report = rows.find((r) => r.externalId === 'p1')!;
    const contract = rows.find((r) => r.externalId === 'p2')!;
    expect(report.indexStatus).toBe('indexed');
    expect(report.metadata).toMatchObject({ revision: 'v1', mimeType: 'application/pdf' });
    expect(contract.metadata).toMatchObject({ parseError: 'the PDF is password-protected' });
    expect(downloads).toBe(2);

    await fx.database.db
      .update(connections)
      .set({ syncState: {} })
      .where(eq(connections.id, fx.connectionId));
    await runSync(deps(connector, { fileExtractor: extract }), fx.connectionId, 'full');
    expect(downloads).toBe(2); // same revision: nothing downloaded again
  });

  it('stores group memberships, which become principals for verified members only', async () => {
    const connector = single([doc('secret', 'Private channel talk', { acl: ['group:slack:C1'] })], {
      async listGroups() {
        return [{ principal: 'group:slack:C1', emails: ['Ama@Example.com'] }];
      },
    });
    await runSync(deps(connector), fx.connectionId, 'full');

    // The fixture user (dev login) is unverified: no email, no groups (fix S2).
    expect(await principalsFor(fx.database.db, fx.userId, fx.workspaceId)).not.toContain(
      'group:slack:C1',
    );
    await fx.database.db
      .update(users)
      .set({ emailVerifiedAt: new Date() })
      .where(eq(users.id, fx.userId));
    expect(await principalsFor(fx.database.db, fx.userId, fx.workspaceId)).toContain(
      'group:slack:C1',
    );
  });
});
