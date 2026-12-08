import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DCA_SHAPES, type DcaShape, type DcaSide } from '../src/strategies/futures-dca/config.ts';
import {
  basisOf, bracketFor, notionalMicro, offsetsPpm, planRound, provisionalBracket, shapeIssues, tickMicroOf, worstBaseTicks,
  type DcaMarketFacts,
} from '../src/strategies/futures-dca/plan.ts';

const SOL: DcaMarketFacts = { tickSize: 100n, baseLotsDecimals: 2 };
const shape = (id: string): DcaShape => {
  const s = DCA_SHAPES.find((x) => x.id === id);
  if (!s) throw new Error(id);
  return s;
};

test('a worked SOL round: ladder-3-15 long, 100 USDC, 2x, mark 67.15', () => {
  const p = planRound(SOL, { side: 'long', leverage: 2, shape: shape('ladder-3-15'), capitalMicro: 100_000_000n, anchorTicks: 6715n });
  assert.equal(p.baseMarginMicro, 14_285_714n);
  assert.equal(p.addMarginMicro, 10_714_285n);
  assert.equal(p.worstBaseTicks, 6782n);
  assert.equal(p.baseLots, 42n);
  assert.deepEqual(p.adds.slice(0, 2).map((a) => [a.offsetPpm, a.priceTicks, a.lots]), [[30_000n, 6513n, 32n], [60_000n, 6312n, 33n]]);
  assert.equal(p.adds.length, 8);
  assert.equal(p.maxRoundLots, p.adds.reduce((s, a) => s + a.lots, 42n));
  const b = provisionalBracket('long', shape('ladder-3-15'), 6715n);
  assert.deepEqual([b.takeProfit.triggerTicks, b.takeProfit.executionTicks, b.stopLoss.triggerTicks, b.stopLoss.executionTicks], [6884n, 6867n, 5969n, 5671n]);
  assert.equal(b.takeProfit.tradeSide, 'sell');
  // One tick on one lot is tickSize micro-USDC: 42 lots at 67.82 = 0.42 SOL = 28.4844 USDC.
  assert.equal(notionalMicro(SOL, 42n, 6782n), 28_484_400n);
  assert.equal(tickMicroOf(SOL), 10_000n);
});

test('shape fields must be integers inside their bounds, and the deepest add within 50 %', () => {
  const base = shape('balanced');
  assert.deepEqual(shapeIssues(base), []);
  assert.deepEqual(shapeIssues({ ...base, stepScalePct: 110.5 }), [{ field: 'stepScalePct', rule: 'integer' }]);
  assert.deepEqual(shapeIssues({ ...base, adds: 11 }), [{ field: 'adds', rule: 'range' }]);
  assert.deepEqual(shapeIssues({ ...base, stepBps: 500, stepScalePct: 150, adds: 10 }), [{ field: 'shape', rule: 'deepest_add_too_far' }]);
  assert.throws(() => planRound(SOL, { side: 'long', leverage: 2, shape: { ...base, takeProfitBps: 49 }, capitalMicro: 1n, anchorTicks: 1n }), RangeError);
  assert.throws(() => planRound(SOL, { side: 'long', leverage: 5, shape: base, capitalMicro: 100_000_000n, anchorTicks: 6715n }), RangeError);
});

test('add prices that collide at a tiny anchor are refused', () => {
  assert.throws(() => planRound(SOL, { side: 'long', leverage: 1, shape: shape('active'), capitalMicro: 100_000_000n, anchorTicks: 20n }), RangeError);
});

// ---------------------------------------------------------------- properties against exact inequalities

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T,>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const int = (r: () => number, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));

