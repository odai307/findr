import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLoginThrottle } from '../src/auth/accounts.js';
import { hashPassword, passwordProblem, verifyPassword } from '../src/auth/passwords.js';
import { emailTokens, users, workspaceMembers, workspaces } from '../src/db/schema.js';
import type { Email } from '../src/shared/email.js';
import { createTestApp, devLogin, refreshCookieFrom, type TestContext } from './helpers.js';

const PW = 'correct horse battery';

describe('passwords', () => {
  it('hashes with argon2id and verifies', async () => {
    const hash = await hashPassword(PW);
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword(PW, hash)).toBe(true);
    expect(await verifyPassword('wrong password!', hash)).toBe(false);
    expect(await verifyPassword(PW, 'garbage')).toBe(false);
  });

  it('rejects weak passwords', () => {
    expect(passwordProblem('short')).toMatch(/10 characters/);
    expect(passwordProblem('password123')).toMatch(/common/);
    expect(passwordProblem('kofimensah-2026', 'kofimensah@example.com')).toMatch(/email/);
    expect(passwordProblem(PW)).toBeNull();
  });

  it('locks an address after repeated failures', () => {
    let t = 0;
    const throttle = createLoginThrottle({ max: 2, windowMs: 1000, now: () => t });
    throttle.fail('a@x.com');
    throttle.fail('a@x.com');
    expect(() => throttle.check('a@x.com')).toThrow(/Too many/);
    expect(() => throttle.check('b@x.com')).not.toThrow();
    t = 2000;
    expect(() => throttle.check('a@x.com')).not.toThrow();
  });
});

