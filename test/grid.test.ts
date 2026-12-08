import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { FeatureFlags } from '../src/config/env.ts';
import type { Market } from '../src/domain/markets.ts';
import { AppError } from '../src/http/envelope.ts';
import type { MarketSnapshot } from '../src/services/market-data.ts';
import { gridBacktestResponse, gridDistribution, type GridDistributionRow } from '../src/strategies/grid/backtest.ts';
import { checkGridCaps, tierMaxLeverage } from '../src/strategies/grid/caps.ts';
import { GRID_PRESETS, STOP_STEPS } from '../src/strategies/grid/config.ts';
import { minAmountForOneLot, planGridCustom, planGridPreset, type CustomPlanInput, type GridPlan, type GridPlanResult, type PresetPlanInput } from '../src/strategies/grid/plan.ts';
import type { GridSimRequest } from '../src/strategies/grid/validate.ts';
import { strategyCatalog } from '../src/strategies/catalog.ts';
import { ConfigError, loadConfig } from '../src/config/env.ts';
import { type ValidationContext, validateAnyDraft, validateDraft } from '../src/strategies/validate.ts';
import type { VenueMarket } from '../src/venue/phoenix/types.ts';

// Phoenix market config and marks read on 2026-12-04 (public API).
const FACTS: Record<Market, { tickSize: number; lots: number; mark: string; maxLev: number }> = {
  SOL: { tickSize: 100, lots: 2, mark: '66.89', maxLev: 25 },
  BTC: { tickSize: 100, lots: 4, mark: '50898', maxLev: 40 },
  ETH: { tickSize: 100, lots: 3, mark: '1544.6', maxLev: 25 },
  HYPE: { tickSize: 10, lots: 2, mark: '61.899', maxLev: 10 },
};
const MARKETS_ = Object.keys(FACTS) as Market[];
const NOW = Date.UTC(2026, 11, 4, 10, 0, 0);
const GRID_ON: FeatureFlags = { neutralCarry: false, grid: true, regime: false, killSwitch: false };

function venueMarket(market: Market, over: Partial<VenueMarket> = {}): VenueMarket {
  const f = FACTS[market];
  return {
    symbol: market, status: 'active', baseLotsDecimals: f.lots, tickSize: f.tickSize, takerFeeBps: 3.5, makerFeeBps: 0.5,
    maxLeverage: f.maxLev, leverageTiers: [{ maxSizeBaseLots: 1e12, maxLeverage: f.maxLev }], openInterestCapLots: 10n ** 12n,
    openInterestLots: 0n, isolatedOnly: false, maintenanceBps: 5000, ...over,
  };
}

function snapshot(market: Market, over: Partial<VenueMarket> = {}, mark = FACTS[market].mark): MarketSnapshot {
  return {
    venueMarket: venueMarket(market, over),
    stats: { symbol: market, markPrice: mark, oraclePrice: mark, fundingRate1h: '0.0000125', fundingApr: '0.1095', dayVolumeUsd: '1', openInterestBase: '1', asOf: '2026-12-04T10:00:00Z' },
    collateral: undefined,
  };
}

function presetInput(market: Market, preset = GRID_PRESETS[1]!, amountMicro = 1_000_000_000n): PresetPlanInput {
  const f = FACTS[market];
  return { markPrice: f.mark, tickSize: f.tickSize, baseLotsDecimals: f.lots, halfWidthBps: preset.halfWidthBps, levelsPerSide: preset.levelsPerSide, leverage: 1, amountMicro };
}
function customInput(market: Market, lowerPrice: string, upperPrice: string, gridCount: number, over: Partial<CustomPlanInput> = {}): CustomPlanInput {
  const f = FACTS[market];
  return { markPrice: f.mark, tickSize: f.tickSize, baseLotsDecimals: f.lots, lowerPrice, upperPrice, gridCount, leverage: 1, amountMicro: 1_000_000_000n, ...over };
}
function must(r: GridPlanResult): GridPlan {
  assert.ok(r.ok, `plan failed: ${r.ok ? '' : r.reason}`);
  return r.plan;
}

