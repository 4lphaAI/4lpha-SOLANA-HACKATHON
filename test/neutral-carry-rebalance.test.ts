import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BACKTEST_REBALANCE, RESEARCH_REBALANCE } from '../src/strategies/neutral-carry/config.ts';
import { type CarryState, carryMetrics, decideRebalance, marginHealth, type RebalanceHistory } from '../src/strategies/neutral-carry/rebalance.ts';

const NOW = Date.UTC(2026, 11, 5, 0, 0, 0);
const HOUR = 3_600_000;
const FRESH: RebalanceHistory = { lastRebalanceAtMs: null, lastBandCheckAtMs: null, nonUrgentLast24h: 0 };
const ROOM = 1_000_000n;

/**
 * Entry at 66 with a 100 USDC allocation and buffer b: spot and short of floor(0.8 x 100 / 66) SOL in lots.
 * After a move to `price` the short's PnL changes the buffer by -(price - 66) x qty.
 */
function stateAt(price: number, o: Partial<CarryState> & { qtyLots?: bigint; extraUsdc?: number } = {}): CarryState {
  const bufferBps = o.bufferBps ?? 2000;
  const p0 = 66;
  const qtyLots = o.qtyLots ?? BigInt(Math.floor(((100 * (1 - bufferBps / 10_000)) / p0) * 100));
  const entryBuffer = 100 - (Number(qtyLots) / 100) * p0;
  const buffer = entryBuffer - (price - p0) * (Number(qtyLots) / 100) + (o.extraUsdc ?? 0);
  return {
    inTrade: true,
    priceMicro: BigInt(Math.round(price * 1e6)),
    baseLotsDecimals: 2,
    collateralDecimals: 9,
    spotAtoms: qtyLots * 10_000_000n,
    shortLots: qtyLots,
    bufferMicro: BigInt(Math.round(buffer * 1e6)),
    bufferBps,
    allocationMicro: 100_000_000n,
    agentEquityMicro: 100_000_000n,
    increaseRoomLots: ROOM,
    autoSaleDetected: false,
    ...o,
  };
}

describe('carry metrics', () => {
  it('computes equity, the managed size and the target split', () => {
    const m = carryMetrics(stateAt(66));
    assert.ok(m.equityMicro > 99_000_000n && m.equityMicro <= 100_000_000n);
    assert.equal(m.managedMicro, m.equityMicro);
    assert.equal(m.targetBufferMicro, (m.equityMicro * 2000n) / 10_000n);
    assert.equal(m.deltaDriftBps, 0n);
  });

  it('caps the managed size at the allocation when the account holds other USDC', () => {
    const m = carryMetrics(stateAt(66, { extraUsdc: 10_020 }));
    assert.equal(m.managedMicro, 100_000_000n);
    assert.equal(m.targetSpotMicro, 80_000_000n);
  });
});