describe('password accounts', () => {
  let ctx: TestContext;
  let sent: Email[];
  const linkToken = (email: Email) => /token=([\w-]+)/.exec(email.text)![1]!;

  beforeEach(async () => {
    sent = [];
    ctx = await createTestApp({}, { sendEmail: async (e) => void sent.push(e) });
  });
  afterEach(() => ctx.close());

  const post = (url: string, payload: object, token?: string) =>
    ctx.app.inject({
      method: 'POST',
      url,
      payload,
      ...(token && { headers: { authorization: `Bearer ${token}` } }),
    });
  const me = async (token: string) =>
    (
      await ctx.app.inject({
        method: 'GET',
        url: '/v1/me',
        headers: { authorization: `Bearer ${token}` },
      })
    ).json();

  it('lists password sign-in as a provider', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/v1/auth/providers' });
    expect(res.json()).toMatchObject({ password: true });
  });

  it('registers, signs in, verifies the email once', async () => {
    const reg = await post('/v1/auth/register', {
      email: 'Efua@Example.com',
      name: 'Efua',
      password: PW,
    });
    expect(reg.statusCode).toBe(200);
    expect(refreshCookieFrom(reg.headers['set-cookie'])).toBeTruthy();
    const token = reg.json().accessToken;
    expect((await me(token)).user).toMatchObject({
      email: 'efua@example.com',
      emailVerified: false,
      hasPassword: true,
    });
    expect((await me(token)).workspaces).toHaveLength(1);

    // The stored hash is argon2id, never the password.
    const [row] = await ctx.database.db.select().from(users);
    expect(row!.passwordHash).toMatch(/^\$argon2id\$/);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe('efua@example.com');
    const verify = linkToken(sent[0]!);
    expect(sent[0]!.text).toContain('http://localhost:5173/verify-email?token=');
    // Only the hash is stored.
    const [stored] = await ctx.database.db.select().from(emailTokens);
    expect(stored!.tokenHash).not.toBe(verify);

    expect((await post('/v1/auth/verify-email', { token: verify })).statusCode).toBe(204);
    expect((await me(token)).user.emailVerified).toBe(true);
    const again = await post('/v1/auth/verify-email', { token: verify });
    expect(again.statusCode).toBe(400);
    expect(again.json().error.code).toBe('TOKEN_INVALID');

    const login = await post('/v1/auth/login', { email: 'efua@example.com', password: PW });
    expect(login.statusCode).toBe(200);
    const bad = await post('/v1/auth/login', {
      email: 'efua@example.com',
      password: 'nope nope nope',
    });
    expect(bad.statusCode).toBe(401);
    expect(bad.json().error.code).toBe('INVALID_CREDENTIALS');
    const unknown = await post('/v1/auth/login', { email: 'ghost@example.com', password: PW });
    expect(unknown.json().error.message).toBe(bad.json().error.message);
  });

  it('refuses weak passwords and taken emails', async () => {
    const weak = await post('/v1/auth/register', {
      email: 'a@example.com',
      name: 'A',
      password: 'short',
    });
    expect(weak.json().error.code).toBe('WEAK_PASSWORD');
    await devLogin(ctx.app, 'taken@example.com');
    const taken = await post('/v1/auth/register', {
      email: 'taken@example.com',
      name: 'T',
      password: PW,
    });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error.code).toBe('EMAIL_TAKEN');
  });

  it('cross-site sign-in posts are rejected', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { origin: 'https://evil.example' },
      payload: { email: 'x@example.com', password: PW },
    });
    expect(res.statusCode).toBe(403);
  });

  it('resets a forgotten password and signs out everywhere', async () => {
    const reg = await post('/v1/auth/register', {
      email: 'kwame@example.com',
      name: 'Kwame',
      password: PW,
    });
    const refresh = refreshCookieFrom(reg.headers['set-cookie'])!;
    sent = [];

    // Unknown addresses get the same answer and no email.
    expect(
      (await post('/v1/auth/forgot-password', { email: 'nobody@example.com' })).statusCode,
    ).toBe(204);
    expect(sent).toHaveLength(0);

    expect(
      (await post('/v1/auth/forgot-password', { email: 'Kwame@example.com' })).statusCode,
    ).toBe(204);
    expect(sent).toHaveLength(1);
    const token = linkToken(sent[0]!);
    expect(sent[0]!.text).toContain('/reset-password?token=');

    // A weak password is refused without spending the link.
    const weak = await post('/v1/auth/reset-password', { token, password: 'short' });
    expect(weak.json().error.code).toBe('WEAK_PASSWORD');

    const NEW = 'a much better passphrase';
    expect((await post('/v1/auth/reset-password', { token, password: NEW })).statusCode).toBe(204);
    expect((await post('/v1/auth/reset-password', { token, password: NEW })).statusCode).toBe(400);

    // Old sessions are gone; the old password no longer works; the new one does.
    const rotated = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      cookies: { findr_rt: refresh },
    });
    expect(rotated.statusCode).toBe(401);
    expect(
      (await post('/v1/auth/login', { email: 'kwame@example.com', password: PW })).statusCode,
    ).toBe(401);
    const login = await post('/v1/auth/login', { email: 'kwame@example.com', password: NEW });
    expect(login.statusCode).toBe(200);
    // Following the emailed link proved the inbox.
    expect((await me(login.json().accessToken)).user.emailVerified).toBe(true);
  });

  it('expired links are refused', async () => {
    await post('/v1/auth/register', { email: 'yaw@example.com', name: 'Yaw', password: PW });
    await ctx.database.db.update(emailTokens).set({ expiresAt: new Date(Date.now() - 1000) });
    const res = await post('/v1/auth/verify-email', { token: linkToken(sent[0]!) });
    expect(res.json().error.code).toBe('TOKEN_INVALID');
  });

  it('changes the password when signed in', async () => {
    const { accessToken } = await devLogin(ctx.app, 'dev@example.com');
    // No password yet (dev/Google account): setting one needs no current password.
    expect((await post('/v1/me/password', { newPassword: PW }, accessToken)).statusCode).toBe(204);
    const wrong = await post(
      '/v1/me/password',
      { currentPassword: 'not it at all', newPassword: 'another long one' },
      accessToken,
    );
    expect(wrong.statusCode).toBe(401);
    const ok = await post(
      '/v1/me/password',
      { currentPassword: PW, newPassword: 'another long one' },
      accessToken,
    );
    expect(ok.statusCode).toBe(204);
    expect((await me(accessToken)).user.hasPassword).toBe(true);
  });

  it('deletes the account: sole workspaces go, shared ones pass to the next admin', async () => {
    const ama = await devLogin(ctx.app, 'ama@example.com');
    const kofi = await devLogin(ctx.app, 'kofi@example.com');
    const esi = await devLogin(ctx.app, 'esi@example.com');
    const amaMe = await me(ama.accessToken);
    const personal: string = amaMe.workspaces[0].id;
    const team = (await post('/v1/workspaces', { name: 'Team' }, ama.accessToken)).json()
      .id as string;
    const kofiId = (await me(kofi.accessToken)).user.id;
    const esiId = (await me(esi.accessToken)).user.id;
    await ctx.database.db.insert(workspaceMembers).values([
      { workspaceId: team, userId: kofiId, role: 'member' },
      { workspaceId: team, userId: esiId, role: 'admin' },
    ]);

    const del = (confirmEmail: string) =>
      ctx.app.inject({
        method: 'DELETE',
        url: '/v1/me',
        headers: { authorization: `Bearer ${ama.accessToken}` },
        payload: { confirmEmail },
      });
    expect((await del('wrong@example.com')).statusCode).toBe(400);

    const res = await del('AMA@example.com');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      deletedWorkspaces: [personal],
      transferred: [{ workspaceId: team, toUserId: esiId }],
    });

    const db = ctx.database.db;
    expect(await db.select().from(users).where(eq(users.email, 'ama@example.com'))).toHaveLength(0);
    expect(await db.select().from(workspaces).where(eq(workspaces.id, personal))).toHaveLength(0);
    const [t] = await db.select().from(workspaces).where(eq(workspaces.id, team));
    expect(t!.ownerId).toBe(esiId);
    const esiTeam = (await me(esi.accessToken)).workspaces.find(
      (w: { id: string }) => w.id === team,
    );
    expect(esiTeam.role).toBe('owner');
    // The deleted user's token no longer gets in.
    expect(
      (
        await ctx.app.inject({
          method: 'GET',
          url: '/v1/me',
          headers: { authorization: `Bearer ${ama.accessToken}` },
        })
      ).statusCode,
    ).toBe(401);
  });
});