/** Brute force: the price walks through every buy to the lower stop (or every sell to the upper) and closes there. */
function walkLoss(p: GridPlan, side: 'buy' | 'sell'): bigint {
  let loss = 0n;
  for (const s of p.slots) {
    if (s.startSide !== side) continue;
    loss += (side === 'buy' ? s.priceTicks - p.stopLowerTicks : p.stopUpperTicks - s.priceTicks) * p.lotsPerLevel * p.tickSize;
  }
  return loss;
}

function checkGridShape(p: GridPlan) {
  assert.equal(p.slots.length, p.gridCount + 1);
  for (let k = 1; k < p.slots.length; k++) assert.equal(p.slots[k]!.priceTicks - p.slots[k - 1]!.priceTicks, p.stepTicks);
  assert.equal(p.slots[p.emptySlot]!.startSide, null);
  assert.equal(p.slots.filter((s) => s.startSide === 'buy').length, p.buyLevels);
  assert.equal(p.slots.filter((s) => s.startSide === 'sell').length, p.sellLevels);
  assert.equal(p.buyLevels + p.sellLevels, p.gridCount);
  for (const s of p.slots) {
    if (s.startSide === 'buy') assert.ok(s.k < p.emptySlot);
    if (s.startSide === 'sell') assert.ok(s.k > p.emptySlot);
  }
  // the empty line is the line nearest the mark
  const d = (k: number) => { const x = p.slots[k]!.priceTicks - p.markTicks; return x < 0n ? -x : x; };
  for (let k = 0; k <= p.gridCount; k++) assert.ok(d(p.emptySlot) <= d(k));
  assert.ok(p.stopLowerTicks > 0n && p.stopLowerTicks < p.lowerTicks && p.stopUpperTicks > p.upperTicks);
  assert.equal(p.maxLongLots, BigInt(p.buyLevels) * p.lotsPerLevel);
  assert.equal(p.maxShortLots, BigInt(p.sellLevels) * p.lotsPerLevel);
  assert.equal(p.longWalkLossMicro, walkLoss(p, 'buy'));
  assert.equal(p.shortWalkLossMicro, walkLoss(p, 'sell'));
  const inv = p.longWalkLossMicro > p.shortWalkLossMicro ? p.longWalkLossMicro : p.shortWalkLossMicro;
  assert.ok(p.worstLossMicro > inv, 'costs are added');
}

describe('grid plan: presets', () => {
  it('builds an exact, centred tick grid for every market and preset', () => {
    for (const market of MARKETS_) {
      for (const preset of GRID_PRESETS) {
        const p = must(planGridPreset(presetInput(market, preset)));
        checkGridShape(p);
        const n = preset.levelsPerSide;
        assert.equal(p.gridCount, 2 * n);
        assert.equal(p.emptySlot, n, 'centred: the middle line is empty');
        assert.equal(p.slots[n]!.priceTicks, p.markTicks);
        assert.equal(p.stopLowerTicks, p.lowerTicks - BigInt(STOP_STEPS) * p.stepTicks);
        assert.equal(p.stopUpperTicks, p.upperTicks + BigInt(STOP_STEPS) * p.stepTicks);
        assert.equal(p.longWalkLossMicro, p.shortWalkLossMicro, 'symmetric');
      }
    }
  });

  it('converts ticks with tickSize x 10^baseLotsDecimals (SOL 0.01, BTC 1, ETH 0.1, HYPE 0.001 USD)', () => {
    assert.equal(must(planGridPreset(presetInput('SOL'))).tickMicro, 10_000n);
    assert.equal(must(planGridPreset(presetInput('BTC'))).tickMicro, 1_000_000n);
    assert.equal(must(planGridPreset(presetInput('ETH'))).tickMicro, 100_000n);
    assert.equal(must(planGridPreset(presetInput('HYPE'))).tickMicro, 1_000n);
    assert.equal(must(planGridPreset(presetInput('SOL'))).markTicks, 6689n);
  });

  it('sizes lots per order from leverage x amount over all orders, rounding down', () => {
    // 1,000 USDC over 30 orders at 66.89: 0.4983 SOL = 49 lots
    assert.equal(must(planGridPreset(presetInput('SOL'))).lotsPerLevel, 49n);
  });

  it('the worst loss at 1x is close to the backtest worst for the same preset (SOL wide about 7 %)', () => {
    const p = must(planGridPreset(presetInput('SOL', GRID_PRESETS[2], 10_000_000_000n)));
    const share = Number(p.worstLossMicro) / 10_000_000_000;
    assert.ok(share > 0.068 && share < 0.076, `share ${share}`);
  });

  it('the closed form agrees with the brute force for odd and even counts', () => {
    for (const n of [1, 2, 3, 7, 12, 15, 20]) {
      checkGridShape(must(planGridPreset({ markPrice: '100', tickSize: 1, baseLotsDecimals: 2, halfWidthBps: 2000, levelsPerSide: n, leverage: 1, amountMicro: 10_000_000_000n })));
    }
  });
});