test('every number of a random round satisfies its defining inequality (2,000 cases)', () => {
  const r = rng(20261206);
  const markets: DcaMarketFacts[] = [SOL, { tickSize: 1n, baseLotsDecimals: 4 }, { tickSize: 10n, baseLotsDecimals: 3 }, { tickSize: 1000n, baseLotsDecimals: 1 }];
  let checked = 0;
  for (let i = 0; i < 2000; i++) {
    const f = pick(r, markets);
    const side: DcaSide = r() < 0.5 ? 'long' : 'short';
    const s: DcaShape = r() < 0.3 ? pick(r, DCA_SHAPES) : {
      stepBps: int(r, 50, 500), stepScalePct: int(r, 100, 150), adds: int(r, 1, 10), baseWeight: int(r, 1, 100),
      addWeight: int(r, 1, 100), takeProfitBps: int(r, 50, 500), stopLossBps: int(r, 300, 2500),
    };
    if (shapeIssues(s).length) continue;
    const leverage = int(r, 1, 3);
    const C = BigInt(int(r, 10, 2000)) * 1_000_000n + BigInt(int(r, 0, 999_999));
    const A0 = BigInt(int(r, 1000, 9_000_000));
    let p;
    try {
      p = planRound(f, { side, leverage, shape: s, capitalMicro: C, anchorTicks: A0 });
    } catch {
      continue;
    }
    checked++;
    const W = BigInt(s.baseWeight + s.adds * s.addWeight);
    const L = BigInt(leverage);
    const lotScale = 10n ** BigInt(f.baseLotsDecimals);
    const tm = tickMicroOf(f);
    // margins: floor(C x weight / W)
    assert.ok(p.baseMarginMicro * W <= C * BigInt(s.baseWeight) && C * BigInt(s.baseWeight) < (p.baseMarginMicro + 1n) * W);
    assert.ok(p.addMarginMicro * W <= C * BigInt(s.addWeight) && C * BigInt(s.addWeight) < (p.addMarginMicro + 1n) * W);
    // worst base price inside the 100 bps bound, as close to it as a tick allows
    if (side === 'long') assert.ok(p.worstBaseTicks * 10_000n <= A0 * 10_100n && (p.worstBaseTicks + 1n) * 10_000n > A0 * 10_100n);
    else assert.ok(p.worstBaseTicks * 10_000n >= A0 * 9_900n && (p.worstBaseTicks - 1n) * 10_000n < A0 * 9_900n);
    assert.equal(p.worstBaseTicks, worstBaseTicks(side, A0));
    // base lots: the largest whose notional at the sizing price fits margin x leverage (long at the worst price)
    const sizing = side === 'long' ? p.worstBaseTicks : A0;
    assert.ok(p.baseLots * sizing * tm <= p.baseMarginMicro * L * lotScale);
    assert.ok((p.baseLots + 1n) * sizing * tm > p.baseMarginMicro * L * lotScale);
    if (side === 'long') assert.ok(notionalMicro(f, p.baseLots, p.worstBaseTicks) <= p.baseMarginMicro * L);
    // offsets and add prices
    const o = offsetsPpm(s);
    let prev = A0;
    for (const a of p.adds) {
      const e = BigInt(a.k - 1);
      const d = o[a.k]! - o[a.k - 1]!;
      const exact = BigInt(s.stepBps) * 100n * BigInt(s.stepScalePct) ** e;
      assert.ok(d * 100n ** e <= exact && exact < (d + 1n) * 100n ** e, 'offset gap is a floor');
      if (side === 'long') {
        assert.ok(a.priceTicks * 1_000_000n <= A0 * (1_000_000n - a.offsetPpm) && A0 * (1_000_000n - a.offsetPpm) < (a.priceTicks + 1n) * 1_000_000n);
        assert.ok(a.priceTicks < prev);
      } else {
        assert.ok(a.priceTicks * 1_000_000n >= A0 * (1_000_000n + a.offsetPpm) && A0 * (1_000_000n + a.offsetPpm) > (a.priceTicks - 1n) * 1_000_000n);
        assert.ok(a.priceTicks > prev);
      }
      prev = a.priceTicks;
      assert.ok(a.lots * a.priceTicks * tm <= p.addMarginMicro * L * lotScale && (a.lots + 1n) * a.priceTicks * tm > p.addMarginMicro * L * lotScale);
    }
    // the bracket at a random fill basis
    const fills = [{ priceTicks: A0 + BigInt(int(r, -50, 50)), lots: BigInt(int(r, 1, 500)) }, ...p.adds.slice(0, int(r, 0, p.adds.length)).map((a) => ({ priceTicks: a.priceTicks, lots: BigInt(int(r, 1, 500)) }))];
    const B = basisOf(fills);
    const b = bracketFor(side, s, B);
    const d = B.den * 10_000n;
    const tp = BigInt(s.takeProfitBps);
    const sl = BigInt(s.stopLossBps);
    if (side === 'long') {
      // take profit at or beyond the target by less than a tick; stop at or toward the entry by less than a tick
      assert.ok(b.takeProfit.triggerTicks * d >= B.num * (10_000n + tp) && (b.takeProfit.triggerTicks - 1n) * d < B.num * (10_000n + tp));
      assert.ok(b.stopLoss.triggerTicks * d >= B.num * (10_000n - sl) && (b.stopLoss.triggerTicks - 1n) * d < B.num * (10_000n - sl));
      assert.ok(b.takeProfit.executionTicks * 10_000n >= b.takeProfit.triggerTicks * 9_975n && (b.takeProfit.executionTicks - 1n) * 10_000n < b.takeProfit.triggerTicks * 9_975n);
      assert.ok(b.stopLoss.executionTicks * 10_000n >= b.stopLoss.triggerTicks * 9_500n && (b.stopLoss.executionTicks - 1n) * 10_000n < b.stopLoss.triggerTicks * 9_500n);
      assert.ok(b.takeProfit.triggerTicks > b.stopLoss.triggerTicks);
      // the take-profit leg's worst execution stays above the entry for every allowed tp (>= 50 bps)
      assert.ok(b.takeProfit.executionTicks * B.den > B.num);
    } else {
      assert.ok(b.takeProfit.triggerTicks * d <= B.num * (10_000n - tp) && (b.takeProfit.triggerTicks + 1n) * d > B.num * (10_000n - tp));
      assert.ok(b.stopLoss.triggerTicks * d <= B.num * (10_000n + sl) && (b.stopLoss.triggerTicks + 1n) * d > B.num * (10_000n + sl));
      assert.ok(b.takeProfit.executionTicks * 10_000n <= b.takeProfit.triggerTicks * 10_025n && (b.takeProfit.executionTicks + 1n) * 10_000n > b.takeProfit.triggerTicks * 10_025n);
      assert.ok(b.stopLoss.executionTicks * 10_000n <= b.stopLoss.triggerTicks * 10_500n && (b.stopLoss.executionTicks + 1n) * 10_000n > b.stopLoss.triggerTicks * 10_500n);
      assert.ok(b.takeProfit.triggerTicks < b.stopLoss.triggerTicks);
      assert.ok(b.takeProfit.executionTicks * B.den < B.num);
    }
  }
  assert.ok(checked > 1500, `only ${checked} cases checked`);
});

