import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { TraderStateSnapshotResponse } from '@ellipsis-labs/rise';
import { mapTraderState, mergeFundingPoints, percentNumberToFraction } from '../src/venue/phoenix/map.ts';
import { createRisePhoenixReader } from '../src/venue/phoenix/reader.ts';
import { VenueError } from '../src/venue/phoenix/types.ts';
import { FIXTURE_API_URL, installReplay, RECORDED_AT_MS, type ReplayHandle } from './helpers/replay.ts';

const EXP = /\d[eE][+-]?\d/;

describe('Phoenix reader over recorded responses', () => {
  let replay: ReplayHandle;
  before(() => {
    replay = installReplay();
  });
  after(() => replay.restore());
  const reader = createRisePhoenixReader({ apiUrl: FIXTURE_API_URL });

  it('maps market configs (lots, leverage, fees, maintenance)', async () => {
    const markets = await reader.markets();
    const sol = markets.find((m) => m.symbol === 'SOL');
    const btc = markets.find((m) => m.symbol === 'BTC');
    assert.ok(sol && btc);
    assert.equal(sol.baseLotsDecimals, 2);
    assert.equal(sol.maxLeverage, 25);
    assert.equal(btc.maxLeverage, 40);
    assert.equal(sol.takerFeeBps, 3.5);
    assert.equal(sol.makerFeeBps, 0.5);
    assert.equal(sol.maintenanceBps, 5000);
    assert.equal(typeof sol.openInterestCapLots, 'bigint');
  });

  it('converts funding from percent to a fraction, consistently with the annualised figure', async () => {
    const stats = await reader.marketStats();
    for (const s of stats) {
      const hourly = Number(s.fundingRate1h);
      const apr = Number(s.fundingApr);
      assert.ok(Math.abs(hourly * 8760 - apr) < 1e-6 + Math.abs(apr) * 1e-3, `${s.symbol}: ${hourly} x 8760 vs ${apr}`);
      assert.ok(Math.abs(apr) < 5, `${s.symbol} apr ${apr} looks like a percent`);
      for (const v of [s.markPrice, s.fundingRate1h, s.fundingApr, s.dayVolumeUsd, s.openInterestBase]) assert.doesNotMatch(v, EXP);
      assert.doesNotMatch(s.asOf, /\.000Z$/);
    }
  });

  it('reads collateral caps in atoms and keys them by perp market', async () => {
    const list = await reader.collateral();
    const sol = list.find((c) => c.perpMarketSymbol === 'SOL');
    const btc = list.find((c) => c.perpMarketSymbol === 'BTC');
    const hype = list.find((c) => c.perpMarketSymbol === 'HYPE');
    assert.ok(sol && btc && hype);
    assert.equal(sol.symbol, 'SOL');
    assert.equal(sol.mint, null); // native SOL has no mint in the registry
    assert.equal(sol.decimals, 9);
    assert.equal(sol.maxPerTraderAtoms, 1000n * 10n ** 9n);
    assert.equal(btc.symbol, 'cbBTC');
    assert.equal(btc.maxPerTraderAtoms, 10n ** 8n);
    assert.equal(hype.symbol, 'wHYPE');
    assert.equal(hype.marginDiscountBps, 3500);
    assert.ok(!list.some((c) => c.symbol === 'USDC'));
  });

  it('returns hourly funding points, floored to the hour and ascending', async () => {
    const pts = await reader.fundingHistory('SOL', RECORDED_AT_MS - 7 * 86_400_000, RECORDED_AT_MS);
    assert.ok(pts.length > 100);
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]!;
      assert.equal(p.t % 3600, 0);
      assert.doesNotMatch(p.rate1h, EXP);
      assert.ok(Math.abs(Number(p.rate1h)) < 0.01, 'rate must be a fraction per hour');
      if (i > 0) assert.ok(p.t > pts[i - 1]!.t);
    }
  });

  it('maps the order book to decimal strings', async () => {
    const ob = await reader.orderbook('SOL');
    assert.ok(ob.bids.length > 0 && ob.asks.length > 0);
    assert.ok(Number(ob.bids[0]!.price) < Number(ob.asks[0]!.price));
  });

  it('reports a wallet without a Phoenix account as not existing', async () => {
    const ts = await reader.traderState('11111111111111111111111111111111');
    assert.equal(ts.exists, false);
    assert.equal(ts.main, null);
  });

  it('wraps upstream failures in VenueError', async () => {
    replay.restore();
    const failing = installReplay(() => new Response('upstream down at https://secret.example/?key=abc', { status: 500 }));
    try {
      await assert.rejects(reader.collateral(), (err: unknown) => err instanceof VenueError && !err.message.includes('secret'));
    } finally {
      failing.restore();
      replay = installReplay();
    }
  });
});