describe('grid plan: free range and stops', () => {
  it('places buys below and sells above the line nearest the mark, for an off-centre range', () => {
    // SOL at 66.89 in 60 to 90 with 10 grids: step 3, lines 60, 63, ..., 90; nearest line 66 (index 2)
    const p = must(planGridCustom(customInput('SOL', '60', '90', 10)));
    checkGridShape(p);
    assert.equal(p.stepTicks, 300n);
    assert.equal(p.emptySlot, 2);
    assert.equal(p.buyLevels, 2);
    assert.equal(p.sellLevels, 8);
    assert.ok(p.maxShortLots > p.maxLongLots, 'leans short');
    assert.ok(p.shortWalkLossMicro > p.longWalkLossMicro);
  });

  it('rounds the lower price up and the upper price down to ticks, and keeps a whole-tick step', () => {
    const p = must(planGridCustom(customInput('SOL', '60.005', '75.009', 7)));
    assert.equal(p.lowerTicks, 6001n);
    assert.equal(p.stepTicks, (7500n - 6001n) / 7n);
    assert.equal(p.upperTicks, p.lowerTicks + 7n * p.stepTicks);
    assert.ok(p.upperTicks <= 7500n);
  });

  it('takes custom stops, never closer to the range than asked', () => {
    const p = must(planGridCustom(customInput('SOL', '60', '75', 10, { stopLowerPrice: '55.555', stopUpperPrice: '80.001' })));
    assert.equal(p.stopLowerTicks, 5555n);
    assert.equal(p.stopUpperTicks, 8001n);
    checkGridShape(p);
  });

  it('refuses a mark outside the range or at an edge, inverted ranges, stops inside the range, tiny steps', () => {
    assert.deepEqual(planGridCustom(customInput('SOL', '70', '90', 10)), { ok: false, reason: 'mark_out_of_range' });
    assert.deepEqual(planGridCustom(customInput('SOL', '66.5', '90', 10)), { ok: false, reason: 'mark_out_of_range' }, 'the nearest line is the lowest one: no buy');
    assert.deepEqual(planGridCustom(customInput('SOL', '90', '60', 10)), { ok: false, reason: 'bad_range' });
    assert.deepEqual(planGridCustom(customInput('SOL', '60', '75', 10, { stopLowerPrice: '61' })), { ok: false, reason: 'bad_stop' });
    assert.deepEqual(planGridCustom(customInput('SOL', '60', '75', 10, { stopUpperPrice: '74' })), { ok: false, reason: 'bad_stop' });
    assert.deepEqual(planGridCustom(customInput('SOL', '66', '68', 40)), { ok: false, reason: 'step_too_small' });
    assert.deepEqual(planGridCustom(customInput('SOL', '60', '75', 1)), { ok: false, reason: 'bad_input' });
  });

  it('refuses zero lots, bad prices and bad inputs', () => {
    assert.deepEqual(planGridPreset(presetInput('BTC', GRID_PRESETS[2], 10_000_000n)), { ok: false, reason: 'zero_lots' });
    assert.deepEqual(planGridPreset({ ...presetInput('SOL'), markPrice: '0' }), { ok: false, reason: 'bad_price' });
    assert.deepEqual(planGridPreset({ ...presetInput('SOL'), markPrice: 'abc' }), { ok: false, reason: 'bad_price' });
    assert.deepEqual(planGridPreset({ ...presetInput('SOL'), tickSize: 0 }), { ok: false, reason: 'bad_market' });
    assert.deepEqual(planGridPreset({ ...presetInput('SOL'), levelsPerSide: 0 }), { ok: false, reason: 'bad_input' });
    assert.deepEqual(planGridPreset({ ...presetInput('SOL'), leverage: 1.5 }), { ok: false, reason: 'bad_input' });
    assert.deepEqual(planGridPreset({ ...presetInput('SOL'), halfWidthBps: 100, levelsPerSide: 20 }), { ok: false, reason: 'step_too_small' });
  });

  it('minAmountForOneLot gives the smallest whole-USDC amount with one lot per order', () => {
    for (const market of MARKETS_) {
      for (const preset of GRID_PRESETS) {
        const markMicro = must(planGridPreset(presetInput(market, preset))).markMicro;
        const min = minAmountForOneLot(markMicro, 2 * preset.levelsPerSide, 1, FACTS[market].lots);
        assert.equal(min % 1_000_000n, 0n);
        assert.ok(planGridPreset(presetInput(market, preset, min)).ok, `${market} ${preset.id} at the minimum`);
        assert.deepEqual(planGridPreset(presetInput(market, preset, min - 1_000_000n)), { ok: false, reason: 'zero_lots' });
      }
    }
    assert.equal(minAmountForOneLot(must(planGridPreset(presetInput('BTC'))).markMicro, 40, 1, 4), 204_000_000n);
  });
});