test('the provisional bracket is conservative for any fill inside the band', () => {
  for (const side of ['long', 'short'] as const) {
    const s = shape('balanced');
    const A0 = 6715n;
    const prov = provisionalBracket(side, s, A0);
    for (let fill = (A0 * 9_900n) / 10_000n; fill <= (A0 * 10_100n) / 10_000n; fill++) {
      const exact = bracketFor(side, s, { num: fill, den: 1n });
      if (side === 'long') {
        if (fill <= worstBaseTicks('long', A0)) {
          assert.ok(prov.takeProfit.triggerTicks >= exact.takeProfit.triggerTicks, 'take profit at or beyond the target');
          assert.ok(prov.stopLoss.triggerTicks >= exact.stopLoss.triggerTicks, 'stop at or before the wanted one');
        }
      } else if (fill >= worstBaseTicks('short', A0)) {
        assert.ok(prov.takeProfit.triggerTicks <= exact.takeProfit.triggerTicks);
        assert.ok(prov.stopLoss.triggerTicks <= exact.stopLoss.triggerTicks);
      }
    }
  }
});

test('basis needs positive fills', () => {
  assert.deepEqual(basisOf([{ priceTicks: 100n, lots: 1n }, { priceTicks: 90n, lots: 3n }]), { num: 370n, den: 4n });
  assert.throws(() => basisOf([]), RangeError);
  assert.throws(() => basisOf([{ priceTicks: 100n, lots: 0n }]), RangeError);
});
