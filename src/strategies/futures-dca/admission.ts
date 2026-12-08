// Futures DCA admission: the conservative worst-loss walk, the liquidation margin and the equity floor
// (docs/specs/futures-dca.md sections 3.5 and 3.6, v0.4.1, build conditions B4 and B7). FULL-CHAIN ITEM (sizing).
// Exact bigint arithmetic.
//
// The base may fill at several prices inside the admitted band, so its cost c is any integer number of tick-lots in
// [lo x baseLots, hi x baseLots]. From a base cost, adds are assumed to fill in order while each is at or better than
// the stop's executable limit X_j computed from the current basis; the walk ends at the first add that is not. Every
// reachable prefix is a candidate state. The admission bound is the largest loss and the smallest liquidation margin
// over every c and every reachable prefix (R44, R60, R71). Funding is excluded.
//
// Exactness without scanning every c: between two breakpoints where some prefix's stop trigger T_j changes, every X_j
// and every reachability decision is constant, and each prefix's loss is monotone in c (rising for a long, falling for
// a short; fees are monotone too). So the maximum over an interval is at its right end for a long and its left end
// for a short. The candidates are the band's two ends plus, for every prefix j and every trigger value it takes in the
// band, the last c (long) or first c (short) giving that value.
import { MAKER_FEE_TENTH_BPS, OPEN_SLIPPAGE_BPS, STOP_SLIPPAGE_BPS, TAKER_FEE_TENTH_BPS } from './config.ts';
import type { DcaShape, DcaSide } from './config.ts';
import type { DcaMarketFacts, DcaRoundPlan } from './plan.ts';

const BPS = 10_000n;
/** Fees are in tenths of a bps: fee = ceil(notional x tenths / 100,000). */
const TENTH_BPS = 100_000n;

const floorDiv = (a: bigint, b: bigint): bigint => (a >= 0n ? a / b : -((-a + b - 1n) / b));
const ceilDiv = (a: bigint, b: bigint): bigint => -floorDiv(-a, b);
const feeMicro = (notionalMicro: bigint, tenths: bigint): bigint => ceilDiv(notionalMicro * tenths, TENTH_BPS);

/** The admitted entry band in ticks (spec 3.5): [ceil(A0 x (1 - slip)), floor(A0 x (1 + slip))]. */
export function entryBand(anchorTicks: bigint): { lo: bigint; hi: bigint } {
  return { lo: ceilDiv(anchorTicks * (BPS - OPEN_SLIPPAGE_BPS), BPS), hi: floorDiv(anchorTicks * (BPS + OPEN_SLIPPAGE_BPS), BPS) };
}

/** The stop trigger and its executable limit for basis cost/qty (tick-lots / lots), as spec 3.4 rounds them. */
export function stopAndLimit(side: DcaSide, stopLossBps: number, costTickLots: bigint, qtyLots: bigint): { trigger: bigint; limit: bigint } {
  const sl = BigInt(stopLossBps);
  if (side === 'long') {
    const trigger = ceilDiv(costTickLots * (BPS - sl), qtyLots * BPS);
    return { trigger, limit: ceilDiv(trigger * (BPS - STOP_SLIPPAGE_BPS), BPS) };
  }
  const trigger = floorDiv(costTickLots * (BPS + sl), qtyLots * BPS);
  return { trigger, limit: floorDiv(trigger * (BPS + STOP_SLIPPAGE_BPS), BPS) };
}

export interface PrefixState {
  /** The base cost of this walk, tick-lots (baseLots x a single fill price when the base filled at one price). */
  readonly baseCostTickLots: bigint;
  /** Adds filled in this prefix (0 = base only). */
  readonly addsFilled: number;
  readonly qtyLots: bigint;
  readonly costTickLots: bigint;
  readonly stopLimitTicks: bigint;
  /** Loss at the stop's executable limit, fees included, micro-USDC. */
  readonly lossMicro: bigint;
  /** Notional at the stop's executable limit, micro-USDC (for the maintenance test). */
  readonly exitNotionalMicro: bigint;
}

/** Every reachable prefix of the walk from one base cost in tick-lots (spec 3.5). Used at runtime with the actual cost. */
export function walkFromCost(f: DcaMarketFacts, plan: DcaRoundPlan, shape: Pick<DcaShape, 'stopLossBps'>, baseCostTickLots: bigint): PrefixState[] {
  const s = plan.side === 'long' ? 1n : -1n;
  if (plan.baseLots <= 0n) return [];
  let qty = plan.baseLots;
  let cost = baseCostTickLots;
  let entryFees = feeMicro(cost * f.tickSize, TAKER_FEE_TENTH_BPS);
  const states: PrefixState[] = [];
  for (let j = 0; ; j++) {
    const { limit } = stopAndLimit(plan.side, shape.stopLossBps, cost, qty);
    const exitNotional = qty * limit * f.tickSize;
    const loss = s * (cost - qty * limit) * f.tickSize + entryFees + feeMicro(exitNotional, TAKER_FEE_TENTH_BPS);
    states.push({ baseCostTickLots, addsFilled: j, qtyLots: qty, costTickLots: cost, stopLimitTicks: limit, lossMicro: loss, exitNotionalMicro: exitNotional });
    const next = plan.adds[j];
    if (!next || next.lots <= 0n || s * (next.priceTicks - limit) < 0n) break;
    qty += next.lots;
    cost += next.priceTicks * next.lots;
    entryFees += feeMicro(next.priceTicks * next.lots * f.tickSize, MAKER_FEE_TENTH_BPS);
  }
  return states;
}

