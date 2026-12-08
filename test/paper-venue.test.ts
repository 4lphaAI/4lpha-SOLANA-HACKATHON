import assert from 'node:assert/strict';
import { it } from 'node:test';
import { PaperVenue } from '../src/venue/paper/venue.ts';
import type { Side } from '../src/venue/execution.ts';
import { frame, HOUR, START, TOKEN, USDC } from './helpers/paper.ts';

const market = 'SOL' as const;
const trade = (side: Side, lots: bigint) => ({ kind: 'market' as const, side, market, lots });

it('walks depth once, accounts for spread, charges taker plus builder and rolls rejected batches back', () => {
  const v = new PaperVenue(1000n * USDC, { now: () => START, builderBps: 1n });
  const f = frame();
  v.advance({ ...f, book: { ...f.book, asks: [{ price: '100', size: '1' }, { price: '102', size: '1' }] } });
  assert.throws(() => v.execute([trade('buy', 100n), trade('buy', 101n)]), /depth/);
  v.execute([trade('buy', 200n)]);
  const a = v.readAccount();
  assert.equal(a.positionLots.get(market), 200n);
  assert.equal(a.feesPaidMicro, 90_900n);
  assert.equal(a.usdcMicro, 998n * USDC - a.feesPaidMicro);
  assert.throws(() => v.execute([trade('buy', 1n)]), /depth/);
  assert.throws(() => v.execute([{ kind: 'close', market, lots: 201n }]), /exceeds/);
  v.execute([{ kind: 'close', market, lots: 200n }]);
  assert.equal(v.readAccount().usdcMicro, 998n * USDC - 180_900n);
});

it('charges fractional observed rates plus builder fees using the market at each fill', () => {
  const v = new PaperVenue(1000n * USDC, { builderBps: 1n });
  const f = frame();
  v.advance({ ...f, venueMarket: { ...f.venueMarket, takerFeeBps: 2.37 } }, START);
  v.execute([trade('buy', 100n), { kind: 'limit', market, side: 'sell', lots: 100n, priceMicro: 101n * USDC, id: 'one' }]);
  assert.equal(v.readAccount().feesPaidMicro, 33_700n);
  const next = frame(START + 1);
  v.advance({ ...next, venueMarket: { ...next.venueMarket, makerFeeBps: 0.76 },
    trades: [{ t: next.stats.asOf, price: '102', size: '1', side: null }] }, START + 1);
  assert.equal(v.readAccount().feesPaidMicro, 33_700n + 17_776n);
  assert.equal(v.readAccount().positionLots.get(market), 0n);
});

it('requires a subsequent trade strictly through a limit and shares volume across orders once', () => {
  const v = new PaperVenue(1000n * USDC);
  v.advance(frame(), START);
  const order = { kind: 'limit', market, side: 'buy', lots: 100n, priceMicro: 99n * USDC } as const;
  v.execute([{ ...order, id: 'one' }, { ...order, id: 'two' }, { ...order, id: 'cancel-me' }]);
  v.execute([{ kind: 'cancel', id: 'cancel-me' }]);
  const print = (at: number, price: string, size: string) => ({ t: new Date(at).toISOString(), price, size, side: null });
  const trades = [print(START, '98', '8'), print(START + 1, '99', '10'), print(START + 2, '98', '1.2')];
  v.advance({ ...frame(START + 3), trades }, START + 3);
  v.advance({ ...frame(START + 4), trades }, START + 4);
  const a = v.readAccount();
  assert.equal(a.positionLots.get(market), 120n);
  assert.equal(a.feesPaidMicro, 5940n);
  assert.deepEqual(a.orders.map(o => [o.id, o.lots]), [['two', 80n]]);
});

