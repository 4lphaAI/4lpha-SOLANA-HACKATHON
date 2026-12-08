// HTTP routes of the owner's Phoenix session, the deploy hook, the auth adapter's host and path pin, the error
// classification, and the key configuration (docs/specs/phoenix-owner-session.md sections 3, 4.4, 4.7 and 7).
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { PhoenixAuthError } from '@ellipsis-labs/rise';
import { Hono } from 'hono';
import { loadConfig } from '../src/config/env.ts';
import { AppError, fail } from '../src/http/envelope.ts';
import { ownerAuthRoutes } from '../src/http/owner-auth.ts';
import { createRateLimiter, phoenixSessionRoutes, requirePhoenixSession } from '../src/http/phoenix-session.ts';
import { createMemoryStore } from '../src/store/memory.ts';
import { ALLOWED_AUTH_PATHS, classify, createPhoenixAuthApi, PhoenixCallError, PINNED_PHOENIX_API } from '../src/venue/phoenix/owner-session/auth-api.ts';
import { createOwnerSessionService } from '../src/venue/phoenix/owner-session/service.ts';
import { captureLog, fakeAuth, memorySessionStore, ownerWallet, testKeys } from './helpers/owner-session.ts';

const DOMAIN = 'web.example';

async function harness(opts: { feature?: boolean } = {}) {
  let clock = Date.UTC(2026, 11, 4, 10);
  const now = () => clock;
  const config = loadConfig({ SIWS_DOMAIN: DOMAIN, SESSION_SECRET: 'offline-fixture-'.repeat(3) });
  const store = createMemoryStore();
  const sessionStore = memorySessionStore();
  const auth = fakeAuth(now);
  const service = opts.feature === false ? null : createOwnerSessionService({ store: sessionStore, auth, keys: testKeys(), now, log: captureLog().log });
  const app = new Hono();
  app.onError((err, c) => { const r = fail(err); return c.json(r.body, r.status); });
  app.route('/v1/auth', ownerAuthRoutes(config.ownerAuth, store, now, service ? (h) => service.forgetNonces(h) : undefined));
  app.route('/v1/phoenix-session', phoenixSessionRoutes({ auth: config.ownerAuth, store, service, now, limiter: createRateLimiter() }));
  const wallet = await ownerWallet();
  const json = { 'Content-Type': 'application/json' };
  const call = (path: string, init: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) =>
    app.request(path, {
      method: init.method ?? 'POST',
      headers: { ...(init.method === 'GET' ? {} : json), Cookie: init.cookie ?? '', ...init.headers },
      ...(init.method === 'GET' ? {} : { body: JSON.stringify(init.body ?? {}) }),
    });
  // Sign in to 4lpha (SIWS) first: the Phoenix routes need the owner session.
  const n = await call('/v1/auth/nonce', { body: { wallet: wallet.address } });
  const challenge = n.headers.getSetCookie().find((h) => h.startsWith('__Host-4lpha-challenge='))?.split(';')[0] ?? '';
  const { data } = await n.json() as { data: { message: string } };
  const v = await call('/v1/auth/verify', { cookie: challenge, body: { wallet: wallet.address, message: data.message, signature: await wallet.sign(data.message) } });
  const cookie = v.headers.getSetCookie().find((h) => h.startsWith('__Host-4lpha-session='))?.split(';')[0] ?? '';
  assert.ok(cookie);
  return { app, call, cookie, wallet, auth, sessionStore, service, advance: (ms: number) => { clock += ms; } };
}

const errCode = async (res: Response) => ((await res.json()) as { error?: { code: string } }).error?.code;