describe('grid caps', () => {
  const plan = (market: Market, amount = 1_000_000_000n, preset = GRID_PRESETS[1]!) => must(planGridPreset(presetInput(market, preset, amount)));

  it('passes a normal draft on every market', () => {
    for (const market of MARKETS_) {
      assert.deepEqual(checkGridCaps({ market, plan: plan(market), venueMarket: venueMarket(market), platformUsedMicro: 0n }), []);
    }
  });

  it('refuses an inactive or isolated-only market, unknown open interest and missing tiers', () => {
    const rules = (vm: Partial<VenueMarket>) => checkGridCaps({ market: 'SOL', plan: plan('SOL'), venueMarket: venueMarket('SOL', vm), platformUsedMicro: 0n }).map((i) => i.rule);
    assert.ok(rules({ status: 'paused' }).includes('market_inactive'));
    assert.ok(rules({ isolatedOnly: true }).includes('market_isolated_only'));
    assert.ok(rules({ openInterestLots: null }).includes('open_interest_unknown'));
    assert.ok(rules({ openInterestCapLots: 100n, openInterestLots: 90n }).includes('phoenix_open_interest_cap'));
    assert.ok(rules({ leverageTiers: [{ maxSizeBaseLots: 10, maxLeverage: 25 }] }).includes('leverage_tier_unknown'));
  });

  it('refuses a free range far from the price', () => {
    const p = must(planGridCustom(customInput('SOL', '30', '140', 20)));
    assert.ok(checkGridCaps({ market: 'SOL', plan: p, venueMarket: venueMarket('SOL'), platformUsedMicro: 0n }).some((i) => i.rule === 'range_too_wide'));
  });

  it('applies the 4lpha Grid cap per market with a nearest valid amount', () => {
    const issues = checkGridCaps({ market: 'HYPE', plan: plan('HYPE'), venueMarket: venueMarket('HYPE'), platformUsedMicro: 4_500_000_000n });
    assert.equal(issues.find((i) => i.rule === 'platform_cap')?.nearestValid, '500000000');
    const full = checkGridCaps({ market: 'HYPE', plan: plan('HYPE'), venueMarket: venueMarket('HYPE'), platformUsedMicro: 5_000_000_000n });
    assert.ok(full.some((i) => i.rule === 'platform_cap' && i.nearestValid === undefined));
  });

  it('refuses stops so far that a run to one would bring liquidation close', () => {
    const far = must(planGridCustom(customInput('SOL', '60', '75', 10, { stopLowerPrice: '5', stopUpperPrice: '200' })));
    const rules = checkGridCaps({ market: 'SOL', plan: far, venueMarket: venueMarket('SOL'), platformUsedMicro: 0n }).map((i) => i.rule);
    assert.ok(rules.includes('liquidation_too_close'));
  });

  it('refuses an upper stop at or above 1.9 x the mark, and stops so far that the equity stop would sit at or below zero', () => {
    const rules = (p: GridPlan) => checkGridCaps({ market: 'SOL', plan: p, venueMarket: venueMarket('SOL'), platformUsedMicro: 0n }).map((i) => i.rule);
    // mark 66.89: 1.9 x = 127.091
    assert.ok(!rules(must(planGridCustom(customInput('SOL', '60', '75', 10, { stopUpperPrice: '127.00' })))).includes('upper_stop_too_far'));
    assert.ok(rules(must(planGridCustom(customInput('SOL', '60', '75', 10, { stopUpperPrice: '127.10' })))).includes('upper_stop_too_far'));
    // 50 to 70 with 20 grids at 66.89: 17 buys, 3 sells; a lower stop near zero loses most of the amount
    const near = must(planGridCustom(customInput('SOL', '50', '70', 20, { stopLowerPrice: '45' })));
    const far = must(planGridCustom(customInput('SOL', '50', '70', 20, { stopLowerPrice: '1' })));
    assert.ok((near.worstLossMicro * 3n) / 2n < near.amountMicro && !rules(near).includes('stops_too_far'));
    assert.ok((far.worstLossMicro * 3n) / 2n >= far.amountMicro && rules(far).includes('stops_too_far'));
  });

  it('refuses orders whose initial margin is too large for the market (a 1.2x market)', () => {
    const vm = venueMarket('SOL', { leverageTiers: [{ maxSizeBaseLots: 1e12, maxLeverage: 1.2 }] });
    assert.ok(checkGridCaps({ market: 'SOL', plan: plan('SOL'), venueMarket: vm, platformUsedMicro: 0n }).some((i) => i.rule === 'margin_too_high'));
  });

  it('tierMaxLeverage picks the first tier covering the size, null past the last', () => {
    const vm = venueMarket('SOL', { leverageTiers: [{ maxSizeBaseLots: 100, maxLeverage: 25 }, { maxSizeBaseLots: 1000, maxLeverage: 10 }] });
    assert.equal(tierMaxLeverage(vm, 100n), 25);
    assert.equal(tierMaxLeverage(vm, 101n), 10);
    assert.equal(tierMaxLeverage(vm, 1001n), null);
  });
});

