// HTTP API over replayed Phoenix responses (offline). Checks the docs/API.md shapes and the error envelope.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { loadConfig } from '../src/config/env.ts';
import { createApp, type LogFn, redact } from '../src/http/app.ts';
import { createMarketDataService } from '../src/services/market-data.ts';
import { createMemoryStore } from '../src/store/memory.ts';
import type { Store } from '../src/store/types.ts';
import { createHyperliquidFundingReader } from '../src/venue/hyperliquid/funding.ts';
import { createRisePhoenixReader } from '../src/venue/phoenix/reader.ts';
import { FIXTURE_API_URL, installReplay, RECORDED_AT_MS, type ReplayHandle } from './helpers/replay.ts';

const OWNER = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const HL_URL = 'https://hl.offline.test';
const EXP = /\d[eE][+-]?\d/;

interface Body {
  data: unknown;
  error?: { code: string; message: string };
  meta?: Record<string, unknown>;
}

function makeApp(env: Record<string, string> = {}, store: Store = createMemoryStore()) {
  const logs: string[] = [];
  const log: LogFn = (level, event, fields) => logs.push(JSON.stringify({ level, event, ...fields }));
  const config = loadConfig({ PHOENIX_API_URL: FIXTURE_API_URL, HYPERLIQUID_API_URL: HL_URL, ...env });
  const app = createApp({
    ownerAccount: null,
    config,
    marketData: createMarketDataService(createRisePhoenixReader({ apiUrl: FIXTURE_API_URL }), createHyperliquidFundingReader(HL_URL)),
    store,
    wallets: null,
    now: () => RECORDED_AT_MS,
    log,
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, body === undefined ? { method } : { method, body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } });
    return { status: res.status, body: (await res.json()) as Body };
  };
  return { call, logs };
}

function hyperliquidRows(): unknown[] {
  return Array.from({ length: 48 }, (_, i) => ({ coin: 'BTC', fundingRate: '0.0000125', premium: '0', time: RECORDED_AT_MS - (48 - i) * 3_600_000 }));
}

