import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { FeatureFlags } from '../src/config/env.ts';
import type { Market } from '../src/domain/markets.ts';
import { AppError } from '../src/http/envelope.ts';
import type { MarketSnapshot } from '../src/services/market-data.ts';
import { type ValidationContext, validateDraft } from '../src/strategies/validate.ts';
import { strategyCatalog } from '../src/strategies/catalog.ts';
import { type FundingPoint, VenueError } from '../src/venue/phoenix/types.ts';

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const ON: FeatureFlags = { neutralCarry: true, grid: false, regime: false, killSwitch: false };

function snapshot(market: Market): MarketSnapshot {
  const decimals = market === 'BTC' || market === 'ETH' ? 8 : 9;
  const prices: Record<Market, string> = { SOL: '66.41', BTC: '55345', ETH: '1562.7', HYPE: '61.414' };
  const lots: Record<Market, number> = { SOL: 2, BTC: 4, ETH: 3, HYPE: 2 };
  const coll: Record<Market, string> = { SOL: 'SOL', BTC: 'cbBTC', ETH: 'wETH', HYPE: 'wHYPE' };
  return {
    venueMarket: { symbol: market, status: 'active', baseLotsDecimals: lots[market], takerFeeBps: 3.5, makerFeeBps: 0.5, maxLeverage: 25, leverageTiers: [{ maxSizeBaseLots: 1e12, maxLeverage: 25 }], openInterestCapLots: 10n ** 12n, openInterestLots: 0n, isolatedOnly: false, maintenanceBps: 5000 },
    stats: { symbol: market, markPrice: prices[market], oraclePrice: prices[market], fundingRate1h: '0.0000125', fundingApr: '0.1095', dayVolumeUsd: '1000000', openInterestBase: '100', asOf: '2026-12-03T12:00:00Z' },
    collateral: { symbol: coll[market], decimals, perpMarketSymbol: market, mint: null, isActive: true, marginDiscountBps: 2000, maxPerTraderAtoms: 10n ** 15n, maxGlobalAtoms: 10n ** 18n, currGlobalAtoms: 0n },
  };
}

function hourly(aprValue: number, hours = 192): FundingPoint[] {
  return Array.from({ length: hours }, (_, i) => ({ t: Math.floor((NOW - (hours - 1 - i) * 3_600_000) / 1000), rate1h: String(aprValue / 8760) }));
}

function ctx(over: Partial<ValidationContext> = {}): ValidationContext & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    flags: ON,
    nowMs: NOW,
    snapshot: async (m) => {
      calls.push(`snapshot:${m}`);
      return snapshot(m);
    },
    phoenixFunding: async () => hourly(0.1),
    platformUsedMicro: async () => 0n,
    ...over,
  };
}

const draft = (over: Record<string, unknown> = {}) => ({ strategyId: 'neutral-carry', market: 'SOL', preset: 'standard', params: {}, amountMicro: '100000000', ...over });

