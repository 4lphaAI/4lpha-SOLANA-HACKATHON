import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BUFFER_PRESETS, DEFAULT_PRESET_BY_MARKET, presetsForMarket } from '../src/strategies/neutral-carry/config.ts';
import { bufferCoversRise, maxDepositForSpotAtoms, sizeEntry } from '../src/strategies/neutral-carry/sizing.ts';

const SOL = { baseLotsDecimals: 2, collateralDecimals: 9 };

describe('Neutral Carry sizing', () => {
  it('splits 100 USDC at the Standard level and rounds the short down to the lot', () => {
    const r = sizeEntry({ depositMicro: 100_000_000n, bufferBps: 2000, markPrice: '66.41', ...SOL });
    assert.ok(r.ok);
    const p = r.plan;
    assert.equal(p.priceMicro, 66_410_000n);
    assert.equal(p.targetSpotMicro, 80_000_000n);
    assert.equal(p.shortLots, 120n); // floor(80 / 66.41 / 0.01) = 120 lots = 1.20 SOL
    assert.equal(p.baseQty, '1.2');
    assert.equal(p.spotAtoms, 1_200_000_000n);
    assert.equal(p.spotNotionalMicro, 79_692_000n);
    assert.equal(p.bufferMicro, 20_308_000n);
    assert.equal(p.spotNotionalMicro + p.bufferMicro, p.depositMicro);
  });

  it('never sizes the spot leg above the target (rounding only adds to the buffer)', () => {
    for (const price of ['0.37', '66.41', '1523.7', '53042.12']) {
      for (const bps of [1200, 2000, 3000, 3500]) {
        const r = sizeEntry({ depositMicro: 987_654_321n, bufferBps: bps, markPrice: price, baseLotsDecimals: 3, collateralDecimals: 8 });
        assert.ok(r.ok, `${price} ${bps}`);
        assert.ok(r.plan.spotNotionalMicro <= r.plan.targetSpotMicro);
        assert.ok(r.plan.bufferMicro >= (987_654_321n * BigInt(bps)) / 10_000n);
      }
    }
  });

  it('reports zero lots when the deposit is below one lot', () => {
    const r = sizeEntry({ depositMicro: 1_000_000n, bufferBps: 2000, markPrice: '53042', baseLotsDecimals: 4, collateralDecimals: 8 });
    assert.deepEqual(r, { ok: false, reason: 'zero_lots' });
  });

  it('refuses buffers outside the ruled floor (10 %) and cap (40 %)', () => {
    for (const bps of [999, 4001, 0, 1500.5]) {
      assert.deepEqual(sizeEntry({ depositMicro: 100_000_000n, bufferBps: bps, markPrice: '66', ...SOL }), { ok: false, reason: 'buffer_out_of_range' });
    }
    assert.ok(sizeEntry({ depositMicro: 100_000_000n, bufferBps: 1000, markPrice: '66', ...SOL }).ok);
    assert.ok(sizeEntry({ depositMicro: 100_000_000n, bufferBps: 4000, markPrice: '66', ...SOL }).ok);
  });

  it('refuses a bad price or decimals', () => {
    assert.deepEqual(sizeEntry({ depositMicro: 100_000_000n, bufferBps: 2000, markPrice: '0', ...SOL }), { ok: false, reason: 'bad_price' });
    assert.deepEqual(sizeEntry({ depositMicro: 100_000_000n, bufferBps: 2000, markPrice: 'abc', ...SOL }), { ok: false, reason: 'bad_price' });
    assert.deepEqual(sizeEntry({ depositMicro: 100_000_000n, bufferBps: 2000, markPrice: '66', baseLotsDecimals: 9, collateralDecimals: 8 }), { ok: false, reason: 'bad_decimals' });
  });

  it('bufferCoversRise is b / (1 - b) with the ruled values', () => {
    assert.equal(bufferCoversRise(3000), '0.43');
    assert.equal(bufferCoversRise(2000), '0.25');
    assert.equal(bufferCoversRise(1200), '0.14');
    assert.equal(bufferCoversRise(3500), '0.54');
    assert.equal(bufferCoversRise(2500), '0.33');
  });

  it('offers three levels on SOL, BTC and ETH and two on HYPE, each default offered', () => {
    for (const m of ['SOL', 'BTC', 'ETH'] as const) assert.deepEqual(presetsForMarket(m).map((p) => p.bufferBps), [3000, 2000, 1200]);
    assert.deepEqual(presetsForMarket('HYPE').map((p) => p.bufferBps), [3500, 2500]);
    for (const [m, id] of Object.entries(DEFAULT_PRESET_BY_MARKET)) {
      assert.ok(BUFFER_PRESETS.find((p) => p.id === id)?.markets.includes(m as 'SOL'), `${m} default ${id}`);
    }
  });

  it('maxDepositForSpotAtoms inverts the spot leg', () => {
    const d = maxDepositForSpotAtoms(1_000_000_000n, 2000, 66_000_000n, 9); // 1 SOL at 66
    assert.equal(d, 82_500_000n);
    const r = sizeEntry({ depositMicro: d, bufferBps: 2000, markPrice: '66', ...SOL });
    assert.ok(r.ok && r.plan.spotAtoms <= 1_000_000_000n);
  });
});
