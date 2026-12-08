import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FeatureFlags } from '../src/config/env.ts';
import type { Market } from '../src/domain/markets.ts';
import { AppError } from '../src/http/envelope.ts';
import type { MarketSnapshot } from '../src/services/market-data.ts';
import { isStrategyEnabled, strategyCatalog } from '../src/strategies/catalog.ts';
import { DCA_SHAPES } from '../src/strategies/futures-dca/config.ts';
import {
  approvedDcaDraft, DCA_DISCLOSURES, minimumDcaAmount, simulateDcaHistory, validateFuturesDca, type DcaValidationContext,
} from '../src/strategies/futures-dca/validate.ts';
import { loadGridHistory } from '../src/strategies/grid/history.ts';
import { assertPricesUsable, validateStrategyDraft, type ValidationContext } from '../src/strategies/validate.ts';
import { parseDeployDraft } from '../src/chain/deploy/service.ts';
import type { VenueMarket } from '../src/venue/phoenix/types.ts';

const NOW = Date.parse('2026-12-06T10:00:00Z');
const history = loadGridHistory(new URL('../data/grid-history/', import.meta.url));

function vm(market: Market, over: Partial<VenueMarket> = {}): VenueMarket {
  return { symbol: market, status: 'active', baseLotsDecimals: 2, tickSize: 100, takerFeeBps: 3.5, makerFeeBps: 0.5, maxLeverage: 25,
    leverageTiers: [{ maxSizeBaseLots: 1e12, maxLeverage: 25 }], openInterestCapLots: 10n ** 12n, openInterestLots: 0n, isolatedOnly: false,
    maintenanceBps: 5000, ...over };
}
function snap(market: Market, mark = '67.15', over: Partial<VenueMarket> = {}): MarketSnapshot {
  return { venueMarket: vm(market, over), collateral: undefined,
    stats: { symbol: market, markPrice: mark, oraclePrice: mark, fundingRate1h: '0', fundingApr: '0', dayVolumeUsd: '1', openInterestBase: '1', asOf: '2026-12-06T10:00:00Z' } };
}
function ctx(over: Partial<DcaValidationContext> = {}, s: (m: Market) => MarketSnapshot = (m) => snap(m)): DcaValidationContext {
  return { nowMs: NOW, snapshot: async (m) => s(m), dcaPlatformUsedMicro: async () => 0n, assertPricesUsable,
    simulateDca: (m, setup) => simulateDcaHistory(history.get(m), setup), ...over };
}
const shape = (id: string) => DCA_SHAPES.find((s) => s.id === id)!;
const draft = (over: Record<string, unknown> = {}) => ({ strategyId: 'futures-dca', market: 'SOL', side: 'long', shape: 'ladder-3-15',
  params: { leverage: 2 }, amountMicro: '100000000', ...over });

test('a named shape normalizes to every explicit integer field, with the round-1 plan, bracket, admission and distribution', async () => {
  const r = await validateFuturesDca(draft(), ctx());
  assert.equal(r.ok, true);
  if (!r.ok) return;
  const s = shape('ladder-3-15');
  assert.deepEqual(r.normalized, { strategyId: 'futures-dca', market: 'SOL', side: 'long', shape: 'ladder-3-15',
    params: { leverage: 2, stepBps: s.stepBps, stepScalePct: s.stepScalePct, adds: s.adds, baseWeight: s.baseWeight, addWeight: s.addWeight,
      takeProfitBps: s.takeProfitBps, stopLossBps: s.stopLossBps }, amountMicro: '100000000' });
  assert.equal(r.estimate.base.qty, '0.42');
  assert.equal(r.estimate.baseLimitPrice, '67.82');
  assert.equal(r.estimate.adds[0]!.price, '65.13');
  assert.equal(r.estimate.adds.length, 8);
  assert.deepEqual(r.estimate.provisionalBracket, { takeProfitPrice: '68.84', stopLossPrice: '59.69' });
  assert.ok(BigInt(r.estimate.worstLossMicro) > 0n);
  assert.ok(r.estimate.distribution.base.windows > 100, 'every complete 30-day window of the stored history');
  assert.ok(r.estimate.distribution.stress.windows === r.estimate.distribution.base.windows);
  assert.ok(r.warnings[0]!.startsWith('If the price runs through every add to the stop'));
  // the normalized draft round-trips through the strict parser the worker and the deploy use
  assert.deepEqual(approvedDcaDraft(r.normalized), r.normalized);
  const again = await validateFuturesDca({ ...r.normalized, params: { ...r.normalized.params } }, ctx());
  assert.equal(again.ok, true);
});

