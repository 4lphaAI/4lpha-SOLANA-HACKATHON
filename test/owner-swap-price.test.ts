import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkMarkAgreement, checkMinOut, checkSwapBudget, fairOut, microUsdPerUnit, minOutFloor, OWNER_SWAP_MAX_UNIT_LIMIT,
  receiptWithinBounds, registryAgrees, SWAP_ASSETS, SwapPriceError, type ChainMark,
} from '../src/venue/phoenix/owner-ops/swap-price.ts';

const reason = (r: SwapPriceError['reason']) => (e: unknown) => e instanceof SwapPriceError && e.reason === r;

// SOL at 150.00 USD: tick size 1 quote lot per base lot, base lot 0.001 SOL (3 decimals): 150_000 ticks per lot... chosen
// so that ticks x tickSize x 10^3 = 150_000_000 micro-USD.
const SOL_MARK: ChainMark = { ticks: 150_000n, markSlot: 1_000n, readSlot: 1_100n, tickSize: 1n, baseLotDecimals: 3 };

describe('owner swap price: chain mark', () => {
  it('converts ticks to micro-USD per unit in integers', () => {
    assert.equal(microUsdPerUnit(SOL_MARK), 150_000_000n);
    assert.equal(microUsdPerUnit({ ...SOL_MARK, ticks: 15n, tickSize: 100n, baseLotDecimals: 5 }), 150_000_000n);
    assert.equal(microUsdPerUnit({ ...SOL_MARK, ticks: 1_500_000n, tickSize: 1_000n, baseLotDecimals: -1 }), 150_000_000n);
  });

  it('refuses a stale, future or malformed mark', () => {
    assert.throws(() => microUsdPerUnit({ ...SOL_MARK, readSlot: 1_151n }), reason('mark_stale'));
    assert.equal(microUsdPerUnit({ ...SOL_MARK, readSlot: 1_150n }), 150_000_000n);
    assert.throws(() => microUsdPerUnit({ ...SOL_MARK, markSlot: 1_101n }), reason('mark_stale'));
    assert.throws(() => microUsdPerUnit({ ...SOL_MARK, ticks: 0n }), reason('mark_invalid'));
    assert.throws(() => microUsdPerUnit({ ...SOL_MARK, tickSize: -1n }), reason('mark_invalid'));
    assert.throws(() => microUsdPerUnit({ ...SOL_MARK, baseLotDecimals: 1.5 }), reason('mark_invalid'));
    assert.throws(() => microUsdPerUnit({ ...SOL_MARK, ticks: 1n, tickSize: 1n, baseLotDecimals: -3 }), reason('mark_invalid'));
  });

  it('requires the API mark within 100 bps of the chain', () => {
    checkMarkAgreement(150_000_000n, '150.00');
    checkMarkAgreement(150_000_000n, '151.5');
    checkMarkAgreement(150_000_000n, '148.5');
    assert.throws(() => checkMarkAgreement(150_000_000n, '151.51'), reason('mark_disagrees'));
    assert.throws(() => checkMarkAgreement(150_000_000n, '148.49'), reason('mark_disagrees'));
    for (const bad of ['', '0', '-150', '1e2', 'abc']) assert.throws(() => checkMarkAgreement(150_000_000n, bad), reason('mark_invalid'), bad);
  });
});

describe('owner swap price: fair out and floor', () => {
  it('computes fair out per direction, rounded down', () => {
    // 100 USDC buys 0.666666666 SOL at 150 (9 decimals).
    assert.equal(fairOut('buy', 100_000_000n, 150_000_000n, 9), 666_666_666n);
    // 0.5 SOL sells for 75 USDC.
    assert.equal(fairOut('sell', 500_000_000n, 150_000_000n, 9), 75_000_000n);
    // cbBTC at 100,000 USD, 8 decimals: 10 USDC buys 10_000 atoms.
    assert.equal(fairOut('buy', 10_000_000n, 100_000_000_000n, 8), 10_000n);
    assert.throws(() => fairOut('buy', 0n, 150_000_000n, 9), reason('amount'));
  });

  it('floors min out 200 bps below fair, rounded up', () => {
    assert.equal(minOutFloor(10_000n), 9_800n);
    assert.equal(minOutFloor(666_666_666n), 653_333_333n); // 653_333_332.68 rounded up
    assert.equal(minOutFloor(1n), 1n);
  });

  it('checks min out against the floor and the requested slippage', () => {
    const fair = 666_666_666n;
    assert.equal(checkMinOut(653_333_333n, fair, null), 653_333_333n);
    assert.throws(() => checkMinOut(653_333_332n, fair, null), reason('floor'));
    assert.throws(() => checkMinOut(0n, fair, null), reason('floor'));
    // expected 670_000_000: slippage bound floor(670_000_000 x 0.995) - 1 = 666_649_999
    checkMinOut(666_650_000n, fair, 670_000_000n);
    checkMinOut(666_649_999n, fair, 670_000_000n);
    assert.throws(() => checkMinOut(666_649_998n, fair, 670_000_000n), reason('slippage'));
    assert.throws(() => checkMinOut(660_000_000n, fair, 0n), reason('slippage'));
  });

  it('credits a receipt only between min out and fair x 1.03', () => {
    assert.ok(receiptWithinBounds(9_800n, 9_800n, 10_000n));
    assert.ok(receiptWithinBounds(10_300n, 9_800n, 10_000n));
    assert.ok(!receiptWithinBounds(9_799n, 9_800n, 10_000n));
    assert.ok(!receiptWithinBounds(10_301n, 9_800n, 10_000n));
  });
});