const FAKE_ROW: GridDistributionRow = {
  market: 'SOL', preset: 'standard', leverage: 1, period: { from: '2023-05-12', to: '2026-12-03' }, horizonDays: 30, windows: 182,
  positiveShare: '0.3', median: '-0.01', p10: '-0.04', worst: '-0.05', best: '0.06', stoppedShare: '0.8', liquidations: 0,
  stress: { median: '-0.012', p10: '-0.05', worst: '-0.12', positiveShare: '0.3' },
};

function gridCtx(over: Partial<ValidationContext> = {}, snap: (m: Market) => MarketSnapshot = (m) => snapshot(m)): ValidationContext {
  return { flags: GRID_ON, nowMs: NOW, snapshot: async (m) => snap(m), phoenixFunding: async () => [], platformUsedMicro: async () => 0n, ...over };
}
const presetDraft = (over: Record<string, unknown> = {}) => ({ strategyId: 'grid', market: 'SOL', preset: 'standard', params: { leverage: 1 }, amountMicro: '100000000', ...over });
const rangeDraft = (over: Record<string, unknown> = {}) => ({ strategyId: 'grid', market: 'SOL', range: { lowerPrice: '60', upperPrice: '75', gridCount: 10 }, amountMicro: '100000000', ...over });

describe('grid drafts/validate', () => {
  it('the server ceiling (AGENT_MAX_USDC) refuses a larger amount with the nearest valid one, and reaches the catalog', async () => {
    const over = await validateAnyDraft(presetDraft({ amountMicro: '25000000' }), gridCtx({ agentMaxMicro: 20_000_000n }));
    assert.equal(over.ok, false);
    if (over.ok) throw new Error('expected a refusal');
    const e = over.errors.find((x) => x.field === 'amountMicro')!;
    assert.deepEqual([e.rule, e.nearestValid], ['max', '20000000']);
    assert.match(e.message, /maximum on this server is 20/);
    const noMax = async (amountMicro: string, agentMaxMicro: bigint | null) => {
      const r = await validateAnyDraft(presetDraft({ amountMicro }), gridCtx({ agentMaxMicro }));
      return r.ok || !r.errors.some((x) => x.rule === 'max');
    };
    assert.equal(await noMax('20000000', 20_000_000n), true, 'at the ceiling');
    assert.equal(await noMax('25000000', null), true, 'no ceiling set');
    const view = (cap: bigint | null) => strategyCatalog(GRID_ON, cap).find((s) => s.id === 'grid')!.maxAmountMicro;
    assert.deepEqual([view(20_000_000n), view(null), view(5_000_000_000n)], ['20000000', '2000000000', '2000000000']);
    assert.equal(loadConfig({ AGENT_MAX_USDC: '20' }).agentMaxMicro, 20_000_000n);
    assert.equal(loadConfig({ AGENT_MAX_USDC: '12.5' }).agentMaxMicro, 12_500_000n);
    assert.equal(loadConfig({}).agentMaxMicro, null);
    for (const bad of ['0', '-1', '1e3', 'twenty']) assert.throws(() => loadConfig({ AGENT_MAX_USDC: bad }), ConfigError);
  });

  it('a preset draft is normalized to absolute prices with the measured distribution', async () => {
    const r = await validateAnyDraft(presetDraft(), gridCtx());
    assert.ok(r.ok);
    assert.equal(r.normalized.strategyId, 'grid');
    if (r.normalized.strategyId !== 'grid' || !('stopLowerPrice' in r.estimate)) throw new Error('not a grid result');
    assert.equal(r.normalized.preset, 'standard');
    assert.equal(r.normalized.range.gridCount, 30);
    assert.deepEqual(r.normalized.params, { leverage: 1 });
    const e = r.estimate;
    assert.equal(e.buyOrders, 15);
    assert.equal(e.sellOrders, 15);
    assert.equal(r.normalized.stops.lowerPrice, e.stopLowerPrice);
    assert.ok(Number(e.stopLowerPrice) < Number(e.lowerPrice) && Number(e.upperPrice) < Number(e.stopUpperPrice));
    assert.ok(Number(e.worstLossAtStopShare) > 0.03 && Number(e.worstLossAtStopShare) < 0.06);
    assert.equal(e.distribution.market, 'SOL');
    assert.equal(e.distribution.preset, 'standard');
    assert.ok(r.warnings.some((w) => /excluding funding/.test(w)));
    assert.ok(r.warnings.some((w) => /fast-move case/.test(w)));
    assert.ok(r.permissions.some((p) => p.kind === 'deny' && /Withdraw/.test(p.text)));
    assert.ok(r.permissions.some((p) => p.kind === 'deny' && /Swap/.test(p.text)));
  });

  it('a free range is simulated with the exact lines and stops, and refused when no history is loaded', async () => {
    const seen: GridSimRequest[] = [];
    const ctx = gridCtx({ simulateGrid: (_m: Market, req: GridSimRequest) => { seen.push(req); return FAKE_ROW; } });
    const r = await validateAnyDraft(rangeDraft({ stops: { lowerPrice: '55', upperPrice: '80' } }), ctx);
    assert.ok(r.ok);
    if (r.normalized.strategyId !== 'grid') throw new Error('not grid');
    assert.equal(r.normalized.preset, null);
    assert.deepEqual(r.normalized.range, { lowerPrice: '60', upperPrice: '75', gridCount: 10 });
    assert.deepEqual(r.normalized.stops, { lowerPrice: '55', upperPrice: '80' });
    assert.equal(seen.length, 1);
    const req = seen[0]!;
    assert.equal(req.lineRatios.length, 11);
    assert.ok(Math.abs(req.lineRatios[0]! - 60 / 66.89) < 1e-9);
    assert.ok(Math.abs(req.stopLowerRatio - 55 / 66.89) < 1e-9);
    assert.equal(req.leverage, 1);
    assert.equal(req.maxLeverage, 25);
    const none = await validateAnyDraft(rangeDraft(), gridCtx());
    assert.ok(!none.ok);
    assert.equal(none.errors[0]?.rule, 'distribution_unavailable');
  });

  it('a preset with custom stops is simulated, not read from the preset table', async () => {
    let calls = 0;
    const r = await validateAnyDraft(presetDraft({ stops: { lowerPrice: '50' } }), gridCtx({ simulateGrid: () => { calls++; return FAKE_ROW; } }));
    assert.ok(r.ok);
    assert.equal(calls, 1);
  });

  it('warns when the range leans one way', async () => {
    const r = await validateAnyDraft(rangeDraft({ range: { lowerPrice: '60', upperPrice: '90', gridCount: 10 } }), gridCtx({ simulateGrid: () => FAKE_ROW }));
    assert.ok(r.ok);
    assert.ok(r.warnings.some((w) => /leans short/.test(w)));
  });

  it('refuses preset and range together or neither, unknown fields, 2x, bad prices and counts', async () => {
    const both = await validateAnyDraft(presetDraft({ range: { lowerPrice: '60', upperPrice: '75', gridCount: 10 } }), gridCtx());
    assert.ok(!both.ok && both.errors.some((e) => e.rule === 'one_of'));
    const neither = await validateAnyDraft({ strategyId: 'grid', market: 'SOL', amountMicro: '100000000' }, gridCtx());
    assert.ok(!neither.ok && neither.errors.some((e) => e.rule === 'one_of'));
    const bad = await validateAnyDraft(presetDraft({ params: { leverage: 2, range: 5 }, extra: 1 }), gridCtx());
    assert.ok(!bad.ok);
    assert.deepEqual(bad.errors.map((e) => e.field).sort(), ['extra', 'params.leverage', 'params.range']);
    const badRange = await validateAnyDraft(rangeDraft({ range: { lowerPrice: '1e3', upperPrice: '75', gridCount: 10 } }), gridCtx());
    assert.ok(!badRange.ok && badRange.errors[0]?.rule === 'type');
    const badCount = await validateAnyDraft(rangeDraft({ range: { lowerPrice: '60', upperPrice: '75', gridCount: 100 } }), gridCtx());
    assert.ok(!badCount.ok && badCount.errors[0]?.nearestValid === '40');
    const outside = await validateAnyDraft(rangeDraft({ range: { lowerPrice: '70', upperPrice: '90', gridCount: 10 } }), gridCtx({ simulateGrid: () => FAKE_ROW }));
    assert.ok(!outside.ok && outside.errors[0]?.rule === 'mark_out_of_range');
    const stopIn = await validateAnyDraft(rangeDraft({ stops: { lowerPrice: '62' } }), gridCtx({ simulateGrid: () => FAKE_ROW }));
    assert.ok(!stopIn.ok && stopIn.errors[0]?.rule === 'bad_stop');
  });

  it('too small for one lot per order names the minimum, never below the per-user minimum', async () => {
    const r = await validateAnyDraft(presetDraft({ market: 'BTC', preset: 'wide', amountMicro: '50000000' }), gridCtx());
    assert.ok(!r.ok);
    assert.equal(r.errors[0]?.rule, 'too_small_for_lot');
    assert.equal(r.errors[0]?.nearestValid, '204000000');
    const ok = await validateAnyDraft(presetDraft({ market: 'HYPE', preset: 'tight', amountMicro: '20000000' }), gridCtx());
    assert.ok(ok.ok);
    assert.ok(BigInt(ok.minimums.amountMicro) >= 10_000_000n);
  });

  it('fails closed without tickSize, on stale prices, and when the flag is off or the kill switch is on', async () => {
    const noTick = (m: Market): MarketSnapshot => {
      const s = snapshot(m);
      const { tickSize: _dropped, ...vm } = s.venueMarket;
      return { ...s, venueMarket: vm };
    };
    const isCode = (code: string) => (e: unknown) => e instanceof AppError && e.code === code;
    await assert.rejects(validateAnyDraft(presetDraft(), gridCtx({}, noTick)), isCode('venue_unavailable'));
    await assert.rejects(validateAnyDraft(presetDraft(), gridCtx({ nowMs: NOW + 10 * 60_000 })), isCode('venue_unavailable'));
    await assert.rejects(validateAnyDraft(presetDraft(), gridCtx({ flags: { ...GRID_ON, grid: false } })), isCode('strategy_disabled'));
    await assert.rejects(validateAnyDraft(presetDraft(), gridCtx({ flags: { ...GRID_ON, killSwitch: true } })), isCode('strategy_disabled'));
  });

  it('counts other strategies against the Grid cap when no Grid-only figure is given (conservative)', async () => {
    const r = await validateAnyDraft(presetDraft({ market: 'HYPE', amountMicro: '1000000000' }), gridCtx({ platformUsedMicro: async () => 4_500_000_000n }));
    assert.ok(!r.ok && r.errors[0]?.rule === 'platform_cap');
    const ok = await validateAnyDraft(presetDraft({ market: 'HYPE', amountMicro: '1000000000' }), gridCtx({ platformUsedMicro: async () => 4_500_000_000n, gridPlatformUsedMicro: async () => 0n }));
    assert.ok(ok.ok);
  });

  it('validateDraft itself still refuses Grid (the HTTP route uses validateAnyDraft)', async () => {
    await assert.rejects(validateDraft(presetDraft(), gridCtx()), (e: unknown) => e instanceof AppError && e.code === 'not_implemented');
  });
});