describe('HTTP API (offline)', () => {
  let replay: ReplayHandle;
  before(() => {
    replay = installReplay((url) => (url.origin === HL_URL ? new Response(JSON.stringify(hyperliquidRows()), { headers: { 'content-type': 'application/json' } }) : undefined));
  });
  after(() => replay.restore());

  it('GET /v1/health', async () => {
    const { call } = makeApp();
    assert.deepEqual(await call('GET', '/v1/health'), { status: 200, body: { data: { ok: true, version: '0.1.0', network: 'mainnet-beta' } } });
  });

  it('serves public Marketplace counts without owner or agent details', async () => {
    const { call } = makeApp();
    assert.deepEqual(await call('GET', '/v1/marketplace/running'), { status: 200, body: { data: [] } });
  });

  it('GET /v1/markets returns the four markets in the contract shape, money as strings without exponents', async () => {
    const { call } = makeApp();
    const { status, body } = await call('GET', '/v1/markets');
    assert.equal(status, 200);
    const list = body.data as Array<Record<string, unknown>>;
    assert.deepEqual(list.map((m) => m.symbol), ['SOL', 'BTC', 'ETH', 'HYPE']);
    for (const m of list) {
      assert.deepEqual(Object.keys(m).sort(), ['asOf', 'collateral', 'dayVolumeUsd', 'fundingApr', 'fundingRate1h', 'markPrice', 'maxLeverage', 'openInterestUsd', 'symbol']);
      for (const k of ['markPrice', 'fundingRate1h', 'fundingApr', 'dayVolumeUsd', 'openInterestUsd']) {
        assert.equal(typeof m[k], 'string', k);
        assert.doesNotMatch(m[k] as string, EXP);
      }
      const c = m.collateral as Record<string, unknown>;
      assert.equal(c.accepted, true);
      assert.equal(typeof c.perTraderCap, 'string');
      assert.equal(typeof c.globalRoom, 'string');
    }
    const btc = list[1]!;
    assert.equal((btc.collateral as Record<string, unknown>).symbol, 'cbBTC');
    assert.equal((btc.collateral as Record<string, unknown>).perTraderCap, '1');
    assert.equal(btc.maxLeverage, 40);
  });

  it('GET /v1/markets/:symbol/funding (phoenix, 1h and 1d)', async () => {
    const { call } = makeApp();
    const h = await call('GET', '/v1/markets/SOL/funding');
    assert.equal(h.status, 200);
    const hd = h.body.data as { symbol: string; source: string; interval: string; points: Array<{ t: string; rate: string }> };
    assert.equal(hd.source, 'phoenix');
    assert.equal(hd.interval, '1h');
    assert.ok(hd.points.length > 100);
    assert.match(hd.points[0]!.t, /^\d{4}-\d\d-\d\dT\d\d:00:00Z$/);
    const d = await call('GET', '/v1/markets/SOL/funding?interval=1d&from=2026-11-28T00:00:00Z');
    const dd = d.body.data as { points: Array<{ t: string; rate: string; hours: number }> };
    assert.ok(dd.points.length >= 5);
    assert.ok(dd.points.every((p) => p.hours >= 1 && p.hours <= 24 && /T00:00:00Z$/.test(p.t)));
  });

  it('GET /v1/markets/:symbol/funding (hyperliquid) is labelled a history proxy', async () => {
    const { call } = makeApp();
    const r = await call('GET', '/v1/markets/BTC/funding?source=hyperliquid&interval=1d&from=2026-12-01T00:00:00Z');
    assert.equal(r.status, 200);
    assert.match(String(r.body.meta?.label), /history proxy/);
  });

  it('validates funding query parameters', async () => {
    const { call } = makeApp();
    assert.equal((await call('GET', '/v1/markets/DOGE/funding')).body.error?.code, 'not_found');
    assert.equal((await call('GET', '/v1/markets/SOL/funding?source=binance')).status, 400);
    assert.equal((await call('GET', '/v1/markets/SOL/funding?interval=5m')).status, 400);
    assert.equal((await call('GET', '/v1/markets/SOL/funding?from=yesterday')).status, 400);
    const clamped = await call('GET', '/v1/markets/SOL/funding?from=2020-01-01T00:00:00Z');
    assert.equal(clamped.status, 200);
    assert.match(String(clamped.body.meta?.clamped), /31 days/);
  });

  it('GET /v1/strategies: disabled unless the flag is exactly 1, and off under the kill switch', async () => {
    const off = (await makeApp().call('GET', '/v1/strategies')).body.data as Array<{ id: string; enabled: boolean }>;
    assert.deepEqual(off.map((s) => [s.id, s.enabled]), [['neutral-carry', false], ['grid', false], ['regime', false], ['futures-dca', false]]);
    const dca = (await makeApp({ STRATEGY_FUTURES_DCA_ENABLED: '1' }).call('GET', '/v1/strategies')).body.data as Array<{ id: string; enabled: boolean }>;
    assert.equal(dca.find((s) => s.id === 'futures-dca')?.enabled, true);
    const on = (await makeApp({ STRATEGY_NEUTRAL_CARRY_ENABLED: '1' }).call('GET', '/v1/strategies')).body.data as Array<{ enabled: boolean }>;
    assert.equal(on[0]?.enabled, true);
    const killed = (await makeApp({ STRATEGY_NEUTRAL_CARRY_ENABLED: '1', KILL_SWITCH: '1' }).call('GET', '/v1/strategies')).body.data as Array<{ enabled: boolean }>;
    assert.equal(killed[0]?.enabled, false);
  });

  it('GET /v1/strategies: Neutral Carry facts come from the constants', async () => {
    const nc = ((await makeApp().call('GET', '/v1/strategies')).body.data as Array<Record<string, unknown>>)[0]!;
    assert.equal(nc.minAmountMicro, '10000000');
    assert.equal(nc.defaultPreset, 'standard');
    assert.deepEqual(nc.presetsByMarket, { SOL: ['conservative', 'standard', 'efficient'], BTC: ['conservative', 'standard', 'efficient'], ETH: ['conservative', 'standard', 'efficient'], HYPE: ['conservative-hype', 'standard-hype'] });
    const presets = nc.presets as Array<{ id: string; bufferCoversRise: string }>;
    assert.deepEqual(presets.map((p) => [p.id, p.bufferCoversRise]), [['conservative', '0.43'], ['standard', '0.25'], ['efficient', '0.14'], ['conservative-hype', '0.54'], ['standard-hype', '0.33']]);
    assert.deepEqual(nc.fees, { venueTakerBps: 3.5, venueMakerBps: 0.5, builderBps: null });
  });

  it('GET /v1/strategies/:id/backtest serves carry history with coverage, and the grid distribution with stops', async () => {
    const { call } = makeApp();
    const nc = await call('GET', '/v1/strategies/neutral-carry/backtest');
    const data = nc.body.data as { source: string; assumptions: { deployedShare: string }; markets: Array<Record<string, unknown>> };
    assert.equal(data.source, 'backtest');
    assert.equal(data.assumptions.deployedShare, '0.9');
    const sol = data.markets.find((m) => m.symbol === 'SOL')!;
    assert.equal(sol.fundingSource, 'hyperliquid');
    assert.equal((sol.byYear as Record<string, string>)['2024'], '0.2758');
    assert.equal((sol.byYearDays as Record<string, number>)['2023'], 234);
    assert.equal((sol.phoenix as Record<string, string>).apr, '0.0125');
    const hype = data.markets.find((m) => m.symbol === 'HYPE')!;
    assert.equal((hype.byYearDays as Record<string, number>)['2024'], 27, 'a partial year is visible as such');
    assert.ok((nc.body.meta?.notes as string[]).some((n) => /not annualised/.test(n)));
    // Per safety level, the levels offered for each market (operator's go, 2026-12-03).
    const presetIds = (m: Record<string, unknown>) => ((m.levels as Array<{ preset: string }> | undefined) ?? []).map((l) => l.preset);
    assert.deepEqual(presetIds(sol), ['conservative', 'standard', 'efficient']);
    assert.deepEqual(presetIds(hype), ['conservative-hype', 'standard-hype']);
    const solLevels = sol.levels as Array<{ bufferBps: number; deployedShare: string; hyperliquid: { apr: string; byYear: Record<string, string> }; phoenix: { apr: string } }>;
    assert.deepEqual(solLevels.map((l) => [l.bufferBps, l.deployedShare]), [[3000, '0.7'], [2000, '0.8'], [1200, '0.88']]);
    for (const l of solLevels) {
      assert.match(l.hyperliquid.apr, /^-?\d+(\.\d+)?$/);
      assert.ok(l.hyperliquid.byYear['2026'] !== undefined, 'every level shows 2026, including its low figures');
      assert.match(l.phoenix.apr, /^-?\d+(\.\d+)?$/);
    }
    const grid = await call('GET', '/v1/strategies/grid/backtest');
    const g = grid.body.data as { strategyId: string; source: string; rows: Array<{ market: string; preset: string; leverage: number; positiveShare: string; worst: string; stress: { worst: string } }> };
    assert.equal(g.strategyId, 'grid');
    assert.equal(g.source, 'backtest');
    assert.equal(g.rows.length, 4 * 3, "every market and quick pick has a 1x row (1x only, ruled 2026-12-04)");
    for (const r of g.rows) {
      assert.match(r.positiveShare, /^\d+(\.\d+)?$/);
      assert.match(r.worst, /^-?\d+(\.\d+)?$/);
      assert.ok(Number(r.stress.worst) <= Number(r.worst), 'the stress case is never better than the base case');
    }
    assert.ok((grid.body.meta?.notes as string[]).some((n) => /not an expected return/.test(n)));
    const regime = await call('GET', '/v1/strategies/regime/backtest');
    assert.ok((regime.body.meta?.missing as Record<string, string>).presets);
    assert.equal((await call('GET', '/v1/strategies/nope/backtest')).status, 404);
  });

  it('POST /v1/drafts/validate: strategy_disabled by default, ok when enabled', async () => {
    const draft = { strategyId: 'neutral-carry', market: 'SOL', preset: 'standard', params: {}, amountMicro: '100000000' };
    const off = await makeApp().call('POST', '/v1/drafts/validate', draft);
    assert.equal(off.status, 403);
    assert.equal(off.body.error?.code, 'strategy_disabled');
    const on = await makeApp({ STRATEGY_NEUTRAL_CARRY_ENABLED: '1' }).call('POST', '/v1/drafts/validate', draft);
    assert.equal(on.status, 200);
    const d = on.body.data as { ok: boolean; normalized: { params: { bufferBps: number } } };
    assert.equal(d.ok, true);
    assert.equal(d.normalized.params.bufferBps, 2000);
  });

  it('POST /v1/drafts/validate shares one Smart Switch candle read across requests in the same minute', async () => {
    const real = createMarketDataService(createRisePhoenixReader({ apiUrl: FIXTURE_API_URL }), createHyperliquidFundingReader(HL_URL));
    let candleReads = 0;
    const app = createApp({
      ownerAccount: null,
      config: loadConfig({ PHOENIX_API_URL: FIXTURE_API_URL, HYPERLIQUID_API_URL: HL_URL, STRATEGY_REGIME_ENABLED: '1' }),
      marketData: { ...real, candles: async () => { candleReads += 1; return []; } },
      store: createMemoryStore(),
      wallets: null,
      now: () => RECORDED_AT_MS,
      log: () => {},
    });
    const draft = JSON.stringify({ strategyId: 'regime', market: 'SOL', preset: 'standard', amountMicro: '15000000' });
    for (let i = 0; i < 3; i++) {
      const res = await app.request('/v1/drafts/validate', { method: 'POST', body: draft, headers: { 'content-type': 'application/json' } });
      assert.equal(res.status, 200);
    }
    assert.equal(candleReads, 1);
  });

  it('POST /v1/drafts/validate writes nothing to the store', async () => {
    const store = createMemoryStore();
    const writes: string[] = [];
    const spy: Store = {
      ...store,
      insertAgent: async (a) => { writes.push('insertAgent'); return store.insertAgent(a); },
      updateAgent: async (id, p, s) => { writes.push('updateAgent'); return store.updateAgent(id, p, s); },
      appendActivity: async (i) => { writes.push('appendActivity'); return store.appendActivity(i); },
      insertOperation: async (o) => { writes.push('insertOperation'); return store.insertOperation(o); },
      updateOperation: async (id, st, p) => { writes.push('updateOperation'); return store.updateOperation(id, st, p); },
    };
    const { call } = makeApp({ STRATEGY_NEUTRAL_CARRY_ENABLED: '1' }, spy);
    await call('POST', '/v1/drafts/validate', { strategyId: 'neutral-carry', market: 'ETH', preset: 'conservative', amountMicro: '300000000' });
    assert.deepEqual(writes, []);
  });

  it('POST /v1/drafts/validate rejects malformed and oversized bodies', async () => {
    const { call } = makeApp({ STRATEGY_NEUTRAL_CARRY_ENABLED: '1' });
    assert.equal((await call('POST', '/v1/drafts/validate', '{not json')).body.error?.code, 'validation_failed');
    const big = await call('POST', '/v1/drafts/validate', { strategyId: 'neutral-carry', pad: 'x'.repeat(20_000) });
    assert.equal(big.status, 400);
  });

  it('unconfigured auth and pending owner actions answer 501 not_implemented', async () => {
    const { call } = makeApp({ STRATEGY_NEUTRAL_CARRY_ENABLED: '1' });
    for (const [m, p] of [
      ['POST', '/v1/auth/nonce'], ['POST', '/v1/auth/verify'], ['POST', '/v1/auth/logout'],
      ['POST', '/v1/deploy/prepare'], ['POST', '/v1/deploy/confirm'], ['GET', '/v1/operations/op_1'],
      ['POST', '/v1/agents/ag_1/pause'], ['POST', '/v1/agents/ag_1/stop'], ['POST', '/v1/agents/ag_1/withdraw/prepare'], ['POST', '/v1/agents/ag_1/revoke/confirm'],
    ] as const) {
      const r = await call(m, p, m === 'POST' ? {} : undefined);
      assert.equal(r.status, 501, p);
      assert.equal(r.body.error?.code, 'not_implemented', p);
    }
  });

  it('mounts the configured owner sign-in route at the contract path', async () => {
    const { call } = makeApp({ SIWS_DOMAIN: 'web.example', SESSION_SECRET: 'a'.repeat(32) });
    const response = await call('POST', '/v1/auth/nonce', { wallet: OWNER });
    assert.equal(response.status, 200);
    assert.match((response.body.data as { message: string }).message, /^web\.example wants you to sign in/);
  });

  it('owner reads: empty agent list, unknown agent, invalid address, balances without RPC', async () => {
    const { call } = makeApp();
    assert.deepEqual(await call('GET', `/v1/owners/${OWNER}/agents`), { status: 200, body: { data: [] } });
    assert.equal((await call('GET', '/v1/owners/not-an-address/agents')).status, 400);
    assert.equal((await call('GET', '/v1/agents/ag_missing')).body.error?.code, 'not_found');
    assert.equal((await call('GET', '/v1/agents/ag_missing/activity')).status, 404);
    const b = await call('GET', `/v1/wallets/${OWNER}/balances`);
    assert.equal(b.status, 503);
    assert.equal(b.body.error?.code, 'venue_unavailable');
  });

  it('unknown routes get the envelope', async () => {
    const r = await makeApp().call('GET', '/v1/nothing');
    assert.deepEqual(r, { status: 404, body: { data: null, error: { code: 'not_found', message: 'Not found.' } } });
  });

  it('a venue failure answers 503 venue_unavailable with no upstream detail; the log has no URL', async () => {
    replay.restore();
    const failing = installReplay(() => new Response('boom at https://rpc.example/?api-key=SECRET', { status: 500 }));
    try {
      const { call, logs } = makeApp();
      const r = await call('GET', '/v1/markets');
      assert.equal(r.status, 503);
      assert.deepEqual(r.body, { data: null, error: { code: 'venue_unavailable', message: 'Phoenix data is not available right now. Try again shortly.' } });
      assert.ok(logs.length > 0);
      for (const l of logs) assert.doesNotMatch(l, /SECRET|https?:\/\//);
    } finally {
      failing.restore();
      replay = installReplay((url) => (url.origin === HL_URL ? new Response(JSON.stringify(hyperliquidRows())) : undefined));
    }
  });

  it('redact strips URLs', () => {
    assert.equal(redact('failed: https://mainnet.helius-rpc.com/?api-key=abc and wss://x.y/z'), 'failed: <url> and <url>');
  });
});