describe('drafts/validate', () => {
  it('normalizes a valid Neutral Carry draft with code-built summary, permissions and estimate', async () => {
    const r = await validateDraft(draft(), ctx());
    assert.ok(r.ok);
    assert.deepEqual(r.normalized, { strategyId: 'neutral-carry', market: 'SOL', preset: 'standard', params: { bufferBps: 2000 }, amountMicro: '100000000' });
    assert.equal(r.summary[0], 'Swaps about 79.69 USDC into SOL inside your Phoenix account.');
    assert.match(r.summary[1] ?? '', /about 1\.2 SOL/);
    assert.match(r.summary[2] ?? '', /about 20\.31 USDC/);
    assert.deepEqual(r.permissions.map((p) => p.kind), ['allow', 'allow', 'allow', 'deny', 'info', 'info']);
    assert.match(r.permissions[3]?.text ?? '', /Withdraw funds.*Only your wallet can/);
    assert.equal(r.estimate.baseQty, '1.2');
    assert.equal(r.estimate.bufferCoversRise, '0.25');
    assert.equal(r.estimate.fundingRuleNow, 'enter');
    assert.deepEqual(r.warnings, []);
    assert.equal(r.minimums.amountMicro, '10000000');
  });

  it('accepts the 10 USDC minimum on every market (ruled 2026-12-03), even with coarse BTC lots', async () => {
    for (const [market, preset] of [['SOL', 'standard'], ['BTC', 'conservative'], ['ETH', 'efficient'], ['HYPE', 'conservative-hype']] as const) {
      const r = await validateDraft(draft({ market, preset, amountMicro: '10000000' }), ctx());
      assert.ok(r.ok, `${market} ${preset}`);
      assert.ok(BigInt(r.estimate.spotNotionalMicro) > 0n && BigInt(r.estimate.bufferMicro) > 0n);
    }
  });

  it('uses the collateral symbol of the market (cbBTC for BTC)', async () => {
    const r = await validateDraft(draft({ market: 'BTC', amountMicro: '500000000' }), ctx());
    assert.ok(r.ok);
    assert.match(r.summary[0] ?? '', /into cbBTC/);
    assert.match(r.permissions[1]?.text ?? '', /USDC and cbBTC/);
  });

  it('answers strategy_disabled when the flag is off or the kill switch is on', async () => {
    await assert.rejects(validateDraft(draft(), ctx({ flags: { ...ON, neutralCarry: false } })), (e: unknown) => e instanceof AppError && e.code === 'strategy_disabled');
    await assert.rejects(validateDraft(draft(), ctx({ flags: { ...ON, killSwitch: true } })), (e: unknown) => e instanceof AppError && e.code === 'strategy_disabled');
  });

  it('rejects unknown strategies and fields with nearest valid values', async () => {
    const r = await validateDraft(draft({ strategyId: 'martingale' }), ctx());
    assert.deepEqual(r, { ok: false, errors: [{ field: 'strategyId', rule: 'enum', message: 'Pick a strategy.', nearestValid: 'neutral-carry' }] });
    const m = await validateDraft(draft({ market: 'DOGE' }), ctx());
    assert.ok(!m.ok && m.errors.some((e) => e.field === 'market' && e.nearestValid === 'SOL'));
  });

  it('only offers the HYPE levels on HYPE', async () => {
    const r = await validateDraft(draft({ market: 'HYPE', preset: 'efficient' }), ctx());
    assert.ok(!r.ok && r.errors.some((e) => e.field === 'preset' && e.nearestValid === 'standard-hype'));
    const ok = await validateDraft(draft({ market: 'HYPE', preset: 'standard-hype' }), ctx());
    assert.ok(ok.ok && ok.normalized.params.bufferBps === 2500);
  });

  it('rejects params that disagree with the preset, and unknown params', async () => {
    const r = await validateDraft(draft({ params: { bufferBps: 1500 } }), ctx());
    assert.ok(!r.ok && r.errors.some((e) => e.field === 'params.bufferBps' && e.rule === 'preset_mismatch' && e.nearestValid === '2000'));
    const u = await validateDraft(draft({ params: { leverage: 5 } }), ctx());
    assert.ok(!u.ok && u.errors.some((e) => e.field === 'params.leverage'));
    assert.ok((await validateDraft(draft({ params: { bufferBps: 2000 } }), ctx())).ok);
  });

  it('parses amounts strictly and enforces min and max', async () => {
    for (const bad of ['1e8', '-5', '100.5', 100000000, '', null]) {
      const r = await validateDraft(draft({ amountMicro: bad }), ctx());
      assert.ok(!r.ok && r.errors.some((e) => e.field === 'amountMicro' && e.rule === 'type'), String(bad));
    }
    const low = await validateDraft(draft({ amountMicro: '9999999' }), ctx());
    assert.ok(!low.ok && low.errors[0]?.rule === 'min' && low.errors[0]?.nearestValid === '10000000');
    const high = await validateDraft(draft({ amountMicro: '2000000001' }), ctx());
    assert.ok(!high.ok && high.errors[0]?.rule === 'max');
  });

  it('the server ceiling (AGENT_MAX_USDC) caps Neutral Carry as it caps Grid, and reaches the catalog', async () => {
    const over = await validateDraft(draft({ amountMicro: '25000000' }), ctx({ agentMaxMicro: 20_000_000n }));
    assert.equal(over.ok, false);
    if (over.ok) throw new Error('expected a refusal');
    const e = over.errors.find((x) => x.field === 'amountMicro')!;
    assert.deepEqual([e.rule, e.nearestValid], ['max', '20000000']);
    assert.match(e.message, /maximum on this server is 20/);
    assert.ok((await validateDraft(draft({ amountMicro: '20000000' }), ctx({ agentMaxMicro: 20_000_000n }))).ok, 'at the ceiling');
    assert.ok((await validateDraft(draft({ amountMicro: '25000000' }), ctx({ agentMaxMicro: null }))).ok, 'no ceiling set');
    const view = (cap: bigint | null) => strategyCatalog(ON, cap).find((x) => x.id === 'neutral-carry')!.maxAmountMicro;
    assert.deepEqual([view(20_000_000n), view(null), view(5_000_000_000n)], ['20000000', '2000000000', '2000000000']);
  });

  it('does not touch the venue when the fields are invalid', async () => {
    const c = ctx();
    await validateDraft(draft({ amountMicro: 'x' }), c);
    assert.deepEqual(c.calls, []);
  });

  it('fails closed when live data is unavailable (never ok without cap checks)', async () => {
    const down = ctx({ snapshot: async () => { throw new VenueError('phoenix', 'markets'); } });
    await assert.rejects(validateDraft(draft(), down), VenueError);
    await assert.rejects(validateDraft(draft(), ctx({ snapshot: async () => undefined })), (e: unknown) => e instanceof AppError && e.code === 'venue_unavailable');
    await assert.rejects(validateDraft(draft(), ctx({ platformUsedMicro: async () => { throw new Error('db down'); } })), /db down/);
  });

  it('refuses stale prices and a mark far from the oracle (fail closed)', async () => {
    const stale = ctx({ snapshot: async (m) => ({ ...snapshot(m), stats: { ...snapshot(m).stats, asOf: '2026-12-03T11:50:00Z' } }) });
    await assert.rejects(validateDraft(draft(), stale), (e: unknown) => e instanceof AppError && e.code === 'venue_unavailable' && /out of date/.test(e.message));
    const skew = ctx({ snapshot: async (m) => ({ ...snapshot(m), stats: { ...snapshot(m).stats, oraclePrice: '60' } }) });
    await assert.rejects(validateDraft(draft(), skew), (e: unknown) => e instanceof AppError && e.code === 'venue_unavailable' && /disagree/.test(e.message));
  });

  it('says "at least" for the buffer permission, consistent with the rounded summary', async () => {
    const r = await validateDraft(draft(), ctx());
    assert.ok(r.ok);
    assert.equal(r.permissions[2]?.text, 'Keep at least 20 USDC of your deposit as a safety buffer.');
  });

  it('turns cap breaches into field errors', async () => {
    const r = await validateDraft(draft(), ctx({ platformUsedMicro: async () => 50_000_000_000n }));
    assert.ok(!r.ok && r.errors.some((e) => e.rule === 'platform_cap'));
  });

  it('warns, without blocking, when funding is below the entry rule now', async () => {
    const r = await validateDraft(draft(), ctx({ phoenixFunding: async () => hourly(0.01) }));
    assert.ok(r.ok);
    assert.equal(r.estimate.fundingRuleNow, 'stay_out');
    assert.match(r.warnings[0] ?? '', /below the entry rule now \(7-day average 1 % a year\)/);
  });

  it('warns that the Efficient level leaves little room before the daily check', async () => {
    const r = await validateDraft(draft({ preset: 'efficient' }), ctx());
    assert.ok(r.ok);
    assert.ok(r.warnings.some((w) => /uses about 73 % of the buffer/.test(w)));
  });
});
