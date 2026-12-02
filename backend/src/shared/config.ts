import { z } from 'zod';

/**
 * All configuration comes from environment variables and is validated once at startup.
 * If anything is missing or malformed the process exits with a clear message (fail fast).
 */
const bool = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');

/** `FOO=` in a .env file means "not set", not "set to an empty string". */
const optionalString = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.string().optional(),
);

export const configSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    HOST: z.string().default('127.0.0.1'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    /**
     * `pglite:./.data/pglite` runs an embedded Postgres inside the API process (no install needed).
     * `pglite:memory` is a throwaway in-memory database (used by tests).
     * `postgres://...` connects to a real Postgres server such as Neon.
     */
    DATABASE_URL: z
      .string()
      .refine((v) => v.startsWith('pglite:') || /^postgres(ql)?:\/\//.test(v), {
        message: 'must start with pglite: or postgres://',
      }),

    /** Public URL of the web app, e.g. http://localhost:5173 or https://app.example.com */
    WEB_ORIGIN: z.url(),
    /**
     * Public URL the browser uses to reach the API. Optional: defaults to WEB_ORIGIN, which is
     * right whenever the web app forwards /v1 to the API (Vite in development, Vercel in production).
     */
    API_PUBLIC_URL: z.url(),

    /** Ed25519 key pair for signing access tokens, as base64-encoded JWK JSON. See `pnpm gen:keys`. */
    JWT_PRIVATE_KEY: z.string().min(1),
    JWT_PUBLIC_KEY: z.string().min(1),
    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(900),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),

    GOOGLE_CLIENT_ID: z.string().optional(),
    GOOGLE_CLIENT_SECRET: z.string().optional(),

    /** Lets you sign in by email without Google, for local development only. */
    DEV_LOGIN_ENABLED: bool,

    /**
     * Redis for the BullMQ job queues (e.g. an Upstash rediss:// URL), for running several API
     * servers or a separate worker. When unset, sync jobs run inside the API process, which is
     * right for one server (local development, or a single free-tier instance).
     */
    REDIS_URL: optionalString.pipe(
      z
        .string()
        .regex(/^rediss?:\/\//)
        .optional(),
    ),

    /**
     * Embeddings provider: Gemini (free tier) when its key is set, else OpenAI (paid). With neither,
     * development falls back to a fake local embedder (keyword-like only).
     */
    GEMINI_API_KEY: optionalString,
    GEMINI_EMBEDDING_MODEL: z.string().default('gemini-embedding-2'),
    OPENAI_API_KEY: optionalString,
    OPENAI_EMBEDDING_MODEL: z.string().default('text-embedding-3-small'),

    /**
     * Chat models for AI answers (Gemini free tier, same key). The lite model answers first: on the
     * free tier it is fast and rarely overloaded. The bigger model is the fallback. Follow-up
     * rewriting uses the lite model too.
     */
    GEMINI_CHAT_MODEL: z.string().default('gemini-flash-lite-latest'),
    GEMINI_FALLBACK_CHAT_MODEL: z.string().default('gemini-flash-latest'),
    /** Questions one user may ask per day (each workspace also has its own daily_ask_limit). */
    USER_DAILY_ASK_LIMIT: z.coerce.number().int().positive().default(50),

    /**
     * Master key for encrypting connection credentials (OAuth and API tokens), 32 bytes base64.
     * Generate with `pnpm --filter backend gen:keys`. Needed to connect real apps.
     */
    CREDENTIALS_KEY: optionalString.pipe(
      z
        .string()
        .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64-encoded')
        .optional(),
    ),
    /** Python used for the file parser. Default: parser/.venv if present, else `python`. */
    PARSER_PYTHON: optionalString,
    /** Minutes between automatic incremental syncs of every connection (0 turns it off). */
    SYNC_INTERVAL_MINUTES: z.coerce.number().int().min(0).default(10),
    /** Offer the fictional demo dataset. Default: on, except in production. */
    DEMO_DATA_ENABLED: z.enum(['true', 'false']).optional(),
    /** Share of real answers checked by the quality judge (fix D3). 0 turns it off. */
    ANSWER_JUDGE_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0.05),

    /** Sending email (invites, verification, password reset). Without a key, emails are logged. */
    RESEND_API_KEY: optionalString,
    EMAIL_FROM: z.string().default('Findr <onboarding@resend.dev>'),
  })
  .superRefine((c, ctx) => {
    if (c.NODE_ENV === 'production' && c.DEV_LOGIN_ENABLED) {
      ctx.addIssue({
        code: 'custom',
        path: ['DEV_LOGIN_ENABLED'],
        message: 'must be false in production',
      });
    }
    if (c.NODE_ENV === 'production' && !c.GEMINI_API_KEY && !c.OPENAI_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['GEMINI_API_KEY'],
        message: 'an embeddings key (GEMINI_API_KEY or OPENAI_API_KEY) is required in production',
      });
    }
    if (c.NODE_ENV === 'production' && !c.CREDENTIALS_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['CREDENTIALS_KEY'],
        message: 'is required in production',
      });
    }
    if (Boolean(c.GOOGLE_CLIENT_ID) !== Boolean(c.GOOGLE_CLIENT_SECRET)) {
      ctx.addIssue({
        code: 'custom',
        path: ['GOOGLE_CLIENT_SECRET'],
        message: 'set both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, or neither',
      });
    }
  });

export type Config = z.infer<typeof configSchema>;

export const demoDataEnabled = (c: Config) =>
  c.DEMO_DATA_ENABLED ? c.DEMO_DATA_ENABLED === 'true' : c.NODE_ENV !== 'production';

/** "https://x.app/" → "https://x.app", so paths can be appended and origins compared. */
const withoutTrailingSlash = (v: string | undefined) => v?.trim().replace(/\/+$/, '') || undefined;

export function parseConfig(env: Record<string, string | undefined>): Config {
  const webOrigin = withoutTrailingSlash(env.WEB_ORIGIN);
  const result = configSchema.safeParse({
    ...env,
    WEB_ORIGIN: webOrigin,
    API_PUBLIC_URL: withoutTrailingSlash(env.API_PUBLIC_URL) ?? webOrigin,
  });
  if (!result.success) {
    const lines = result.error.issues.map(
      (i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`,
    );
    throw new Error(`Invalid configuration:\n${lines.join('\n')}`);
  }
  return result.data;
}

/** Loads backend/.env (if present) into process.env, then validates. */
export function loadConfig(): Config {
  try {
    process.loadEnvFile();
  } catch {
    // No .env file: rely on the real environment (CI, hosting provider).
  }
  return parseConfig(process.env);
}
