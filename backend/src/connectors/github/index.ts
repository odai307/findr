import { createConnectorHttp } from '../http.js';
import {
  ConnectorAuthError,
  type Connector,
  type SourceDocument,
  type SyncContext,
} from '../types.js';

/**
 * GitHub (design §7.4): issues, pull requests (with their comments) and READMEs of the repos the
 * token can read — the 30 most recently updated.
 *
 * Permissions: public repos are visible to the whole Findr workspace. Private repos follow the
 * connection: only the person who connected GitHub, unless they share the connection (GitHub
 * doesn't reliably expose collaborators' emails to match against Findr users).
 */

const API = 'https://api.github.com';
const MAX_REPOS = 30;
const MAX_COMMENTS = 30;

export interface GitHubCredentials extends Record<string, unknown> {
  token: string;
  login: string;
}

interface Repo {
  id: number;
  full_name: string;
  private: boolean;
  html_url: string;
  pushed_at: string;
  created_at: string;
  archived?: boolean;
}
interface Issue {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  state: string;
  user: { login: string } | null;
  created_at: string;
  updated_at: string;
  comments: number;
  comments_url: string;
  pull_request?: unknown;
  labels?: { name: string }[];
}

export function createGitHubConnector(opts: { fetchImpl?: typeof fetch } = {}): Connector {
  const httpFor = (ctx: SyncContext) => {
    const creds = ctx.credentials as GitHubCredentials | null;
    if (!creds?.token) throw new ConnectorAuthError('This connection has no GitHub token');
    return createConnectorHttp({
      allowedHosts: ['api.github.com'],
      ...(opts.fetchImpl && { fetchImpl: opts.fetchImpl }),
      auth: async () => ({
        Authorization: `Bearer ${creds.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      }),
    });
  };

  const aclFor = (repo: Repo, ctx: SyncContext) =>
    !repo.private || ctx.visibility === 'workspace'
      ? [`workspace:${ctx.workspaceId}`]
      : [`user:${ctx.ownerUserId}`];

  async function repos(http: ReturnType<typeof httpFor>, signal: AbortSignal) {
    const list = await http.json<Repo[]>(
      `${API}/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member`,
      { signal },
    );
    return list.filter((r) => !r.archived).slice(0, MAX_REPOS);
  }

  async function issueDoc(
    http: ReturnType<typeof httpFor>,
    repo: Repo,
    issue: Issue,
    ctx: SyncContext,
  ): Promise<SourceDocument> {
    let comments: { user: { login: string } | null; body: string; created_at: string }[] = [];
    if (issue.comments > 0) {
      comments = await http.json(`${issue.comments_url}?per_page=${MAX_COMMENTS}`, {
        signal: ctx.signal,
      });
    }
    const isPr = Boolean(issue.pull_request);
    const labels = (issue.labels ?? []).map((l) => l.name);
    const text = [
      `${isPr ? 'Pull request' : 'Issue'} #${issue.number} · ${issue.state}${labels.length ? ` · labels: ${labels.join(', ')}` : ''}`,
      issue.body?.trim() ?? '',
      ...comments.map(
        (c) => `${c.user?.login ?? 'someone'} (${c.created_at.slice(0, 10)}): ${c.body}`,
      ),
    ]
      .filter(Boolean)
      .join('\n\n');
    return {
      externalId: `${repo.full_name}#${issue.number}`,
      type: isPr ? 'pull_request' : 'issue',
      title: `${repo.full_name}#${issue.number}: ${issue.title}`,
      url: issue.html_url,
      author: { ...(issue.user?.login && { name: issue.user.login }) },
      container: repo.full_name,
      createdAt: new Date(issue.created_at),
      updatedAt: new Date(issue.updated_at),
      acl: aclFor(repo, ctx),
      revision: `${issue.updated_at}:${ctx.visibility}`,
      content: { kind: 'text', text, format: 'markdown' },
    };
  }

  async function readmeDoc(
    http: ReturnType<typeof httpFor>,
    repo: Repo,
    ctx: SyncContext,
  ): Promise<SourceDocument | null> {
    let text: string;
    try {
      text = await http.text(`${API}/repos/${repo.full_name}/readme`, {
        headers: { Accept: 'application/vnd.github.raw+json' },
        signal: ctx.signal,
      });
    } catch (err) {
      if (/HTTP 404/.test((err as Error).message)) return null;
      throw err;
    }
    return {
      externalId: `${repo.full_name}:README`,
      type: 'page',
      title: `${repo.full_name} README`,
      url: `${repo.html_url}#readme`,
      container: repo.full_name,
      createdAt: new Date(repo.created_at),
      updatedAt: new Date(repo.pushed_at),
      acl: aclFor(repo, ctx),
      revision: `${repo.pushed_at}:${ctx.visibility}`,
      content: { kind: 'text', text, format: 'markdown' },
    };
  }

  async function issues(
    http: ReturnType<typeof httpFor>,
    repo: Repo,
    since: string | undefined,
    signal: AbortSignal,
  ) {
    const out: Issue[] = [];
    for (let page = 1; page <= 5; page++) {
      const qs = new URLSearchParams({
        state: 'all',
        per_page: '100',
        page: String(page),
        sort: 'updated',
        ...(since && { since }),
      });
      const batch = await http.json<Issue[]>(`${API}/repos/${repo.full_name}/issues?${qs}`, {
        signal,
      });
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  return {
    provider: 'github',

    async getIncrementalCursor() {
      return { since: new Date().toISOString() };
    },

    async *fullSync(ctx, resume) {
      const http = httpFor(ctx);
      const list = await repos(http, ctx.signal);
      const start = (resume as { repos?: number } | undefined)?.repos ?? 0;
      for (let i = start; i < list.length; i++) {
        const repo = list[i]!;
        const upserts: SourceDocument[] = [];
        const readme = await readmeDoc(http, repo, ctx);
        if (readme) upserts.push(readme);
        for (const issue of await issues(http, repo, undefined, ctx.signal))
          upserts.push(await issueDoc(http, repo, issue, ctx));
        yield { upserts, deletions: [], cursor: { repos: i + 1 } };
      }
      if (!list.length) yield { upserts: [], deletions: [], cursor: { repos: 0 } };
    },

    async *incrementalSync(ctx, cursor) {
      const http = httpFor(ctx);
      const since = (cursor as { since: string }).since;
      const next = new Date().toISOString();
      for (const repo of await repos(http, ctx.signal)) {
        const upserts: SourceDocument[] = [];
        if (repo.pushed_at > since) {
          const readme = await readmeDoc(http, repo, ctx);
          if (readme) upserts.push(readme);
        }
        for (const issue of await issues(http, repo, since, ctx.signal))
          upserts.push(await issueDoc(http, repo, issue, ctx));
        if (upserts.length) yield { upserts, deletions: [], cursor: { since } };
      }
      yield { upserts: [], deletions: [], cursor: { since: next } };
    },
  };
}

/** Checks a pasted GitHub token and identifies the account. */
export async function verifyGitHubToken(values: Record<string, string>, fetchImpl: typeof fetch) {
  const token = values.token ?? '';
  if (!/^(ghp_|github_pat_|gho_)/.test(token))
    throw new Error('A GitHub token starts with github_pat_ or ghp_.');
  const res = await fetchImpl(`${API}/user`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
  });
  if (!res.ok) throw new Error('GitHub rejected the token.');
  const me = (await res.json()) as { id: number; login: string };
  return {
    externalAccountId: String(me.id),
    displayName: `GitHub (${me.login})`,
    credentials: { token, login: me.login } satisfies GitHubCredentials,
  };
}
