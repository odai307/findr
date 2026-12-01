import { ConnectorAuthError, ConnectorRateLimitError } from './types.js';

/**
 * HTTP for connectors (design §7.2–7.3):
 * - Only hosts on the connector's allow-list can be called (no server-side request forgery).
 * - 429 / 5xx are retried with backoff, honoring Retry-After.
 * - 401 (and 403 that isn't a rate limit) means the access was revoked → ConnectorAuthError.
 */

export interface HttpOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  /** JSON body (sent as application/json) or form fields (sent url-encoded). */
  json?: unknown;
  form?: Record<string, string>;
  signal?: AbortSignal;
  /** Return the raw bytes instead of parsing JSON. */
  binary?: boolean;
}

export interface ConnectorHttp {
  json<T>(url: string, opts?: HttpOptions): Promise<T>;
  bytes(url: string, opts?: HttpOptions): Promise<Buffer>;
  text(url: string, opts?: HttpOptions): Promise<string>;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(signal.reason);
    });
  });

export function createConnectorHttp(opts: {
  allowedHosts: string[];
  fetchImpl?: typeof fetch;
  /** Adds auth headers to every request (e.g. `Authorization: Bearer …`). */
  auth?: () => Promise<Record<string, string>>;
  /** Called once on a 401, e.g. to refresh an OAuth access token; then the request is retried. */
  onUnauthorized?: () => Promise<boolean>;
  maxAttempts?: number;
}): ConnectorHttp {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const maxAttempts = opts.maxAttempts ?? 5;

  async function request(url: string, o: HttpOptions = {}): Promise<Response> {
    const host = new URL(url).hostname;
    if (!opts.allowedHosts.includes(host)) {
      throw new Error(`Blocked request to ${host}: not on this connector's allow-list`);
    }
    let refreshed = false;
    for (let attempt = 1; ; attempt++) {
      const headers: Record<string, string> = { ...(await opts.auth?.()), ...o.headers };
      let body: string | undefined;
      if (o.json !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(o.json);
      } else if (o.form) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        body = new URLSearchParams(o.form).toString();
      }
      const res = await fetchImpl(url, {
        method: o.method ?? (body ? 'POST' : 'GET'),
        headers,
        ...(body !== undefined && { body }),
        signal: o.signal ?? null,
      });
      if (res.ok) return res;

      const text = await res.text().catch(() => '');
      const rateLimited =
        res.status === 429 || (res.status === 403 && /rate ?limit|quota/i.test(text));
      if (rateLimited || res.status >= 500) {
        if (attempt >= maxAttempts) {
          throw new ConnectorRateLimitError(
            `${host} is rate limiting or unavailable (HTTP ${res.status})`,
            60_000,
          );
        }
        const retryAfter = Number(res.headers.get('retry-after'));
        const wait =
          retryAfter > 0 ? retryAfter * 1000 : Math.min(30_000, 1000 * 2 ** (attempt - 1));
        await sleep(wait, o.signal);
        continue;
      }
      if (res.status === 401 && !refreshed && opts.onUnauthorized) {
        refreshed = true;
        if (await opts.onUnauthorized()) continue;
      }
      if (res.status === 401 || res.status === 403) {
        throw new ConnectorAuthError(`${host} rejected the credentials (HTTP ${res.status})`);
      }
      throw new Error(`${host} request failed: HTTP ${res.status} ${text.slice(0, 200)}`);
    }
  }

  return {
    async json<T>(url: string, o?: HttpOptions) {
      return (await (await request(url, o)).json()) as T;
    },
    async bytes(url: string, o?: HttpOptions) {
      return Buffer.from(await (await request(url, o)).arrayBuffer());
    },
    async text(url: string, o?: HttpOptions) {
      return (await request(url, o)).text();
    },
  };
}