describe('rebalance guards (audit findings 1, 2, 9)', () => {
  const C = BACKTEST_REBALANCE;

  it('never sizes beyond the allocation, whatever USDC the account holds', () => {
    const e = decideRebalance(stateAt(66, { extraUsdc: 10_020 }), FRESH, NOW, C);
    assert.notEqual(e.decision.action, 'rebalance');
    const fell = decideRebalance(stateAt(55, { extraUsdc: 10_020 }), FRESH, NOW, C);
    if (fell.decision.action === 'rebalance') {
      assert.equal(fell.decision.direction, 'increase');
      assert.ok(fell.decision.spotLots <= 30n, `increase stays within the 100 USDC allocation, got ${fell.decision.spotLots}`);
    }
  });

  it("never spends the owner's other USDC: shrinks with the agent's own equity, exits when it is gone", () => {
    const gone = stateAt(66, { extraUsdc: 10_000, agentEquityMicro: -1n });
    assert.deepEqual(decideRebalance(gone, FRESH, NOW, C).decision, { action: 'exit', urgent: true, reason: 'equity_depleted' });
    const shrunk = stateAt(66, { extraUsdc: 10_000, agentEquityMicro: 40_000_000n });
    assert.equal(carryMetrics(shrunk).managedMicro, 40_000_000n);
    const e = decideRebalance(shrunk, FRESH, NOW, C);
    assert.ok(e.decision.action === 'rebalance' && e.decision.direction === 'reduce');
    assert.equal(e.decision.spotLots, 72n); // 1.21 SOL held, target 32 USDC of SOL at 66: sell 0.72
  });

  it('clamps an increase to the room the caps leave, and says so when there is none', () => {
    const e = decideRebalance(stateAt(55, { increaseRoomLots: 3n }), FRESH, NOW, C);
    assert.ok(e.decision.action === 'rebalance' && e.decision.direction === 'increase' && e.decision.spotLots === 3n && e.decision.shortLots === 3n);
    assert.deepEqual(decideRebalance(stateAt(55, { increaseRoomLots: 0n }), FRESH, NOW, C).decision, { action: 'none', reason: 'no_room' });
  });

  it('closes a naked short at once (spot 0, short open)', () => {
    const s = stateAt(66, { spotAtoms: 0n, shortLots: 121n, bufferMicro: 100_000_000n });
    assert.deepEqual(decideRebalance(s, FRESH, NOW, C).decision, { action: 'realign_short', urgent: true, reason: 'unhedged', targetShortLots: 0n });
    assert.deepEqual(decideRebalance(s, FRESH, NOW, RESEARCH_REBALANCE).decision.action, 'realign_short');
  });

  it('re-hedges unhedged spot first, even with USDC debt', () => {
    const s = stateAt(66, { qtyLots: 121n, shortLots: 0n, bufferMicro: -1_000_000n });
    assert.deepEqual(decideRebalance(s, FRESH, NOW, C).decision, { action: 'realign_short', urgent: true, reason: 'unhedged', targetShortLots: 121n });
  });

  it('refuses signed (negative) lots, bad decimals and a non-positive allocation', () => {
    assert.throws(() => decideRebalance(stateAt(66, { shortLots: -121n }), FRESH, NOW, C), /non-negative/);
    assert.throws(() => decideRebalance(stateAt(66, { collateralDecimals: 1 }), FRESH, NOW, C), /decimals/);
    assert.throws(() => decideRebalance(stateAt(66, { allocationMicro: 0n }), FRESH, NOW, C), /allocation/);
  });

  it('does nothing out of a trade, so it can never enter on its own', () => {
    const flat = stateAt(66, { inTrade: false, qtyLots: 0n, bufferMicro: 100_000_000n });
    assert.deepEqual(decideRebalance(flat, FRESH, NOW, C).decision, { action: 'none', reason: 'out_of_trade' });
  });

  it('a stale auto-sale flag with equal legs is not a perpetual no-op realign', () => {
    assert.notEqual(decideRebalance(stateAt(66, { autoSaleDetected: true }), FRESH, NOW, C).decision.action, 'realign_short');
  });

  it('aligns a one-lot residual before any increase', () => {
    const s = stateAt(55, { shortLots: 122n, qtyLots: 121n });
    assert.deepEqual(decideRebalance(s, FRESH, NOW, C).decision, { action: 'realign_short', urgent: false, reason: 'delta_drift', targetShortLots: 121n });
  });
});

