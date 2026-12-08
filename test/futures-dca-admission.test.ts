import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DcaShape } from '../src/strategies/futures-dca/config.ts';
import { admission, candidateBaseCosts, entryBand, stopAndLimit, walkFrom, walkFromCost } from '../src/strategies/futures-dca/admission.ts';
import { planRound, type DcaMarketFacts, type DcaRoundPlan } from '../src/strategies/futures-dca/plan.ts';

const SOL: DcaMarketFacts = { tickSize: 100n, baseLotsDecimals: 2 };
const noMaintenance = () => 0n;

// Astra's R60 vector (round 3 re-check): SOL, long, 1x, 1,000 USDC, anchor 10,000 ticks, two equal-weight adds,
// 500 bps steps, 100 % scale, 300 bps stop.
const r60Shape: DcaShape = { stepBps: 500, stepScalePct: 100, adds: 2, baseWeight: 1, addWeight: 1, takeProfitBps: 100, stopLossBps: 300 };
const r60 = planRound(SOL, { side: 'long', leverage: 1, shape: r60Shape, capitalMicro: 1_000_000_000n, anchorTicks: 10_000n });
const admit = (plan: DcaRoundPlan, shape: Pick<DcaShape, 'stopLossBps'>, equity = plan.capitalMicro) =>
  admission({ facts: SOL, plan, shape, roundStartEquityMicro: equity, maintenanceMicro: noMaintenance, liqSafety: 3n });

/** An independent brute force: every integer base cost in the band, plain rational comparisons, no shared helper. */
function bruteWorst(plan: DcaRoundPlan, sl: bigint, tickSize = 100n): bigint {
  const s = plan.side === 'long' ? 1n : -1n;
  const lo = (plan.anchorTicks * 9900n + 9999n) / 10000n;
  const hi = (plan.anchorTicks * 10100n) / 10000n;
  let worst = 0n;
  for (let c0 = lo * plan.baseLots; c0 <= hi * plan.baseLots; c0++) {
    let q = plan.baseLots;
    let c = c0;
    let fees = (c * tickSize * 35n + 99_999n) / 100_000n;
    for (let j = 0; ; j++) {
      let x: bigint;
      if (s === 1n) {
        const t = (c * (10000n - sl) + q * 10000n - 1n) / (q * 10000n);
        x = (t * 9500n + 9999n) / 10000n;
      } else {
        const t = (c * (10000n + sl)) / (q * 10000n);
        x = (t * 10500n) / 10000n;
      }
      const loss = s * (c - q * x) * tickSize + fees + (q * x * tickSize * 35n + 99_999n) / 100_000n;
      if (loss > worst) worst = loss;
      const a = plan.adds[j];
      if (!a || (s === 1n ? a.priceTicks < x : a.priceTicks > x)) break;
      q += a.lots;
      c += a.priceTicks * a.lots;
      fees += (a.priceTicks * a.lots * tickSize * 5n + 99_999n) / 100_000n;
    }
  }
  return worst;
}

test('R60 vector: the lots, and the loss at the two single-price base fills Astra named', () => {
  assert.equal(r60.baseLots, 330n);
  assert.deepEqual(r60.adds.map((a) => [a.priceTicks, a.lots]), [[9500n, 350n], [9000n, 370n]]);
  const high = walkFrom(SOL, r60, r60Shape, 10_100n);
  assert.equal(high.at(-1)!.addsFilled, 1, 'at 10,100 the second add is unreachable');
  assert.equal(high.at(-1)!.stopLimitTicks, 9024n);
  assert.equal(high.at(-1)!.lossMicro, 52_516_052n);
  const mid = walkFrom(SOL, r60, r60Shape, 10_000n);
  assert.equal(mid.at(-1)!.addsFilled, 2, 'at 10,000 the second add is reachable');
  assert.equal(mid.at(-1)!.lossMicro, 78_479_897n);
});

test('admission_bounds_mixed_price_base_fill_170_160 (R71, B7)', () => {
  const mixedCost = 170n * 10_047n + 160n * 10_048n;
  assert.equal(walkFromCost(SOL, r60, r60Shape, mixedCost).at(-1)!.lossMicro, 78_682_924n);
  const res = admit(r60, r60Shape);
  assert.ok(res.worstLossMicro >= 78_682_924n, `bound ${res.worstLossMicro} below the mixed fill's loss`);
  assert.equal(res.worstLossMicro, bruteWorst(r60, 300n), 'exactly the maximum over every integer base cost');
});

