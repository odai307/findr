import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { demoDataEnabled, parseConfig } from '../src/shared/config.js';
import { createTestApp, devLogin, type TestContext } from './helpers.js';

const base = {
  DATABASE_URL: 'pglite:memory',
  WEB_ORIGIN: 'http://localhost:5173',
  JWT_PRIVATE_KEY: 'x',
  JWT_PUBLIC_KEY: 'y',
};

describe('demo data toggle', () => {
  it('is on by default, except in production', () => {
    expect(demoDataEnabled(parseConfig(base))).toBe(true);
    const prod = parseConfig({
      ...base,
      NODE_ENV: 'production',
      GEMINI_API_KEY: 'k',
      CREDENTIALS_KEY: Buffer.alloc(32).toString('base64'),
    });
    expect(demoDataEnabled(prod)).toBe(false);
    expect(demoDataEnabled({ ...prod, DEMO_DATA_ENABLED: 'true' })).toBe(true);
  });

  describe('when turned off', () => {
    let ctx: TestContext;
    let token: string;
    let ws: string;
    beforeAll(async () => {
      ctx = await createTestApp({ DEMO_DATA_ENABLED: 'false' });
      token = (await devLogin(ctx.app)).accessToken;
      const me = await ctx.app.inject({
        method: 'GET',
        url: '/v1/me',
        headers: { authorization: `Bearer ${token}` },
      });
      ws = me.json().workspaces[0].id;
    });
    afterAll(() => ctx.close());

    it('hides it from the catalog and refuses to connect it', async () => {
      const list = await ctx.app.inject({
        method: 'GET',
        url: `/v1/workspaces/${ws}/integrations`,
        headers: { authorization: `Bearer ${token}` },
      });
      const providers = list.json().data.map((i: { provider: string }) => i.provider);
      expect(providers).not.toContain('demo');
      expect(providers).toContain('github');

      const add = await ctx.app.inject({
        method: 'POST',
        url: `/v1/workspaces/${ws}/connections/demo`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(add.statusCode).toBe(404);
    });
  });
});