describe('rebalance, default (backtest band, daily)', () => {
  const C = BACKTEST_REBALANCE;

  it('is the default and matches the backtest band', () => {
    assert.equal(C.mode, 'backtest-band');
    assert.equal(C.bandBps, 1000);
    assert.equal(C.bandCheckHours, 24);
  });

  it('does nothing inside the band, and records the check', () => {
    const e = decideRebalance(stateAt(70), FRESH, NOW, C); // +6 %
    assert.deepEqual(e.decision, { action: 'none', reason: 'in_range' });
    assert.equal(e.bandChecked, true);
  });

  it('reduces after a rise beyond the band, by the lots that restore the target', () => {
    const s = stateAt(75); // +13.6 %
    const e = decideRebalance(s, FRESH, NOW, C);
    assert.ok(e.decision.action === 'rebalance');
    assert.equal(e.decision.direction, 'reduce');
    assert.equal(e.decision.urgent, false);
    assert.equal(e.decision.reason, 'band');
    assert.equal(e.decision.spotLots, e.decision.shortLots);
    const m = carryMetrics(s);
    const after = m.spotValueMicro - (e.decision.spotLots * s.priceMicro) / 100n;
    const lot = s.priceMicro / 100n;
    assert.ok(after >= m.targetSpotMicro - lot && after <= m.targetSpotMicro + lot);
  });

  it('increases after a fall beyond the band', () => {
    const e = decideRebalance(stateAt(55), FRESH, NOW, C);
    assert.ok(e.decision.action === 'rebalance' && e.decision.direction === 'increase');
  });

  it('checks the band at most once a day', () => {
    const recent: RebalanceHistory = { ...FRESH, lastBandCheckAtMs: NOW - 5 * HOUR };
    assert.deepEqual(decideRebalance(stateAt(75), recent, NOW, C).decision, { action: 'none', reason: 'not_due' });
  });

  it('acts at once, ignoring the schedule, when the buffer runs out (proposed safety trigger)', () => {
    const recent: RebalanceHistory = { ...FRESH, lastBandCheckAtMs: NOW - HOUR, lastRebalanceAtMs: NOW - HOUR };
    const e = decideRebalance(stateAt(84), recent, NOW, C); // +27 % uses all of a 20 % buffer
    assert.ok(e.decision.action === 'rebalance' && e.decision.urgent && e.decision.reason === 'buffer_exhausted' && e.decision.direction === 'reduce');
    assert.equal(marginHealth(e, C), 'act');
  });

  it('realigns the short at once after a Phoenix auto-sale', () => {
    const e = decideRebalance(stateAt(66, { qtyLots: 100n, shortLots: 121n, autoSaleDetected: true }), FRESH, NOW, C);
    assert.deepEqual(e.decision, { action: 'realign_short', urgent: true, reason: 'auto_sale', targetShortLots: 100n });
  });

  it('realigns a short that drifted more than 3 % from the spot, not a small drift', () => {
    const e = decideRebalance(stateAt(66, { qtyLots: 121n, shortLots: 116n }), FRESH, NOW, C);
    assert.deepEqual(e.decision, { action: 'realign_short', urgent: false, reason: 'delta_drift', targetShortLots: 121n });
    assert.equal(decideRebalance(stateAt(66, { qtyLots: 121n, shortLots: 120n }), FRESH, NOW, C).decision.action, 'none');
  });

  it('exits when equity is gone', () => {
    const s = { ...stateAt(66), bufferMicro: -1_000_000_000n };
    assert.deepEqual(decideRebalance(s, FRESH, NOW, C).decision, { action: 'exit', urgent: true, reason: 'equity_depleted' });
  });

  it('flags "watch" when the buffer is low but the daily check is not due (the Efficient-level gap)', () => {
    const recent: RebalanceHistory = { ...FRESH, lastBandCheckAtMs: NOW - HOUR };
    const e = decideRebalance(stateAt(72, { bufferBps: 1200 }), recent, NOW, C); // +9 % at a 12 % buffer
    assert.deepEqual(e.decision, { action: 'none', reason: 'not_due' });
    assert.equal(marginHealth(e, C), 'watch');
  });
});

describe('rebalance, research buffer-share rules (alternative)', () => {
  const C = RESEARCH_REBALANCE;

  it('rebalances below 60 % of the target buffer, urgently below 40 %', () => {
    const low = decideRebalance(stateAt(75), FRESH, NOW, C);
    assert.ok(low.decision.action === 'rebalance' && !low.decision.urgent && low.decision.reason === 'buffer_low');
    const urgent = decideRebalance(stateAt(78), { ...FRESH, lastRebalanceAtMs: NOW - HOUR }, NOW, C);
    assert.ok(urgent.decision.action === 'rebalance' && urgent.decision.urgent && urgent.decision.reason === 'buffer_urgent');
  });

  it('respects the 6-hour cooldown and 3-a-day cap for non-urgent rebalances', () => {
    assert.deepEqual(decideRebalance(stateAt(75), { ...FRESH, lastRebalanceAtMs: NOW - 2 * HOUR }, NOW, C).decision, { action: 'none', reason: 'cooldown' });
    assert.deepEqual(decideRebalance(stateAt(75), { ...FRESH, nonUrgentLast24h: 3 }, NOW, C).decision, { action: 'none', reason: 'cooldown' });
  });

  it('adds exposure only when the buffer is well above target and the drift is large', () => {
    const e = decideRebalance(stateAt(50), FRESH, NOW, C);
    assert.ok(e.decision.action === 'rebalance' && e.decision.direction === 'increase' && e.decision.reason === 'buffer_high');
    assert.equal(decideRebalance(stateAt(63), FRESH, NOW, C).decision.action, 'none');
  });
});