test('research_disclosure_names_lot_rounding_and_base_limit', async () => {
  const r = await validateFuturesDca(draft(), ctx());
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.disclosures, DCA_DISCLOSURES);
  const text = r.disclosures.join(' ');
  assert.match(text, /continuous sizes/);
  assert.match(text, /tick and lot rounding/);
  assert.match(text, /base order sized at its worst price/);
  assert.match(text, /History, not an expected return/);
});

test('field errors: fractions, unknown fields, leverage, shape mismatch, custom without fields, amounts', async () => {
  const rules = async (body: Record<string, unknown>) => {
    const r = await validateFuturesDca(body, ctx());
    return r.ok ? [] : r.errors.map((e) => `${e.field}:${e.rule}${e.nearestValid !== undefined ? '=' + e.nearestValid : ''}`);
  };
  assert.deepEqual(await rules(draft({ shape: 'custom', params: { leverage: 1, stepBps: 100, stepScalePct: 110.5, adds: 3, baseWeight: 1, addWeight: 1, takeProfitBps: 100, stopLossBps: 500 } })),
    ['params.stepScalePct:integer=111']);
  assert.deepEqual(await rules(draft({ extra: 1 })), ['extra:unknown']);
  assert.deepEqual(await rules(draft({ params: { leverage: 5 } })), ['params.leverage:enum=3']);
  assert.deepEqual(await rules(draft({ params: { leverage: 2, takeProfitBps: 200 } })), ['params.takeProfitBps:shape_mismatch=150']);
  assert.equal((await rules(draft({ shape: 'custom', params: { leverage: 1 } }))).length, 7);
  assert.deepEqual(await rules(draft({ amountMicro: '1' })), ['amountMicro:min=10000000']);
  assert.deepEqual(await rules(draft({ amountMicro: '1.5' })), ['amountMicro:type']);
  assert.deepEqual(await rules(draft({ side: 'up' })), ['side:enum=long']);
  assert.deepEqual(await rules(draft({ shape: 'custom', params: { leverage: 1, stepBps: 500, stepScalePct: 150, adds: 10, baseWeight: 1, addWeight: 1, takeProfitBps: 100, stopLossBps: 500 } })),
    ['params.stepBps:deepest_add_too_far']);
});

test('an amount too small for every order names the smallest amount that fits', async () => {
  const r = await validateFuturesDca(draft({ amountMicro: '10000000', params: { leverage: 1 } }), ctx());
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.errors[0]!.rule, 'too_small_for_orders');
  const min = BigInt(r.errors[0]!.nearestValid!);
  assert.equal(min, minimumDcaAmount({ tickSize: 100n, baseLotsDecimals: 2 }, 'long', 1, shape('ladder-3-15'), 6715n));
  const ok = await validateFuturesDca(draft({ amountMicro: min.toString(), params: { leverage: 1 } }), ctx());
  assert.equal(ok.ok, true, 'the nearest valid amount passes');
  const below = await validateFuturesDca(draft({ amountMicro: (min - 1_000_000n).toString(), params: { leverage: 1 } }), ctx());
  assert.equal(below.ok, false);
});

test('fails closed without history, on an inactive market, above the market leverage and over the platform cap', async () => {
  const noHist = await validateFuturesDca(draft(), ctx({ simulateDca: () => undefined }));
  assert.equal(!noHist.ok && noHist.errors[0]!.rule, 'distribution_unavailable');
  const { simulateDca: _drop, ...bare } = ctx();
  const absent = await validateFuturesDca(draft(), bare);
  assert.equal(!absent.ok && absent.errors[0]!.rule, 'distribution_unavailable');
  const inactive = await validateFuturesDca(draft(), ctx({}, (m) => snap(m, '67.15', { status: 'paused' })));
  assert.ok(!inactive.ok && inactive.errors.some((e) => e.rule === 'market_inactive'));
  const lev = await validateFuturesDca(draft(), ctx({}, (m) => snap(m, '67.15', { maxLeverage: 1 })));
  assert.ok(!lev.ok && lev.errors.some((e) => e.rule === 'leverage_cap'));
  const full = await validateFuturesDca(draft(), ctx({ dcaPlatformUsedMicro: async () => 19_950_000_000n }));
  assert.ok(!full.ok && full.errors.some((e) => e.rule === 'platform_cap'));
  await assert.rejects(validateFuturesDca(draft(), ctx({}, (m) => ({ ...snap(m), stats: { ...snap(m).stats, oraclePrice: '80' } }))), AppError);
});