describe('grid catalog and backtest data', () => {
  it('lists Grid with its quick picks, flag off by default, honest risks', () => {
    const off = strategyCatalog({ neutralCarry: false, grid: false, regime: false, killSwitch: false }).find((s) => s.id === 'grid')!;
    assert.equal(off.enabled, false);
    assert.deepEqual(off.presets.map((p) => p.id), ['tight', 'standard', 'wide']);
    assert.equal(off.defaultPreset, 'standard');
    assert.ok(off.permissions.some((p) => p.kind === 'deny' && /Withdraw/.test(p.text)));
    assert.ok(off.permissions.some((p) => /by hand/.test(p.text)));
    assert.ok(off.risks.some((r) => /not an expected return/.test(r)));
    assert.ok(!off.risks.some((r) => /usually makes small gains/.test(r)));
    assert.equal(strategyCatalog(GRID_ON).find((s) => s.id === 'grid')!.enabled, true);
  });

  it('has a 1x distribution row for every market and preset, with the stress case never better', () => {
    for (const market of MARKETS_) {
      for (const preset of GRID_PRESETS) {
        const row = gridDistribution(market, preset.id, 1);
        assert.ok(row, `${market} ${preset.id}`);
        assert.ok(row.windows >= 50);
        assert.equal(row.horizonDays, 30);
        for (const v of [row.positiveShare, row.median, row.p10, row.worst, row.best, row.stoppedShare]) assert.match(v, /^-?\d+(\.\d+)?$/);
        assert.ok(Number(row.worst) <= Number(row.p10) && Number(row.p10) <= Number(row.median));
        assert.ok(Number(row.stress.worst) <= Number(row.worst));
      }
    }
    assert.equal(gridDistribution('SOL', 'standard', 3), null);
    assert.ok((gridBacktestResponse().meta.notes as string[]).some((n) => /Never a single backtest return/.test(n)));
  });
});