describe('owner swap price: compute budget', () => {
  const limit = (n: number) => { const d = new Uint8Array(5); d[0] = 2; new DataView(d.buffer).setUint32(1, n, true); return { data: d }; };
  const price = (p: bigint) => { const d = new Uint8Array(9); d[0] = 3; new DataView(d.buffer).setBigUint64(1, p, true); return { data: d }; };

  it('accepts one limit and at most one price within the caps', () => {
    assert.deepEqual(checkSwapBudget([limit(1_205_000)], 100_000n), { unitLimit: 1_205_000, unitPrice: null });
    assert.deepEqual(checkSwapBudget([limit(1_205_000), price(100_000n)], 100_000n), { unitLimit: 1_205_000, unitPrice: 100_000n });
  });

  it('refuses a missing, duplicate, oversized or unexpected budget instruction', () => {
    assert.throws(() => checkSwapBudget([], 100_000n), reason('budget'));
    assert.throws(() => checkSwapBudget([price(1n)], 100_000n), reason('budget'));
    assert.throws(() => checkSwapBudget([limit(1_000), limit(1_000)], 100_000n), reason('budget'));
    assert.throws(() => checkSwapBudget([limit(1_000), price(1n), price(1n)], 100_000n), reason('budget'));
    assert.throws(() => checkSwapBudget([limit(OWNER_SWAP_MAX_UNIT_LIMIT + 1)], 100_000n), reason('budget'));
    assert.throws(() => checkSwapBudget([limit(0)], 100_000n), reason('budget'));
    assert.throws(() => checkSwapBudget([limit(1_000), price(100_001n)], 100_000n), reason('budget'));
    assert.throws(() => checkSwapBudget([limit(1_000), { data: new Uint8Array([1, 0, 0, 0, 0]) }], 100_000n), reason('budget'));
    // limit x price above 1,000,000 lamports: 1,400,000 x 800,000 micro-lamports = 1,120,000 lamports.
    assert.throws(() => checkSwapBudget([limit(1_400_000), price(800_000n)], 800_000n), reason('budget'));
  });
});

describe('owner swap assets', () => {
  const registry = [
    { symbol: 'USDC', assetIndex: 4294967295, decimals: 6 },
    { symbol: 'SOL', assetIndex: 4294901760, decimals: 9, spot: { perpMarketSymbol: 'SOL', isActive: true } },
    { symbol: 'cbBTC', assetIndex: 4294836323, decimals: 8, spot: { mint: SWAP_ASSETS.BTC.mint, perpMarketSymbol: 'BTC', isActive: true } },
    { symbol: 'wETH', assetIndex: 4294852707, decimals: 8, spot: { mint: SWAP_ASSETS.ETH.mint, perpMarketSymbol: 'ETH', isActive: true } },
    { symbol: 'wHYPE', assetIndex: 4294869091, decimals: 9, spot: { mint: SWAP_ASSETS.HYPE.mint, perpMarketSymbol: 'HYPE', isActive: true } },
    { symbol: 'JitoSOL', assetIndex: 4294885475, decimals: 9, spot: { mint: 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn', isActive: true } },
  ];

  it('agrees with the registry captured on 2026-12-06', () => {
    for (const m of ['SOL', 'BTC', 'ETH', 'HYPE'] as const) assert.ok(registryAgrees(m, registry), m);
  });

  it('refuses a changed, inactive or duplicated registry entry', () => {
    const swap = (i: number, patch: Record<string, unknown>) => registry.map((a, j) => (j === i ? { ...a, ...patch } : a));
    assert.ok(!registryAgrees('ETH', swap(3, { decimals: 18 })));
    assert.ok(!registryAgrees('ETH', swap(3, { spot: { mint: 'x', perpMarketSymbol: 'ETH', isActive: true } })));
    assert.ok(!registryAgrees('ETH', swap(3, { spot: { mint: SWAP_ASSETS.ETH.mint, perpMarketSymbol: 'ETH', isActive: false } })));
    assert.ok(!registryAgrees('SOL', swap(1, { spot: { mint: 'So11111111111111111111111111111111111111112', perpMarketSymbol: 'SOL', isActive: true } })));
    assert.ok(!registryAgrees('BTC', [...registry, { ...registry[2]!, assetIndex: 1 }]));
  });
});
