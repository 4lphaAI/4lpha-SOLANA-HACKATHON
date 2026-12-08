import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { generateKeyPair, getAddressFromPublicKey, getBase58Decoder, signBytes } from '@solana/kit';
import { Hono } from 'hono';
import { loadConfig } from '../src/config/env.ts';
import { fail } from '../src/http/envelope.ts';
import { ownerAuthRoutes, requireSessionOwner } from '../src/http/owner-auth.ts';
import { createMemoryStore } from '../src/store/memory.ts';

async function client() {
  const keys = await generateKeyPair();
  const wallet = await getAddressFromPublicKey(keys.publicKey);
  const config = loadConfig({ SIWS_DOMAIN: 'web.example', SESSION_SECRET: 'offline-fixture-'.repeat(3) });
  let clock = Date.UTC(2026, 11, 3);
  const store = createMemoryStore();
  const app = new Hono();
  app.onError((err, c) => { const r = fail(err); return c.json(r.body, r.status); });
  app.route('/v1/auth', ownerAuthRoutes(config.ownerAuth, store, () => clock));
  app.get('/private', async (c) => c.json({ owner: await requireSessionOwner(c, store, clock) }));
  const post = (action: string, body: unknown, cookie = '', headers = {}) => app.request('/v1/auth/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie, ...headers }, body: JSON.stringify(body),
  });
  const sign = async (message: string, key = keys.privateKey) =>
    getBase58Decoder().decode(await signBytes(key, Buffer.from(message)));
  const issue = async () => {
    const res = await post('nonce', { wallet });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    const { data } = await res.json() as { data: { message: string; expiresAt: string } };
    const cookie = cookiePair(res, 'challenge');
    return { cookie, ...data, proof: { wallet, message: data.message, signature: await sign(data.message) } };
  };
  const me = (cookie: string) => app.request('/private', { headers: { Cookie: cookie } });
  return { app, wallet, post, sign, issue, me, advance(ms: number) { clock += ms; } };
}

function cookiePair(res: Response, kind: 'challenge' | 'session') {
  const value = res.headers.getSetCookie().find((header) => header.startsWith('__Host-4lpha-' + kind + '='));
  assert.ok(value);
  for (const flag of ['Secure', 'HttpOnly', 'Path=/', 'SameSite=Lax']) assert.ok(value.includes(flag), flag);
  return value.split(';')[0]!;
}

describe('Solflare message sign-in (offline)', () => {
  it('issues a domain-bound challenge, authenticates the wallet and revokes the server session on logout', async () => {
    const c = await client();
    const q = await c.issue();
    assert.ok(q.message.startsWith('web.example wants you to sign in with your Solana account:\n' + c.wallet + '\n'));
    assert.ok(q.message.endsWith('Expiration Time: ' + q.expiresAt));
    const res = await c.post('verify', q.proof, q.cookie);
    assert.deepEqual(await res.json(), { data: { owner: c.wallet } });
    const session = cookiePair(res, 'session');
    assert.deepEqual(await (await c.me(session)).json(), { owner: c.wallet });
    assert.equal((await c.me(session + 'a')).status, 401);
    const out = await c.post('logout', {}, session);
    assert.equal(out.status, 200);
    assert.match(out.headers.getSetCookie().find((s) => s.startsWith('__Host-4lpha-session='))!, /Max-Age=0/);
    assert.equal((await c.me(session)).status, 401);
    assert.equal((await c.post('verify', q.proof, q.cookie)).status, 401);
    assert.equal((await c.post('logout', {})).status, 200);
  });

  it('GET /v1/auth/session answers the session owner from the store, and refuses no session, a revoked one or a foreign origin', async () => {
    const c = await client();
    const q = await c.issue();
    const session = cookiePair(await c.post('verify', q.proof, q.cookie), 'session');
    const get = (cookie: string, headers: Record<string, string> = {}) =>
      c.app.request('/v1/auth/session', { headers: { 'Content-Type': 'application/json', Cookie: cookie, ...headers } });
    const ok = await get(session, { Origin: 'https://web.example' });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { data: { owner: c.wallet } });
    assert.equal(ok.headers.get('Cache-Control'), 'no-store');
    assert.equal((await get('')).status, 401);
    assert.equal((await get(session, { Origin: 'https://evil.example' })).status, 401);
    assert.equal((await c.app.request('/v1/auth/session', { headers: { Cookie: session } })).status, 400);
    await c.post('logout', {}, session);
    assert.equal((await get(session)).status, 401);
  });

  it('accepts a challenge only once across concurrent requests', async () => {
    const c = await client();
    const q = await c.issue();
    const results = await Promise.all(Array.from({ length: 5 }, () => c.post('verify', q.proof, q.cookie)));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 401, 401, 401, 401]);
  });

  it('rejects missing or different browser challenges, edited text, another wallet and a wrong signature', async () => {
    const c = await client();
    const q = await c.issue();
    const other = await client();
    const edited = q.message.replace('web.example', 'other.example');
    for (const [proof, cookie] of [
      [q.proof, ''], [q.proof, (await c.issue()).cookie], [q.proof, q.cookie + 'f'],
      [{ ...q.proof, message: edited, signature: await c.sign(edited) }, q.cookie],
      [{ ...q.proof, wallet: other.wallet }, q.cookie],
      [{ ...q.proof, signature: await other.sign(q.message) }, q.cookie],
    ] as const) {
      const r = await c.post('verify', proof, cookie);
      assert.equal(r.status, 401);
      assert.equal(r.headers.get('Set-Cookie'), null);
    }
    assert.equal((await c.post('verify', q.proof, q.cookie)).status, 200);
  });

  it('enforces challenge and session expiry at the server', async () => {
    const c = await client();
    const first = await c.issue();
    const session = cookiePair(await c.post('verify', first.proof, first.cookie), 'session');
    const second = await c.issue();
    c.advance(5 * 60_000);
    assert.equal((await c.post('verify', second.proof, second.cookie)).status, 410);
    assert.equal((await c.me(session)).status, 200);
    c.advance((24 * 60 - 5) * 60_000);
    assert.equal((await c.me(session)).status, 401);
  });

  it('rejects cross-origin posts, form requests, malformed fields and oversized bodies', async () => {
    const c = await client();
    const q = await c.issue();
    assert.equal((await c.post('verify', q.proof, q.cookie, { Origin: 'https://other.example' })).status, 401);
    assert.equal((await c.post('logout', {}, '', { 'Sec-Fetch-Site': 'cross-site' })).status, 401);
    assert.equal((await c.post('nonce', { wallet: c.wallet }, '', { 'Content-Type': 'text/plain' })).status, 400);
    assert.equal((await c.post('nonce', { wallet: 'invalid' })).status, 400);
    assert.equal((await c.post('nonce', { wallet: '0'.repeat(44) })).status, 400);
    assert.equal((await c.post('verify', { ...q.proof, signature: 'not-base58' }, q.cookie)).status, 400);
    assert.equal((await c.post('verify', { ...q.proof, signature: '0'.repeat(88) }, q.cookie)).status, 400);
    assert.equal((await c.post('nonce', { wallet: c.wallet, padding: 'x'.repeat(5000) })).status, 400);
  });
});
