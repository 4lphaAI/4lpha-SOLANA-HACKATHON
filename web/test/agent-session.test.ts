// The web send route's session check (lib/agent/server.ts sessionIsOwner): the plane's session-only route first, the
// account route on an older plane, and a busy plane is a 503 refusal, never "sign in" (2026-12-07: a Phoenix rate limit
// behind the account route refused a signed swap as 401).
import { describe, expect, it } from 'vitest';
import { RouteRefusal, sessionIsOwner } from '../lib/agent/server';

const OWNER = 'acmKWssXsrrnWFvGeUZ6xEK4GCx4QBmBTNipEoRPTrV';
const COOKIE = 'a=1; __Host-4lpha-session=' + 'ab'.repeat(32);
type Reply = { status: number; body?: unknown } | 'throw';

function plane(replies: Record<string, Reply>) {
  const calls: { path: string; headers: Record<string, string> }[] = [];
  const f = (async (url: URL | string, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    calls.push({ path, headers: { ...(init?.headers as Record<string, string>) } });
    const r = replies[path] ?? { status: 404 };
    if (r === 'throw') throw new Error('network');
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return { f, calls };
}
const check = (p: ReturnType<typeof plane>, cookie: string | null = COOKIE) => sessionIsOwner(p.f, 'http://plane', cookie, OWNER, 'https://localhost:3443');
const refused503 = async (promise: Promise<unknown>) => {
  await expect(promise).rejects.toBeInstanceOf(RouteRefusal);
  await expect(promise).rejects.toMatchObject({ status: 503 });
};

describe('send route session check', () => {
  it('reads the session-only route with the session cookie, JSON content type and the site origin; no venue read', async () => {
    const p = plane({ '/v1/auth/session': { status: 200, body: { data: { owner: OWNER } } } });
    expect(await check(p)).toBe(true);
    expect(p.calls.map((c) => c.path)).toEqual(['/v1/auth/session']);
    expect(p.calls[0]!.headers).toMatchObject({ cookie: '__Host-4lpha-session=' + 'ab'.repeat(32), 'content-type': 'application/json', origin: 'https://localhost:3443' });
  });

  it('a missing, foreign or other-wallet session is not the owner', async () => {
    expect(await check(plane({}), null)).toBe(false);
    expect(await check(plane({ '/v1/auth/session': { status: 401 } }))).toBe(false);
    expect(await check(plane({ '/v1/auth/session': { status: 403 } }))).toBe(false);
    expect(await check(plane({ '/v1/auth/session': { status: 200, body: { data: { owner: 'someone-else' } } } }))).toBe(false);
  });

  it('a busy or silent plane is a 503 refusal, not a sign-in error', async () => {
    await refused503(check(plane({ '/v1/auth/session': { status: 503 } })));
    await refused503(check(plane({ '/v1/auth/session': 'throw' })));
  });

  it('an older plane without the route falls back to the account route, where a Phoenix rate limit is still a 503', async () => {
    const p = plane({ ['/v1/owners/' + OWNER + '/account']: { status: 200, body: { data: { owner: OWNER } } } });
    expect(await check(p)).toBe(true);
    expect(p.calls.map((c) => c.path)).toEqual(['/v1/auth/session', '/v1/owners/' + OWNER + '/account']);
    await refused503(check(plane({ ['/v1/owners/' + OWNER + '/account']: { status: 503 } })));
    expect(await check(plane({ ['/v1/owners/' + OWNER + '/account']: { status: 401 } }))).toBe(false);
  });
});