for (const side of ['buy', 'sell'] as const) {
  it('settles signed hourly funding once for a ' + side + ', including a late rate after closing', () => {
    const v = new PaperVenue(1000n * USDC);
    v.advance(frame(), START);
    v.execute([trade(side, 100n)]);
    const t = START + 2 * HOUR;
    const rate = { t: t / 1000, rate1h: '0.001' };
    const observation = { ...frame(t, '120'), funding: [rate, rate] };
    const first = v.advance(observation, t);
    const sign = side === 'sell' ? 1n : -1n;
    assert.equal(first.pendingHours, 1);
    assert.deepEqual(first.settlements, [{ hour: rate.t, amountMicro: sign * 120000n }]);
    v.execute([{ kind: 'close', market, lots: 100n }]);
    const later = { ...frame(t + 1, '200'), funding: [{ t: rate.t - 3600, rate1h: '-0.0005' }, rate] };
    assert.equal(v.advance(later, t + 1).pendingHours, 0);
    assert.equal(v.readAccount().fundingEarnedMicro, sign * 60000n);
    v.advance(later, t + 2);
    assert.equal(v.readAccount().fundingEarnedMicro, sign * 60000n);
  });
}

it('prices both swap directions with slippage and enforces each registry cap across repeated buys', () => {
  const v = new PaperVenue(1000n * USDC);
  for (const m of ['SOL', 'BTC', 'ETH', 'HYPE'] as const) {
    const f = frame(START, '100', m);
    v.advance({ ...f, collateral: { ...f.collateral, maxPerTraderAtoms: TOKEN } }, START);
    const buy = { kind: 'swap', market: m, side: 'buy', atoms: TOKEN } as const;
    v.execute([buy]);
    assert.throws(() => v.execute([{ ...buy, atoms: 1n }]), /capacity/);
    assert.equal(v.readAccount().spotAtoms.get(f.collateral.symbol), TOKEN);
    v.execute([{ ...buy, side: 'sell' }]);
  }
  assert.equal(v.readAccount().usdcMicro, 999_200_000n);
});

it('interpolates leverage tiers using position size and latches liquidation on a price shock', () => {
  const v = new PaperVenue(1000n * USDC);
  v.advance(frame(), START);
  v.execute([trade('buy', 1500n)]);
  assert.equal(v.readAccount().initialMarginMicro, 100n * USDC);
  assert.equal(v.readAccount().maintenanceMicro, 50n * USDC);
  v.advance(frame(START + 1, '30'), START + 1);
  assert.equal(v.readAccount().liquidated, true);
  assert.equal(v.readAccount().health, 'act');
  assert.throws(() => v.execute([trade('sell', 2000n)]));
  v.advance(frame(START + 2, '100'), START + 2);
  assert.equal(v.readAccount().liquidated, true);
});

it('converts only above half the discounted spot value and leaves the perp open', () => {
  // At 200, spot is worth 1600, discounted to 1280. The fee-adjusted deposit makes debt exactly 640.
  const v = new PaperVenue(960_280_000n, { slippageBps: 0n });
  v.advance(frame(), START);
  v.execute([{ kind: 'swap', side: 'buy', market, atoms: 8n * TOKEN }, trade('sell', 800n)]);
  assert.equal(v.advance(frame(START + 1, '200'), START + 1).autoSales.size, 0);
  assert.equal(v.readAccount().usdcMicro, -640n * USDC);
  const result = v.advance(frame(START + 2, '201'), START + 2);
  assert.ok(result.autoSales.get('SOL')! > 3n * TOKEN);
  const a = v.readAccount();
  assert.equal(a.usdcMicro, 0n);
  assert.equal(a.positionLots.get('SOL'), -800n);
  assert.equal(a.equityMicro, 959_999_999n);
  assert.equal(a.liquidated, false);
});

it('refuses stale or inconsistent prices before changing any state', () => {
  const v = new PaperVenue(1000n * USDC);
  v.advance(frame(), START);
  v.execute([trade('buy', 100n)]);
  const snapshot = v.readAccount();
  assert.throws(() => v.advance(frame(), START + HOUR));
  const f = frame(START + HOUR, '120');
  assert.throws(() => v.advance({ ...f, stats: { ...f.stats, oraclePrice: '100' } }, START + HOUR));
  assert.deepEqual(v.readAccount(), snapshot);
});
