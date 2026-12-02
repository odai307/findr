import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  createOAuthState,
  readOAuthState,
  saveConnection,
  type ProviderId,
} from '../../connections/connect.js';
import { requireKey } from '../../connections/credentials.js';
import { findIntegration, integrations } from '../../connectors/catalog.js';
import { exchangeGoogleCode, googleAuthorizeUrl } from '../../connectors/google/oauth.js';
import type { Db } from '../../db/client.js';
import type { SyncScheduler } from '../../ingestion/scheduler.js';
import { demoDataEnabled, type Config } from '../../shared/config.js';
import { AppError } from '../../shared/errors.js';
import { getWorkspaceForUser } from '../../workspaces/service.js';
import { userIdOf } from '../plugins/auth.js';

const CONNECT_COOKIE = 'findr_connect';

interface Options {
  db: Db;
  config: Config;
  scheduler: SyncScheduler;
  fetchImpl?: typeof fetch;
}

/** Routes under /v1/workspaces/:workspaceId: the integration catalog and connect actions. */
export const connectRoutes: FastifyPluginAsync<Options> = async (fastify, opts) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const { db, config, scheduler } = opts;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const secure = config.API_PUBLIC_URL.startsWith('https://');
  const redirectUri = `${config.API_PUBLIC_URL}/v1/oauth/google/callback`;
  const wsParams = z.object({ workspaceId: z.uuid() });

  app.get(
    '/integrations',
    {
      onRequest: app.authenticate,
      schema: {
        params: wsParams,
        response: {
          200: z.object({
            data: z.array(
              z.object({
                provider: z.string(),
                name: z.string(),
                description: z.string(),
                method: z.enum(['demo', 'upload', 'oauth', 'token']),
                setupNeeded: z.string().nullable(),
                docsUrl: z.string().nullable(),
                fields: z.array(
                  z.object({
                    name: z.string(),
                    label: z.string(),
                    placeholder: z.string(),
                    optional: z.boolean(),
                    help: z.string(),
                  }),
                ),
                redirectUri: z.string().nullable(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      await getWorkspaceForUser(db, request.params.workspaceId, userIdOf(request));
      return {
        data: integrations
          .filter((i) => i.provider !== 'demo' || demoDataEnabled(config))
          .map((i) => ({
            provider: i.provider,
            name: i.name,
            description: i.description,
            method: i.method,
            setupNeeded: i.setupNeeded(config),
            docsUrl: i.docsUrl ?? null,
            fields: (i.fields ?? []).map((f) => ({ ...f, optional: Boolean(f.optional) })),
            redirectUri: i.method === 'oauth' ? redirectUri : null,
          })),
      };
    },
  );

  /** Step 1 of an OAuth connect: returns the consent-screen URL to send the browser to. */
  app.post(
    '/connections/:provider/authorize',
    {
      onRequest: app.authenticate,
      schema: {
        params: z.object({ workspaceId: z.uuid(), provider: z.string() }),
        response: { 200: z.object({ authorizeUrl: z.string() }) },
      },
    },
    async (request, reply) => {
      const { workspaceId, provider } = request.params;
      const userId = userIdOf(request);
      await getWorkspaceForUser(db, workspaceId, userId);
      const integration = findIntegration(provider);
      if (!integration || integration.method !== 'oauth')
        throw new AppError('NOT_FOUND', 'Unknown app.');
      const setup = integration.setupNeeded(config);
      if (setup) throw new AppError('CONFLICT', setup);

      const { state, cookie } = createOAuthState(requireKey(config.CREDENTIALS_KEY), {
        workspaceId,
        userId,
        provider: integration.provider,
      });
      // Lax (not Strict): the callback is a top-level redirect from Google.
      reply.setCookie(CONNECT_COOKIE, cookie, {
        httpOnly: true,
        secure,
        sameSite: 'lax',
        path: '/v1/oauth',
        maxAge: 600,
      });
      const authorizeUrl = googleAuthorizeUrl(
        { clientId: config.GOOGLE_CLIENT_ID!, clientSecret: config.GOOGLE_CLIENT_SECRET! },
        {
          redirectUri,
          scopes: integration.scopes ?? [],
          state: state.nonce,
          codeVerifier: state.codeVerifier,
        },
      );
      return { authorizeUrl };
    },
  );

  /** Token connect (Slack, Notion, GitHub): checks the token with the app, then saves it. */
  app.post(
    '/connections/:provider/token',
    {
      onRequest: app.authenticate,
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: {
        params: z.object({ workspaceId: z.uuid(), provider: z.string() }),
        body: z.record(z.string(), z.string().trim().max(500)),
        response: { 201: z.object({ id: z.string(), reconnected: z.boolean() }) },
      },
    },
    async (request, reply) => {
      const { workspaceId, provider } = request.params;
      const userId = userIdOf(request);
      await getWorkspaceForUser(db, workspaceId, userId);
      const integration = findIntegration(provider);
      if (!integration?.verify) throw new AppError('NOT_FOUND', 'Unknown app.');
      const setup = integration.setupNeeded(config);
      if (setup) throw new AppError('CONFLICT', setup);
      for (const f of integration.fields ?? []) {
        if (!f.optional && !request.body[f.name]) {
          throw new AppError('VALIDATION_FAILED', `${f.label} is required.`);
        }
      }
      const account = await integration.verify(request.body, fetchImpl).catch((err: unknown) => {
        throw new AppError(
          'VALIDATION_FAILED',
          err instanceof Error ? err.message : 'The app rejected the token.',
        );
      });
      const saved = await saveConnection(db, requireKey(config.CREDENTIALS_KEY), {
        workspaceId,
        userId,
        provider: integration.provider,
        visibility: integration.visibility,
        ...account,
      });
      await scheduler.enqueue(saved.id, 'full');
      return reply.status(201).send(saved);
    },
  );
};

/** /v1/oauth/google/callback: Google sends the browser here after the consent screen. */
export const oauthCallbackRoutes: FastifyPluginAsync<Options> = async (fastify, opts) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const { db, config, scheduler } = opts;
  const redirectUri = `${config.API_PUBLIC_URL}/v1/oauth/google/callback`;

  app.get(
    '/google/callback',
    {
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: {
        querystring: z.object({
          code: z.string().optional(),
          state: z.string().optional(),
          error: z.string().optional(),
        }),
      },
    },
    async (request, reply) => {
      const back = (query: string) => reply.redirect(`${config.WEB_ORIGIN}/connections?${query}`);
      const cookie = request.cookies[CONNECT_COOKIE];
      reply.clearCookie(CONNECT_COOKIE, { path: '/v1/oauth' });
      if (request.query.error)
        return back(`error=${encodeURIComponent('Google access was not granted.')}`);
      try {
        const key = requireKey(config.CREDENTIALS_KEY);
        const state = readOAuthState(key, cookie, request.query.state);
        const integration = findIntegration(state.provider);
        if (!integration || !request.query.code)
          throw new AppError('OAUTH_FAILED', 'Missing authorization code.');
        const account = await exchangeGoogleCode(
          {
            clientId: config.GOOGLE_CLIENT_ID!,
            clientSecret: config.GOOGLE_CLIENT_SECRET!,
            ...(opts.fetchImpl && { fetchImpl: opts.fetchImpl }),
          },
          {
            code: request.query.code,
            codeVerifier: state.codeVerifier,
            redirectUri,
            requiredScopes: integration.scopes ?? [],
          },
        );
        const saved = await saveConnection(db, key, {
          workspaceId: state.workspaceId,
          userId: state.userId,
          provider: state.provider as ProviderId,
          visibility: integration.visibility,
          externalAccountId: account.sub,
          displayName: `${integration.name} (${account.email})`,
          credentials: {
            accessToken: account.accessToken,
            refreshToken: account.refreshToken,
            expiresAt: account.expiresAt,
            email: account.email,
          },
        });
        await scheduler.enqueue(saved.id, 'full');
        return back(`connected=${state.provider}`);
      } catch (err) {
        request.log.warn({ err }, 'OAuth connect failed');
        const message = err instanceof Error ? err.message : 'Connecting failed.';
        return back(`error=${encodeURIComponent(message)}`);
      }
    },
  );
};
