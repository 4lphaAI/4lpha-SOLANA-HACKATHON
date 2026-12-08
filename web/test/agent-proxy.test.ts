// The agent proxy entry's allowlist: the Grid agent routes are added there, nothing else opens, and the manual entry's
// allowlist stays exactly as it was.
import { describe, expect, it } from 'vitest';
import { agentOrManualPath, agentPath, manualPath, planeProxy } from '../lib/manual/proxy';

const owner = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const ag = 'ag_7d1e2c3b-4a5f-4e6d-8c7b-9a0f1e2d3c4b';
const op = 'op_0b6d6f43-8c6f-4c3e-9d0b-6a1c2f3e4d5a';

describe('agent routes through the proxy', () => {
  it('allows the agent reads and actions', () => {
    for (const p of ['strategies', 'strategies/grid/backtest', 'strategies/neutral-carry/backtest', 'phoenix-session', 'agents/' + ag, 'agents/' + ag + '/activity', 'operations/' + op, 'wallets/' + owner + '/balances']) {
      expect([p, agentOrManualPath(p, 'GET'), manualPath(p, 'GET')]).toEqual([p, true, false]);
    }
    for (const p of ['drafts/validate', 'deploy/prepare', 'deploy/confirm', 'phoenix-session/nonce', 'phoenix-session/verify',
      ...['pause', 'resume', 'stop', 'withdraw/prepare', 'withdraw/confirm', 'revoke/prepare', 'revoke/confirm', 'swap/prepare', 'swap/confirm'].map((a) => 'agents/' + ag + '/' + a)]) {
      expect([p, agentOrManualPath(p, 'POST'), manualPath(p, 'POST')]).toEqual([p, true, false]);
    }
  });

  it('refuses unknown paths, wrong ids and wrong methods', () => {
    const get = ['agents/ag_123', 'agents/' + ag.toUpperCase(), 'operations/op_123', 'operations/' + op + '/x', 'strategies/regime/backtest', 'phoenix-session/nonce', 'wallets/xyz/balances', 'drafts/validate', 'deploy/prepare', 'agents/' + ag + '/stop'];
    for (const p of get) expect([p, agentOrManualPath(p, 'GET')]).toEqual([p, false]);
    const post = ['strategies', 'agents/' + ag, 'agents/' + ag + '/delete', 'agents/ag_1/stop', 'deploy/other', 'operations/' + op, 'agents/' + ag + '/withdraw', 'phoenix-session/other', 'phoenix-session', 'agents/' + ag + '/swap', 'agents/' + ag + '/swap/other'];
    for (const p of post) expect([p, agentOrManualPath(p, 'POST')]).toEqual([p, false]);
    expect(agentPath('owners/' + owner + '/account', 'GET')).toBe(false);
  });

  it('keeps the manual routes, and the agent entry still serves them', () => {
    expect(agentOrManualPath('owners/' + owner + '/account', 'GET')).toBe(true);
    expect(agentOrManualPath('auth/verify', 'POST')).toBe(true);
    expect(manualPath('owners/' + owner + '/account', 'GET')).toBe(true);
    expect(manualPath('owners/' + owner + '/agents', 'GET')).toBe(true);
    expect(manualPath('operations/manual_0b6d6f43-8c6f-4c3e-9d0b-6a1c2f3e4d5a', 'GET')).toBe(true);
    expect(manualPath('manual/submit', 'POST')).toBe(true);
    expect(manualPath('auth/nonce', 'POST')).toBe(true);
    expect(manualPath('manual/orders/prepare', 'GET')).toBe(false);
  });

  it('forwards an allowed agent POST with the session cookie and refuses a cross-site one', async () => {
    let seen: { url: string; cookie: string | null; origin: string | null } | null = null;
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: URL, init: RequestInit) => {
      const h = new Headers(init.headers);
      seen = { url: String(url), cookie: h.get('cookie'), origin: h.get('origin') };
      return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
    }) as typeof fetch;
    try {
      const stop = () => new Request('https://localhost:3443/api/agent/plane/agents/' + ag + '/stop', {
        method: 'POST', body: '{}',
        headers: { origin: 'https://localhost:3443', 'content-type': 'application/json', cookie: '__Host-4lpha-session=abc; other=1' },
      });
      expect((await planeProxy(stop(), ['agents', ag, 'stop'], 'http://127.0.0.1:4318')).status).toBe(404);
      const res = await planeProxy(stop(), ['agents', ag, 'stop'], 'http://127.0.0.1:4318', agentOrManualPath);
      expect(res.status).toBe(200);
      expect(seen).toEqual({ url: 'http://127.0.0.1:4318/v1/agents/' + ag + '/stop', cookie: '__Host-4lpha-session=abc', origin: 'https://localhost:3443' });
      const cross = new Request('https://localhost:3443/api/agent/plane/deploy/prepare', { method: 'POST', body: '{}', headers: { origin: 'https://evil.example', 'content-type': 'application/json' } });
      expect((await planeProxy(cross, ['deploy', 'prepare'], 'http://127.0.0.1:4318', agentOrManualPath)).status).toBe(403);
    } finally {
      globalThis.fetch = original;
    }
  });
});