describe('Phoenix session routes', () => {
  it('signs in end to end: nonce, verify, status; no-store on every answer', async () => {
    const h = await harness();
    const n = await h.call('/v1/phoenix-session/nonce', { cookie: h.cookie });
    assert.equal(n.status, 200);
    assert.equal(n.headers.get('Cache-Control'), 'no-store');
    const { data } = await n.json() as { data: { message: string; expiresAt: string } };
    assert.match(data.message, /^phoenix-wallet-login-v1\n/);
    const v = await h.call('/v1/phoenix-session/verify', { cookie: h.cookie, body: { signature: await h.wallet.sign(data.message) } });
    assert.equal(v.status, 200);
    assert.deepEqual((await v.json() as { data: unknown }).data, { status: 'active' });
    const s = await h.call('/v1/phoenix-session', { method: 'GET', cookie: h.cookie });
    assert.equal(s.status, 200);
    const body = await s.text();
    assert.ok(body.includes('"status":"active"'));
    assert.ok(!body.includes('access-') && !body.includes('refresh-'), 'no token material');
  });

  it('answers 501 before calling Phoenix when the feature is off', async () => {
    const h = await harness({ feature: false });
    const res = await h.call('/v1/phoenix-session/nonce', { cookie: h.cookie });
    assert.equal(res.status, 501);
    assert.equal(h.auth.calls.nonce, 0);
  });

  it('enforces the owner-route rules: session, Origin, Sec-Fetch-Site, JSON, body limit', async () => {
    const h = await harness();
    assert.equal((await h.call('/v1/phoenix-session/nonce')).status, 401);
    assert.equal((await h.call('/v1/phoenix-session/nonce', { cookie: h.cookie, headers: { Origin: 'https://evil.example' } })).status, 401);
    assert.equal((await h.call('/v1/phoenix-session/nonce', { cookie: h.cookie, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 401);
    assert.equal((await h.call('/v1/phoenix-session/nonce', { cookie: h.cookie, headers: { 'Content-Type': 'text/plain' } })).status, 400);
    const big = await h.call('/v1/phoenix-session/verify', { cookie: h.cookie, body: { signature: 'x'.repeat(5000) } });
    assert.equal(big.status, 400);
    const bad = await h.call('/v1/phoenix-session/verify', { cookie: h.cookie, body: { signature: 'not-base58!' } });
    assert.equal(await errCode(bad), 'validation_failed');
    assert.equal(h.auth.calls.nonce, 0);
  });

  it('rate limits nonce per owner', async () => {
    const h = await harness();
    for (let i = 0; i < 5; i++) assert.equal((await h.call('/v1/phoenix-session/nonce', { cookie: h.cookie })).status, 200);
    const sixth = await h.call('/v1/phoenix-session/nonce', { cookie: h.cookie });
    assert.equal(sixth.status, 429);
    assert.equal(await errCode(sixth), 'rate_limited');
    h.advance(10 * 60_000 + 1);
    assert.equal((await h.call('/v1/phoenix-session/nonce', { cookie: h.cookie })).status, 200);
  });

  it('maps a replayed nonce to 401 and an expired one to 410', async () => {
    const h = await harness();
    let n = await (await h.call('/v1/phoenix-session/nonce', { cookie: h.cookie })).json() as { data: { message: string } };
    let sig = await h.wallet.sign(n.data.message);
    assert.equal((await h.call('/v1/phoenix-session/verify', { cookie: h.cookie, body: { signature: sig } })).status, 200);
    assert.equal((await h.call('/v1/phoenix-session/verify', { cookie: h.cookie, body: { signature: sig } })).status, 401);
    n = await (await h.call('/v1/phoenix-session/nonce', { cookie: h.cookie })).json() as { data: { message: string } };
    sig = await h.wallet.sign(n.data.message);
    h.advance(301_000);
    assert.equal((await h.call('/v1/phoenix-session/verify', { cookie: h.cookie, body: { signature: sig } })).status, 410);
  });

  it('4lpha logout drops the pending Phoenix nonce of that session', async () => {
    const h = await harness();
    await h.call('/v1/phoenix-session/nonce', { cookie: h.cookie });
    assert.equal(h.sessionStore.nonces.size, 1);
    await h.call('/v1/auth/logout', { cookie: h.cookie });
    assert.equal(h.sessionStore.nonces.size, 0);
  });
});

describe('rate limiter', () => {
  it('counts a hit on no limit when any of them refuses', () => {
    const l = createRateLimiter();
    const owner = { key: 'nonce:a', limit: 5, windowMs: 600_000 };
    const global = { key: 'nonce:*', limit: 1, windowMs: 60_000 };
    assert.equal(l.hitAll([owner, global], 0), true);
    assert.equal(l.hitAll([owner, global], 1), false, 'global full');
    // The refused try did not use up the owner's own budget: 4 more fit once the global window passes.
    for (let i = 0; i < 4; i++) assert.equal(l.hitAll([owner, global], 60_001 + i * 60_001), true);
    assert.equal(l.hitAll([owner], 60_001 * 5), false, 'the owner limit of 5 is now reached');
  });
});

describe('deploy hook', () => {
  it('maps a store failure to venue_unavailable (try again), not phoenix_session_missing (sign again)', async () => {
    const h = await harness();
    const svc = h.service;
    assert.ok(svc);
    const broken = { ...svc, hasRequiredSession: async () => { throw new Error('lock timeout'); } };
    await assert.rejects(requirePhoenixSession(broken, h.wallet.address, 'neutral-carry'),
      (e: unknown) => e instanceof AppError && e.code === 'venue_unavailable');
  });

  it('refuses Neutral Carry and Regime Switch without an active session, or with the feature off; Grid passes', async () => {
    const h = await harness();
    const owner = h.wallet.address;
    await requirePhoenixSession(h.service, owner, 'grid');
    await requirePhoenixSession(null, owner, 'grid');
    for (const s of ['neutral-carry', 'regime']) {
      await assert.rejects(requirePhoenixSession(h.service, owner, s), (e: unknown) => e instanceof AppError && e.code === 'phoenix_session_missing' && e.status === 409);
      await assert.rejects(requirePhoenixSession(null, owner, s), (e: unknown) => e instanceof AppError && e.code === 'phoenix_session_missing');
    }
  });
});

describe('Phoenix auth adapter', () => {
  const realFetch = globalThis.fetch;
  const urls: string[] = [];
  before(() => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      urls.push(url);
      return new Response(JSON.stringify({ error: 'invalid_refresh_token' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
  });
  after(() => { globalThis.fetch = realFetch; });

  it('refuses any host but the pinned one', () => {
    assert.throws(() => createPhoenixAuthApi('https://evil.example'));
    assert.throws(() => createPhoenixAuthApi(PINNED_PHOENIX_API + '/'));
  });

  it('calls only the pinned host and the four auth paths, and classifies by code', async () => {
    const api = createPhoenixAuthApi(PINNED_PHOENIX_API);
    await assert.rejects(api.nonce('So11111111111111111111111111111111111111112'));
    await assert.rejects(api.login('So11111111111111111111111111111111111111112', '1'.repeat(64), 'nonce-x'));
    await assert.rejects(api.refresh('r'), (e: unknown) => e instanceof PhoenixCallError && e.cls === 'terminal' && e.lostReason === 'invalid_refresh_token');
    await assert.rejects(api.logout('a'), (e: unknown) => e instanceof PhoenixCallError && e.cls === 'unknown_4xx');
    assert.ok(urls.length >= 4);
    for (const u of urls) {
      const parsed = new URL(u);
      assert.equal(parsed.origin, PINNED_PHOENIX_API);
      assert.ok((ALLOWED_AUTH_PATHS as readonly string[]).includes(parsed.pathname), parsed.pathname);
    }
  });

  it('classification table (section 4.7)', () => {
    const e = (c: string, status?: number, cause?: unknown) =>
      new PhoenixAuthError('m', c, { ...(status === undefined ? {} : { status }), ...(cause === undefined ? {} : { cause }) });
    const zod = Object.assign(new Error('schema'), { name: 'ZodError' });
    const cases: Array<[unknown, 'refresh' | 'swap' | 'other', string, string | null, boolean]> = [
      [e('invalid_refresh_token', 401), 'refresh', 'terminal', 'invalid_refresh_token', false],
      [e('refresh_expired', 401), 'refresh', 'terminal', 'refresh_expired', false],
      [e('session_missing', 404), 'refresh', 'terminal', 'session_missing', false],
      [e('account_deletion_pending', 403), 'refresh', 'terminal', 'account_deletion_pending', false],
      [e('session_missing', 404), 'swap', 'terminal', 'session_missing', false],
      [e('access_jti_mismatch', 401), 'swap', 'retry_once', null, false],
      [e('authz_refresh_required', 409), 'swap', 'retry_once', null, false],
      [e('missing_bearer_token', 401), 'swap', 'retry_once', null, false],
      [e('rate_limited', 429), 'refresh', 'transient', null, false],
      [e('account_access_unavailable', 503), 'refresh', 'transient', null, false],
      [e('timeout'), 'refresh', 'transient', null, false],
      [e('network_error', undefined, zod), 'refresh', 'transient', null, true],
      [e('network_error', undefined, new SyntaxError('Unexpected token')), 'refresh', 'transient', null, true],
      [e('network_error', undefined, new TypeError('fetch failed')), 'refresh', 'transient', null, false],
      [e('teapot', 418), 'refresh', 'unknown_4xx', 'unknown_4xx', true],
      [new Error('Missing sid in access token'), 'refresh', 'transient', null, true],
    ];
    for (const [err, op, cls, reason, alert] of cases) {
      const c = classify(err, op);
      assert.equal(c.cls, cls, `${(err as Error).message} ${op}`);
      assert.equal(c.lostReason, reason);
      assert.equal(c.alert, alert);
    }
  });
});

describe('Phoenix session key configuration', () => {
  const key = randomBytes(32).toString('base64');
  it('is on only with a valid key, the pinned host and no PHOENIX_DEBUG variable', () => {
    assert.ok(loadConfig({ PHOENIX_SESSION_KEY: key }).phoenixSession.keys);
    assert.equal(loadConfig({}).phoenixSession.offReason, 'PHOENIX_SESSION_KEY is unset');
    assert.match(loadConfig({ PHOENIX_SESSION_KEY: 'short' }).phoenixSession.offReason ?? '', /32 bytes/);
    assert.match(loadConfig({ PHOENIX_SESSION_KEY: key, PHOENIX_API_URL: 'https://other.example' }).phoenixSession.offReason ?? '', /pinned/);
    assert.match(loadConfig({ PHOENIX_SESSION_KEY: key, PHOENIX_DEBUG_AUTH: '1' }).phoenixSession.offReason ?? '', /PHOENIX_DEBUG/);
    assert.match(loadConfig({ PHOENIX_SESSION_KEY: key, PHOENIX_SESSION_KEY_PREVIOUS: 'bad' }).phoenixSession.offReason ?? '', /PREVIOUS/);
    const prev = randomBytes(32).toString('base64');
    assert.ok(loadConfig({ PHOENIX_SESSION_KEY: key, PHOENIX_SESSION_KEY_PREVIOUS: prev }).phoenixSession.keys?.previous);
  });
});