test('an aggressive stop at 3x is refused by the admission floor', async () => {
  const r = await validateFuturesDca(draft({ shape: 'custom', params: { leverage: 3, stepBps: 300, stepScalePct: 100, adds: 2, baseWeight: 1, addWeight: 1, takeProfitBps: 100, stopLossBps: 2500 } }), ctx());
  assert.ok(!r.ok && r.errors.some((e) => e.rule === 'loss_too_large'));
});

test('warnings follow the distribution: a negative median, deep tails, stop-outs, native leverage, HYPE', async () => {
  const r = await validateFuturesDca(draft({ market: 'HYPE', params: { leverage: 3 } }), ctx({}, (m) => snap(m, '61.899', { tickSize: 10, maxLeverage: 10, leverageTiers: [{ maxSizeBaseLots: 1e12, maxLeverage: 10 }] })));
  assert.ok(r.ok, r.ok ? '' : JSON.stringify(r.errors));
  if (!r.ok) return;
  assert.ok(r.warnings.some((w) => w.startsWith('The 3% steps / 1.5% TP shape was measured natively at 2x')));
  assert.ok(r.warnings.some((w) => w.startsWith('HYPE has no 2023-24 history')));
  const d = r.estimate.distribution.base;
  assert.equal(r.warnings.some((w) => w.includes('median 30-day result')), d.median <= 0);
  assert.equal(r.warnings.some((w) => w.startsWith('This setting hit its stop loss')), d.stoppedShare >= 0.5);
});

test('the shared entry point gates on the flag; other strategies keep their path', async () => {
  const flags = (on: boolean): FeatureFlags => ({ neutralCarry: false, grid: false, regime: false, killSwitch: false, futuresDca: on });
  const base: Omit<ValidationContext, 'flags'> = { nowMs: NOW, snapshot: async (m) => snap(m), phoenixFunding: async () => [], platformUsedMicro: async () => 0n,
    simulateDca: (m, setup) => simulateDcaHistory(history.get(m), setup) };
  await assert.rejects(validateStrategyDraft(draft(), { ...base, flags: flags(false) }), (e: unknown) => e instanceof AppError && e.code === 'strategy_disabled');
  const r = await validateStrategyDraft(draft(), { ...base, flags: flags(true) });
  assert.equal(r.ok, true);
  await assert.rejects(validateStrategyDraft({ strategyId: 'grid' }, { ...base, flags: flags(true) }), (e: unknown) => e instanceof AppError && e.code === 'strategy_disabled');
  assert.equal(isStrategyEnabled('futures-dca', { ...flags(true), killSwitch: true }), false);
});

test('the catalog lists Futures DCA with its shapes; enabled only with the flag', () => {
  const off = strategyCatalog({ neutralCarry: false, grid: false, regime: false, killSwitch: false });
  const dca = off.find((s) => s.id === 'futures-dca');
  assert.ok(dca);
  assert.equal(dca.enabled, false);
  assert.deepEqual(dca.presets.map((p) => p.id), DCA_SHAPES.map((s) => s.id));
  assert.ok(dca.rules.some((r) => r.includes('A stop loss closes everything and ends the agent')));
  assert.deepEqual(off.slice(0, 3).map((s) => s.id), ['neutral-carry', 'grid', 'regime'], 'existing entries keep their order');
  assert.equal(strategyCatalog({ neutralCarry: false, grid: false, regime: false, killSwitch: false, futuresDca: true }).find((s) => s.id === 'futures-dca')!.enabled, true);
});

test('deploy accepts exactly the normalized draft and stores it without its alias', async () => {
  const r = await validateFuturesDca(draft(), ctx());
  assert.ok(r.ok);
  if (!r.ok) return;
  const parsed = parseDeployDraft(r.normalized);
  assert.equal(parsed.strategyId, 'futures-dca');
  assert.equal(parsed.preset, 'ladder-3-15');
  assert.throws(() => parseDeployDraft({ ...r.normalized, extra: 1 }));
  assert.throws(() => parseDeployDraft({ ...r.normalized, params: { leverage: 2 } }), 'a deploy draft names every field');
  assert.throws(() => parseDeployDraft({ ...r.normalized, params: { ...r.normalized.params, stepScalePct: 101 } }), 'a named shape cannot drift');
});