/** The walk from a base filled entirely at one price. */
export function walkFrom(f: DcaMarketFacts, plan: DcaRoundPlan, shape: Pick<DcaShape, 'stopLossBps'>, entryTicks: bigint): PrefixState[] {
  return walkFromCost(f, plan, shape, entryTicks * plan.baseLots);
}

/**
 * The base costs to evaluate (B7): the band's ends, and for every prefix j and every stop trigger value it takes over
 * the band, the last cost (long) or the first cost (short) that gives that value. Prefix j's basis has the base cost c
 * plus the cumulative cost A_j and lots L_j of its first j adds.
 */
export function candidateBaseCosts(plan: DcaRoundPlan, stopLossBps: number): bigint[] {
  const { lo, hi } = entryBand(plan.anchorTicks);
  const Q = plan.baseLots;
  const cLo = lo * Q;
  const cHi = hi * Q;
  const out = new Set<bigint>([cLo, cHi]);
  if (Q <= 0n) return [...out];
  const sl = BigInt(stopLossBps);
  let A = 0n;
  let L = 0n;
  for (let j = 0; j <= plan.adds.length; j++) {
    const D = (Q + L) * BPS;
    if (plan.side === 'long') {
      // T_j(c) = ceil((c + A) m / D), m = 1e4 - sl. The last y with value t is floor(t D / m).
      const m = BPS - sl;
      const tLo = ceilDiv((cLo + A) * m, D);
      const tHi = ceilDiv((cHi + A) * m, D);
      for (let t = tLo; t <= tHi; t++) {
        const c = floorDiv(t * D, m) - A;
        if (c >= cLo && c <= cHi) out.add(c);
      }
    } else {
      // T_j(c) = floor((c + A) m / D), m = 1e4 + sl. The first y with value t is ceil(t D / m).
      const m = BPS + sl;
      const tLo = floorDiv((cLo + A) * m, D);
      const tHi = floorDiv((cHi + A) * m, D);
      for (let t = tLo; t <= tHi; t++) {
        const c = ceilDiv(t * D, m) - A;
        if (c >= cLo && c <= cHi) out.add(c);
      }
    }
    const add = plan.adds[j];
    if (!add) break;
    A += add.priceTicks * add.lots;
    L += add.lots;
  }
  return [...out].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export interface AdmissionInput {
  readonly facts: DcaMarketFacts;
  readonly plan: DcaRoundPlan;
  readonly shape: Pick<DcaShape, 'stopLossBps'>;
  /** Verified, uncapped agent equity at the open (B4); the runtime equity floor is computed from it. */
  readonly roundStartEquityMicro: bigint;
  /** Maintenance margin in micro-USDC for a position of `lots` with `notionalMicro`; null when the tier is unknown. */
  readonly maintenanceMicro: (lots: bigint, notionalMicro: bigint) => bigint | null;
  /** Equity after the worst loss must cover this many times the maintenance margin (LIQ_SAFETY). */
  readonly liqSafety: bigint;
}

export type AdmissionIssue = 'tier_unknown' | 'liquidation_too_close' | 'floor_not_positive' | 'no_base';

export interface AdmissionResult {
  /** The largest loss over every base cost in the band and every reachable prefix. */
  readonly worstLossMicro: bigint;
  readonly worst: PrefixState | null;
  /** The runtime equity floor: roundStartEquity - 3/2 x worstLoss (spec 3.6, B4). */
  readonly equityFloorMicro: bigint;
  readonly issues: readonly AdmissionIssue[];
}

/** The admission bound of a round (spec 3.5, 3.6). Sizing and the margin test use C (`plan.capitalMicro`). */
export function admission(input: AdmissionInput): AdmissionResult {
  const { facts, plan, shape } = input;
  if (plan.baseLots <= 0n) return { worstLossMicro: 0n, worst: null, equityFloorMicro: input.roundStartEquityMicro, issues: ['no_base'] };
  const issues = new Set<AdmissionIssue>();
  let worst: PrefixState | null = null;
  for (const c of candidateBaseCosts(plan, shape.stopLossBps)) {
    for (const st of walkFromCost(facts, plan, shape, c)) {
      if (!worst || st.lossMicro > worst.lossMicro) worst = st;
      const maint = input.maintenanceMicro(st.qtyLots, st.exitNotionalMicro);
      if (maint === null) issues.add('tier_unknown');
      else if (plan.capitalMicro - st.lossMicro < input.liqSafety * maint) issues.add('liquidation_too_close');
    }
  }
  const worstLoss = worst?.lossMicro ?? 0n;
  if (plan.capitalMicro - (worstLoss * 3n) / 2n <= 0n) issues.add('floor_not_positive');
  return { worstLossMicro: worstLoss, worst, equityFloorMicro: input.roundStartEquityMicro - (worstLoss * 3n) / 2n, issues: [...issues] };
}
