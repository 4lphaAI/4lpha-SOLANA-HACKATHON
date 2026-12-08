import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  afterStop, applySwapIn, applySwapOut, atomsPerLot, clampToSpot, exitAmount, hedgeIncompleteSince, hedgeTargetLots,
  initialSwapState, SWAP_IN_DEADLINE_MS, swapInOpen, SwapPhaseError,
} from '../src/strategies/neutral-carry/swap-phase.ts';
import { swapGuardHolds, type AgentChange } from '../src/store/owner-ops.ts';
import type { CarrySwapPhase } from '../src/store/types.ts';

const T0 = Date.parse('2026-12-06T10:00:00.000Z');
const receipt = (exactAtoms: bigint | null, currentSpotAtoms: bigint) => ({
  exactAtoms, minOutAtoms: 9_800n, upperBoundAtoms: 10_300n, currentSpotAtoms, signature: 'sig-in', slot: 500n, landedAtMs: T0 + 60_000,
});

describe('carry swap phase: swap in', () => {
  it('starts waiting for the swap in, with a 30-minute deadline', () => {
    const s = initialSwapState(3, T0);
    assert.equal(s.phase, 'awaiting_swap_in');
    assert.equal(s.generation, 3);
    assert.ok(swapInOpen(s, T0 + SWAP_IN_DEADLINE_MS - 1));
    assert.ok(!swapInOpen(s, T0 + SWAP_IN_DEADLINE_MS));
  });

  it('credits an exact delta within bounds and moves to hedging', () => {
    const s = applySwapIn(initialSwapState(1, T0), receipt(10_000n, 10_000n), T0 + 61_000);
    assert.equal(s.phase, 'hedging');
    assert.equal(s.ownedSpotAtoms, '10000');
    assert.equal(s.remainingOwnedAtoms, '10000');
    assert.equal(s.unattributedAtoms, '0');
    assert.equal(s.receiptMismatch, false);
    assert.equal(s.landedAt, new Date(T0 + 60_000).toISOString());
  });

  it('credits only min out on ambiguous evidence and shows the rest as unattributed', () => {
    for (const exact of [null, 9_799n, 10_301n]) {
      const s = applySwapIn(initialSwapState(1, T0), receipt(exact, 10_100n), T0);
      assert.equal(s.ownedSpotAtoms, '9800', String(exact));
      assert.equal(s.remainingOwnedAtoms, '9800');
      assert.equal(s.unattributedAtoms, '300');
      assert.equal(s.receiptMismatch, true);
    }
  });

  it('a bound below min out credits min out as mismatched, never throws (Fable audit H2)', () => {
    const s = applySwapIn(initialSwapState(1, T0), { ...receipt(10_000n, 10_000n), upperBoundAtoms: 9_000n }, T0);
    assert.equal(s.phase, 'hedging');
    assert.equal(s.ownedSpotAtoms, '9800');
    assert.equal(s.receiptMismatch, true);
  });

  it('never credits more than the current spot', () => {
    const s = applySwapIn(initialSwapState(1, T0), receipt(10_000n, 9_900n), T0);
    assert.equal(s.remainingOwnedAtoms, '9900');
  });

  it('refuses a swap in outside awaiting_swap_in, and bad bounds', () => {
    const hedging = applySwapIn(initialSwapState(1, T0), receipt(10_000n, 10_000n), T0);
    assert.throws(() => applySwapIn(hedging, receipt(10_000n, 10_000n), T0), SwapPhaseError);
    assert.throws(() => applySwapIn(initialSwapState(1, T0), { ...receipt(1n, 1n), minOutAtoms: 0n }, T0), SwapPhaseError);
  });
});

describe('carry swap phase: owned atoms', () => {
  const hedged = () => ({ ...applySwapIn(initialSwapState(1, T0), receipt(10_000n, 10_000n), T0), phase: 'hedged' as const });

  it('clamps to a lower spot and never rises', () => {
    const s = clampToSpot(hedged(), 7_000n, T0);
    assert.equal(s.remainingOwnedAtoms, '7000');
    assert.equal(clampToSpot(s, 12_000n, T0).remainingOwnedAtoms, '7000');
  });

  it('sizes the hedge from the remaining owned atoms, capped by the spot', () => {
    const per = atomsPerLot(9, 3);
    assert.equal(per, 1_000_000n);
    const s = { ...hedged(), remainingOwnedAtoms: '2500000', ownedSpotAtoms: '2500000' };
    assert.equal(hedgeTargetLots(s, 2_500_000n, per), 2n);
    assert.equal(hedgeTargetLots(s, 1_900_000n, per), 1n);
    // A favorable fill one lot above plan still hedges in full (the receipt, not the plan, sizes it).
    assert.equal(hedgeTargetLots({ ...s, remainingOwnedAtoms: '3000000' }, 3_000_000n, per), 3n);
    assert.throws(() => atomsPerLot(8, 9), SwapPhaseError);
  });

  it('caps the exit at the remaining owned atoms; an ambiguous receipt never enlarges it', () => {
    const ambiguous = applySwapIn(initialSwapState(1, T0), receipt(null, 10_100n), T0);
    assert.deepEqual(exitAmount(ambiguous, 10_100n), { sellAtoms: 9_800n, excessAtoms: 300n });
    assert.deepEqual(exitAmount(hedged(), 10_000n), { sellAtoms: 10_000n, excessAtoms: 0n });
    assert.deepEqual(exitAmount(hedged(), 12_000n), { sellAtoms: 10_000n, excessAtoms: 2_000n });
    assert.deepEqual(exitAmount(hedged(), 0n), { sellAtoms: 0n, excessAtoms: 0n });
  });
});

