import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkCaps, type CapInputs, increaseRoomLots } from '../src/strategies/neutral-carry/caps.ts';
import { PLATFORM_CAP_MICRO } from '../src/strategies/neutral-carry/config.ts';
import { sizeEntry, type SizingPlan } from '../src/strategies/neutral-carry/sizing.ts';
import type { VenueCollateral, VenueMarket } from '../src/venue/phoenix/types.ts';

const market: VenueMarket = {
  symbol: 'SOL',
  status: 'active',
  baseLotsDecimals: 2,
  takerFeeBps: 3.5,
  makerFeeBps: 0.5,
  maxLeverage: 25,
  leverageTiers: [{ maxSizeBaseLots: 32_164_684, maxLeverage: 25 }],
  openInterestCapLots: 32_164_684n,
  openInterestLots: 2_484_546n,
  isolatedOnly: false,
  maintenanceBps: 5000,
};
const collateral: VenueCollateral = {
  symbol: 'SOL',
  decimals: 9,
  perpMarketSymbol: 'SOL',
  mint: null,
  isActive: true,
  marginDiscountBps: 2000,
  maxPerTraderAtoms: 1000n * 10n ** 9n,
  maxGlobalAtoms: 50_000n * 10n ** 9n,
  currGlobalAtoms: 7_723n * 10n ** 9n,
};

function plan(depositMicro: bigint, price = '66'): SizingPlan {
  const r = sizeEntry({ depositMicro, bufferBps: 2000, markPrice: price, baseLotsDecimals: 2, collateralDecimals: 9 });
  if (!r.ok) throw new Error(r.reason);
  return r.plan;
}

const base = (over: Partial<CapInputs> = {}): CapInputs => ({
  market: 'SOL',
  plan: plan(100_000_000n),
  venueMarket: market,
  collateral,
  traderSpotAtoms: 0n,
  platformUsedMicro: 0n,
  ...over,
});

describe('Neutral Carry caps', () => {
  it('passes a normal entry', () => {
    assert.deepEqual(checkCaps(base()), []);
  });

  it('refuses inactive markets and unlisted or inactive collateral', () => {
    assert.ok(checkCaps(base({ venueMarket: { ...market, status: 'suspended' } })).some((i) => i.rule === 'market_inactive'));
    assert.deepEqual(checkCaps(base({ collateral: undefined })).map((i) => i.rule), ['collateral_unavailable']);
    assert.deepEqual(checkCaps(base({ collateral: { ...collateral, isActive: false } })).map((i) => i.rule), ['collateral_unavailable']);
  });

  it("enforces Phoenix's per-trader cap including what the account already holds", () => {
    // 1 SOL of room at 66 USDC with a 20 % buffer: at most 82.50 USDC.
    const i = checkCaps(base({ traderSpotAtoms: 999n * 10n ** 9n, plan: plan(200_000_000n) })).find((x) => x.rule === 'phoenix_trader_cap');
    assert.ok(i);
    assert.equal(i.nearestValid, '82500000');
    // 0.5 SOL of room allows 41.25 USDC, above the 10 USDC minimum: a hint.
    const h = checkCaps(base({ traderSpotAtoms: 999_500_000_000n })).find((x) => x.rule === 'phoenix_trader_cap');
    assert.equal(h?.nearestValid, '41250000');
    // 0.1 SOL of room allows only 8.25 USDC, below the minimum: no hint.
    const j = checkCaps(base({ traderSpotAtoms: 999_900_000_000n })).find((x) => x.rule === 'phoenix_trader_cap');
    assert.ok(j);
    assert.equal(j.nearestValid, undefined);
  });

  it("limits one deploy to a share of Phoenix's remaining global room", () => {
    const tight = { ...collateral, currGlobalAtoms: collateral.maxGlobalAtoms - 10n * 10n ** 9n }; // 10 SOL room, 1 SOL share
    const i = checkCaps(base({ collateral: tight, plan: plan(500_000_000n) })).find((x) => x.rule === 'phoenix_global_room');
    assert.ok(i);
    const full = { ...collateral, currGlobalAtoms: collateral.maxGlobalAtoms + 1n };
    assert.ok(checkCaps(base({ collateral: full })).some((x) => x.rule === 'phoenix_global_room'));
  });

  it("enforces 4lpha's cap per market with a nearest valid amount", () => {
    const used = PLATFORM_CAP_MICRO.SOL - 60_000_000n;
    const i = checkCaps(base({ platformUsedMicro: used })).find((x) => x.rule === 'platform_cap');
    assert.ok(i);
    assert.equal(i.nearestValid, '60000000');
    const full = checkCaps(base({ platformUsedMicro: PLATFORM_CAP_MICRO.SOL })).find((x) => x.rule === 'platform_cap');
    assert.ok(full && full.nearestValid === undefined && /full/.test(full.message));
  });

  it("respects Phoenix's open interest cap, and fails closed when open interest is unknown", () => {
    const nearlyFull = { ...market, openInterestLots: market.openInterestCapLots - 10n };
    assert.ok(checkCaps(base({ venueMarket: nearlyFull })).some((x) => x.rule === 'phoenix_open_interest_cap'));
    assert.ok(checkCaps(base({ venueMarket: { ...market, openInterestLots: null } })).some((x) => x.rule === 'open_interest_unknown'));
  });

  it('derives the post-entry increase room from the same caps, zero when anything is unknown', () => {
    // per-trader: 1000 SOL - 999 SOL held = 1 SOL = 100 lots; global share and OI are far larger.
    assert.equal(increaseRoomLots({ venueMarket: market, collateral, traderSpotAtoms: 999n * 10n ** 9n }), 100n);
    // global room 10 SOL, 10 % share = 1 SOL = 100 lots.
    const tight = { ...collateral, currGlobalAtoms: collateral.maxGlobalAtoms - 10n * 10n ** 9n };
    assert.equal(increaseRoomLots({ venueMarket: market, collateral: tight, traderSpotAtoms: 0n }), 100n);
    // open interest 7 lots from its cap.
    assert.equal(increaseRoomLots({ venueMarket: { ...market, openInterestLots: market.openInterestCapLots - 7n }, collateral, traderSpotAtoms: 0n }), 7n);
    for (const bad of [
      { venueMarket: { ...market, openInterestLots: null }, collateral, traderSpotAtoms: 0n },
      { venueMarket: { ...market, status: 'suspended' }, collateral, traderSpotAtoms: 0n },
      { venueMarket: { ...market, isolatedOnly: true }, collateral, traderSpotAtoms: 0n },
      { venueMarket: market, collateral: undefined, traderSpotAtoms: 0n },
      { venueMarket: market, collateral: { ...collateral, isActive: false }, traderSpotAtoms: 0n },
      { venueMarket: market, collateral, traderSpotAtoms: 2000n * 10n ** 9n },
    ]) {
      assert.equal(increaseRoomLots(bad), 0n);
    }
  });

  it('refuses a market that Phoenix allows only in isolated accounts', () => {
    assert.ok(checkCaps(base({ venueMarket: { ...market, isolatedOnly: true } })).some((x) => x.rule === 'market_isolated_only'));
  });
});