test('admission over breakpoints equals the brute force over every integer base cost (both sides, random shapes)', () => {
  let seed = 11;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  let checked = 0;
  for (let i = 0; i < 400 && checked < 120; i++) {
    const side = rnd() < 0.5 ? 'long' : 'short';
    const shape: DcaShape = { stepBps: 50 + Math.floor(rnd() * 450), stepScalePct: 100 + Math.floor(rnd() * 50), adds: 1 + Math.floor(rnd() * 5),
      baseWeight: 1 + Math.floor(rnd() * 50), addWeight: 1 + Math.floor(rnd() * 50), takeProfitBps: 100, stopLossBps: 300 + Math.floor(rnd() * 2200) };
    let plan;
    try {
      // small sizes so the brute force over every base cost stays quick
      plan = planRound(SOL, { side, leverage: 1 + Math.floor(rnd() * 3), shape, capitalMicro: BigInt(20 + Math.floor(rnd() * 200)) * 1_000_000n, anchorTicks: BigInt(1_000 + Math.floor(rnd() * 4_000)) });
    } catch {
      continue;
    }
    if (plan.baseLots === 0n || plan.adds.some((a) => a.lots === 0n) || plan.baseLots > 80n) continue;
    checked++;
    assert.equal(admit(plan, shape).worstLossMicro, bruteWorst(plan, BigInt(shape.stopLossBps)), `case ${i} (${side})`);
  }
  assert.ok(checked >= 60, `only ${checked} cases checked`);
});

test('the candidate set is small: breakpoints, not every base cost', () => {
  const c = candidateBaseCosts(r60, 300);
  const { lo, hi } = entryBand(10_000n);
  assert.ok(c.length < 2_000, `${c.length} candidates`);
  assert.equal(c[0], lo * 330n);
  assert.equal(c.at(-1), hi * 330n);
});

test('an add exactly at the stop executable limit is reachable (R44)', () => {
  // Basis 10,000, stop 325 bps: trigger 9,675, limit ceil(9,675 x 0.95) = 9,192 (rounded up from 9,191.25).
  const { trigger, limit } = stopAndLimit('long', 325, 10_000n * 10n, 10n);
  assert.equal(trigger, 9675n);
  assert.equal(limit, 9192n);
  const plan = { ...r60, baseLots: 10n, adds: [{ k: 1, offsetPpm: 0n, priceTicks: 9192n, lots: 10n }] };
  assert.equal(walkFrom(SOL, plan, { stopLossBps: 325 }, 10_000n).at(-1)!.addsFilled, 1);
  const below = { ...plan, adds: [{ k: 1, offsetPpm: 0n, priceTicks: 9191n, lots: 10n }] };
  assert.equal(walkFrom(SOL, below, { stopLossBps: 325 }, 10_000n).at(-1)!.addsFilled, 0);
});

test('equity_stop_uses_uncapped_round_start_equity (R72, B4)', () => {
  const capped = { ...r60, capitalMicro: 2_000_000_000n };
  const res = admit(capped, r60Shape, 2_500_000_000n);
  assert.equal(res.equityFloorMicro, 2_500_000_000n - (res.worstLossMicro * 3n) / 2n);
});

test('liquidation margin and floor are checked at every prefix', () => {
  const tooTight = admission({ facts: SOL, plan: r60, shape: r60Shape, roundStartEquityMicro: r60.capitalMicro, maintenanceMicro: () => 400_000_000n, liqSafety: 3n });
  assert.ok(tooTight.issues.includes('liquidation_too_close'));
  const unknown = admission({ facts: SOL, plan: r60, shape: r60Shape, roundStartEquityMicro: r60.capitalMicro, maintenanceMicro: () => null, liqSafety: 3n });
  assert.ok(unknown.issues.includes('tier_unknown'));
  const wide: DcaShape = { ...r60Shape, stopLossBps: 2500, adds: 2, stepBps: 300 };
  const p = planRound(SOL, { side: 'long', leverage: 3, shape: wide, capitalMicro: 1_000_000_000n, anchorTicks: 10_000n });
  assert.ok(admit(p, wide).issues.includes('floor_not_positive'));
  assert.deepEqual(admit({ ...r60, baseLots: 0n }, r60Shape).issues, ['no_base']);
});