describe('grid free range on the stored history (skipped without data/grid-history)', async () => {
  const { existsSync } = await import('node:fs');
  const { loadGridHistory } = await import('../src/strategies/grid/history.ts');
  const { simulatedDistribution } = await import('../src/strategies/grid/backtest.ts');
  const dir = new URL('../data/grid-history/', import.meta.url);
  const has = existsSync(dir);
  it('a quick pick simulated through the free-range path matches its precomputed row', { skip: !has }, async () => {
    const history = loadGridHistory(dir);
    const ctx = gridCtx({ simulateGrid: (m: Market, req: GridSimRequest) => simulatedDistribution(history.get(m), m, req) });
    const p = GRID_PRESETS[1]!;
    const sim = await validateAnyDraft(presetDraft({ stops: undefined }), ctx);
    assert.ok(sim.ok);
    // the same quick pick, given as a free range with default stops, is simulated instead of read from the table
    if (sim.normalized.strategyId !== 'grid') throw new Error('not grid');
    const asRange = await validateAnyDraft(rangeDraft({ range: { ...sim.normalized.range } }), ctx);
    assert.ok(asRange.ok && 'distribution' in asRange.estimate);
    const table = gridDistribution('SOL', p.id, 1)!;
    const d = asRange.estimate.distribution;
    assert.equal(d.preset, null);
    assert.equal(d.windows, table.windows);
    assert.ok(Math.abs(Number(d.median) - Number(table.median)) < 0.002, `median ${d.median} vs ${table.median}`);
    assert.ok(Math.abs(Number(d.worst) - Number(table.worst)) < 0.003, `worst ${d.worst} vs ${table.worst}`);
  });
});