describe('carry swap phase: stop and swap out', () => {
  const hedged = () => ({ ...applySwapIn(initialSwapState(1, T0), receipt(10_000n, 10_000n), T0), phase: 'hedged' as const });

  it('Stop waits for the sale when spot is held, closes at once without spot', () => {
    assert.equal(afterStop(hedged(), 10_000n, T0).phase, 'awaiting_swap_out');
    assert.equal(afterStop(hedged(), 0n, T0).phase, 'closing');
    assert.throws(() => afterStop(initialSwapState(1, T0), 0n, T0), SwapPhaseError);
  });

  it('debits the exact sale once, closes only at exactly zero spot', () => {
    const waiting = afterStop(hedged(), 10_000n, T0);
    const done = applySwapOut(waiting, { operationId: 'op1', soldAtoms: 10_000n, currentSpotAtoms: 0n }, T0);
    assert.equal(done.phase, 'closing');
    assert.equal(done.remainingOwnedAtoms, '0');
    const residual = applySwapOut(waiting, { operationId: 'op1', soldAtoms: 9_999n, currentSpotAtoms: 1n }, T0);
    assert.equal(residual.phase, 'awaiting_swap_out');
    assert.equal(residual.remainingOwnedAtoms, '1');
    // A replay of the same operation debits nothing more.
    const replay = applySwapOut(residual, { operationId: 'op1', soldAtoms: 9_999n, currentSpotAtoms: 1n }, T0);
    assert.equal(replay.remainingOwnedAtoms, '1');
    assert.deepEqual(replay.debitedOperations, ['op1']);
  });

  it('a foreign deposit after the sale does not restore sold credit', () => {
    const waiting = afterStop(hedged(), 10_000n, T0);
    const s = applySwapOut(waiting, { operationId: 'op1', soldAtoms: 10_000n, currentSpotAtoms: 5_000n }, T0);
    assert.equal(s.remainingOwnedAtoms, '0');
    assert.deepEqual(exitAmount(s, 5_000n), { sellAtoms: 0n, excessAtoms: 5_000n });
  });

  it('refuses a swap out outside awaiting_swap_out', () => {
    assert.throws(() => applySwapOut(hedged(), { operationId: 'op1', soldAtoms: 1n, currentSpotAtoms: 0n }, T0), SwapPhaseError);
  });
});

describe('carry swap phase: alert and guard', () => {
  it('shows an incomplete hedge after 2 minutes from the landing', () => {
    const s = applySwapIn(initialSwapState(1, T0), receipt(10_000n, 10_000n), T0);
    assert.equal(hedgeIncompleteSince(s, 1n, T0 + 60_000 + 120_000), null);
    assert.equal(hedgeIncompleteSince(s, 1n, T0 + 60_000 + 120_001), s.landedAt);
    assert.equal(hedgeIncompleteSince(s, 0n, T0 + 10 * 60_000), null);
  });

  it('applies a swap-guarded change only on the same generation and an allowed phase', () => {
    const s = initialSwapState(2, T0);
    const change = (generation: number, fromPhases: readonly (CarrySwapPhase | null)[]): AgentChange =>
      ({ agentId: 'a', fromStates: ['held'], patch: {}, swapGuard: { generation, fromPhases } });
    assert.ok(swapGuardHolds(change(2, ['awaiting_swap_in']), s));
    assert.ok(!swapGuardHolds(change(1, ['awaiting_swap_in']), s));
    assert.ok(!swapGuardHolds(change(2, ['hedging']), s));
    assert.ok(swapGuardHolds(change(2, [null]), null));
    assert.ok(!swapGuardHolds(change(2, ['awaiting_swap_in']), null));
    assert.ok(swapGuardHolds({ agentId: 'a', fromStates: ['held'], patch: {} }, s));
  });
});