describe('Phoenix mappers', () => {
  it('percentNumberToFraction is exact for SDK numbers', () => {
    assert.equal(percentNumberToFraction(0.00125508175987), '0.0000125508175987');
    assert.equal(percentNumberToFraction(10.9945162165), '0.109945162165');
    assert.equal(percentNumberToFraction(5.6467399488e-5), '0.00000056467399488');
    assert.equal(percentNumberToFraction(-0.000747), '-0.00000747');
  });

  it('mergeFundingPoints de-duplicates by hour', () => {
    const merged = mergeFundingPoints([
      [{ t: 7200, rate1h: '0.1' }, { t: 3600, rate1h: '0.2' }],
      [{ t: 7200, rate1h: '0.3' }],
    ]);
    assert.deepEqual(merged, [{ t: 3600, rate1h: '0.2' }, { t: 7200, rate1h: '0.3' }]);
  });

  it('maps the main sub-account of a trader with positions, orders and triggers', () => {
    const res = {
      authority: 'Owner1111111111111111111111111111111111111',
      traderPdaIndex: 0,
      slot: 1,
      slotIndex: 0,
      snapshot: {
        version: 1,
        capabilities: { flags: 0, state: 'active', capabilities: {} },
        makerFeeOverrideMultiplier: 1,
        takerFeeOverrideMultiplier: 1,
        subaccounts: [
          {
            subaccountIndex: 0,
            sequence: 3,
            collateral: '12.5',
            spotCollaterals: [{ assetIndex: 1, symbol: 'SOL', balance: '1190000000', decimals: 9 }],
            positions: [
              { symbol: 'SOL', positionSequenceNumber: '1', basePositionLots: '-119', entryPriceTicks: '7140', entryPriceUsd: '71.40', virtualQuotePositionLots: '0', unsettledFundingQuoteLots: '0', accumulatedFundingQuoteLots: '0', takeProfitTriggers: [], stopLossTriggers: [], conditionalTakeProfitTriggers: [], conditionalStopLossTriggers: [] },
              { symbol: 'BTC', positionSequenceNumber: '2', basePositionLots: '0', entryPriceTicks: '0', virtualQuotePositionLots: '0', unsettledFundingQuoteLots: '0', accumulatedFundingQuoteLots: '0', takeProfitTriggers: [], stopLossTriggers: [], conditionalTakeProfitTriggers: [], conditionalStopLossTriggers: [] },
            ],
            orders: [{ symbol: 'SOL', orders: [{ orderSequenceNumber: '9', side: 'bid', orderType: 'limit', priceTicks: '7000', priceUsd: '70', sizeRemainingLots: '10', initialSizeLots: '10', reduceOnly: false, status: 'open' }] }],
            splines: [],
            triggers: [{ symbol: 'SOL', takeProfitTriggers: [], stopLossTriggers: [{}], conditionalTakeProfitTriggers: [], conditionalStopLossTriggers: [] }],
          },
          { subaccountIndex: 1, sequence: 1, collateral: '0', positions: [], orders: [], splines: [], triggers: [] },
        ],
      },
    } as unknown as TraderStateSnapshotResponse;
    const ts = mapTraderState(res);
    assert.equal(ts.exists, true);
    assert.ok(ts.main);
    assert.equal(ts.main.quoteCollateralRaw, '12.5');
    assert.deepEqual(ts.main.spot, [{ symbol: 'SOL', atoms: 1_190_000_000n, decimals: 9 }]);
    assert.deepEqual(ts.main.positions, [{ symbol: 'SOL', baseLots: '-119', entryPriceUsd: '71.40' }]);
    assert.equal(ts.main.openOrders, 1);
    assert.equal(ts.main.triggers, 1);
  });
});
