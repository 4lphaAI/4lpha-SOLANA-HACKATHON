// Futures DCA round plan: capital split, anchor, worst base price, ladder, lots and the bracket
// (docs/specs/futures-dca.md sections 2 and 3.1 to 3.4). FULL-CHAIN ITEM (sizing). Exact bigint arithmetic only; no
// floating point reaches a number that can become an order. Units: prices in Phoenix ticks; sizes in base lots;
// money in micro-USDC. One tick on one lot is `tickSize` micro-USDC; `tickMicro = tickSize x 10^baseLotsDecimals`
// is micro-USDC per whole token per tick. The admission walk, the liquidation and the floor checks (3.5, 3.6) are
// built after the spec review clears them.
import type { DcaShape, DcaSide } from './config.ts';
import { DCA_LEVERAGE_OPTIONS, MAX_DEEPEST_OFFSET_PPM, OPEN_SLIPPAGE_BPS, SHAPE_BOUNDS, STOP_SLIPPAGE_BPS, TP_SLIPPAGE_BPS } from './config.ts';

export interface DcaMarketFacts {
  /** Phoenix market config `tickSize` (quote lots per base lot per tick; one quote lot is one micro-USDC). */
  readonly tickSize: bigint;
  readonly baseLotsDecimals: number;
}

/** An exact non-negative price in ticks as num / den, den > 0. */
export interface TickPrice {
  readonly num: bigint;
  readonly den: bigint;
}

export interface DcaAdd {
  /** 1..adds */
  readonly k: number;
  readonly offsetPpm: bigint;
  readonly priceTicks: bigint;
  readonly lots: bigint;
}

export interface DcaRoundPlan {
  readonly side: DcaSide;
  readonly leverage: number;
  readonly capitalMicro: bigint;
  readonly anchorTicks: bigint;
  /** The open IOC's limit: the worst price the base may fill at. */
  readonly worstBaseTicks: bigint;
  readonly baseMarginMicro: bigint;
  readonly addMarginMicro: bigint;
  readonly baseLots: bigint;
  readonly adds: readonly DcaAdd[];
  readonly maxRoundLots: bigint;
}

export interface BracketLeg {
  readonly triggerTicks: bigint;
  readonly executionTicks: bigint;
  /** The side the leg trades when it fires: a long's legs sell, a short's buy. */
  readonly tradeSide: 'buy' | 'sell';
}

export interface Bracket {
  readonly takeProfit: BracketLeg;
  readonly stopLoss: BracketLeg;
}

const BPS = 10_000n;
const PPM = 1_000_000n;

const floorDiv = (a: bigint, b: bigint): bigint => {
  if (b <= 0n) throw new RangeError('division by a non-positive number');
  return a >= 0n ? a / b : -((-a + b - 1n) / b);
};
const ceilDiv = (a: bigint, b: bigint): bigint => -floorDiv(-a, b);

export const tickMicroOf = (f: DcaMarketFacts): bigint => f.tickSize * 10n ** BigInt(f.baseLotsDecimals);

/** micro-USDC of `lots` at `priceTicks`: one tick-lot is `tickSize` micro-USDC (spec 3, R13). */
export const notionalMicro = (f: DcaMarketFacts, lots: bigint, priceTicks: bigint): bigint => lots * priceTicks * f.tickSize;

/** Field problems of a shape (spec section 2): integers inside their bounds, and the deepest add within 50 %. */
export function shapeIssues(shape: DcaShape): { field: keyof DcaShape | 'shape'; rule: string }[] {
  const issues: { field: keyof DcaShape | 'shape'; rule: string }[] = [];
  for (const field of Object.keys(SHAPE_BOUNDS) as (keyof DcaShape)[]) {
    const v: unknown = shape[field];
    const { min, max } = SHAPE_BOUNDS[field];
    if (typeof v !== 'number' || !Number.isInteger(v)) issues.push({ field, rule: 'integer' });
    else if (v < min || v > max) issues.push({ field, rule: 'range' });
  }
  if (issues.length === 0 && offsetsPpm(shape)[shape.adds]! > MAX_DEEPEST_OFFSET_PPM) issues.push({ field: 'shape', rule: 'deepest_add_too_far' });
  return issues;
}

/** Cumulative offsets in parts per million, base first (0): o_k = o_(k-1) + floor(stepBps x 100 x S^(k-1) / 100^(k-1)). */
export function offsetsPpm(shape: DcaShape): bigint[] {
  const step = BigInt(shape.stepBps) * 100n;
  const scale = BigInt(shape.stepScalePct);
  const out = [0n];
  for (let k = 1; k <= shape.adds; k++) {
    const e = BigInt(k - 1);
    out.push(out[k - 1]! + (step * scale ** e) / 100n ** e);
  }
  return out;
}

/** The open IOC's limit (spec 3.2): long floor(A0 x (1 + slip)), short ceil(A0 x (1 - slip)), inside the bound. */
export function worstBaseTicks(side: DcaSide, anchorTicks: bigint): bigint {
  return side === 'long'
    ? floorDiv(anchorTicks * (BPS + OPEN_SLIPPAGE_BPS), BPS)
    : ceilDiv(anchorTicks * (BPS - OPEN_SLIPPAGE_BPS), BPS);
}

export interface PlanRoundInput {
  readonly side: DcaSide;
  readonly leverage: number;
  readonly shape: DcaShape;
  /** Round capital C (spec 3.1, from the accounted capital K). */
  readonly capitalMicro: bigint;
  /** Anchor A0: the fresh mark in ticks at the open tick. */
  readonly anchorTicks: bigint;
}

/**
 * The round plan (spec 3.1 to 3.3). Throws RangeError on a shape outside its bounds, a leverage outside 1 to 3,
 * a non-positive capital or anchor, or a ladder whose prices collide or leave the losing side. Minimums are checked
 * by the caller (3.6).
 */
export function planRound(f: DcaMarketFacts, input: PlanRoundInput): DcaRoundPlan {
  const { side, leverage, shape, capitalMicro: C, anchorTicks: A0 } = input;
  if (shapeIssues(shape).length) throw new RangeError('shape outside its bounds');
  if (!DCA_LEVERAGE_OPTIONS.includes(leverage)) throw new RangeError('leverage outside 1 to 3');
  if (C <= 0n || A0 <= 0n || f.tickSize <= 0n) throw new RangeError('non-positive capital, anchor or tick size');
  const W = BigInt(shape.baseWeight + shape.adds * shape.addWeight);
  const baseMargin = (C * BigInt(shape.baseWeight)) / W;
  const addMargin = (C * BigInt(shape.addWeight)) / W;
  const lev = BigInt(leverage);
  const lotScale = 10n ** BigInt(f.baseLotsDecimals);
  const tickMicro = tickMicroOf(f);
  const Aw = worstBaseTicks(side, A0);
  // Long: sized at the worst executable price, so the notional of any fill is within the budget (R12).
  // Short: the cap is on lots, sized at the anchor; a better fill is price improvement (spec 3.3).
  const baseLots = (baseMargin * lev * lotScale) / ((side === 'long' ? Aw : A0) * tickMicro);
  const offsets = offsetsPpm(shape);
  const adds: DcaAdd[] = [];
  let previous = A0;
  for (let k = 1; k <= shape.adds; k++) {
    const o = offsets[k]!;
    const price = side === 'long' ? floorDiv(A0 * (PPM - o), PPM) : ceilDiv(A0 * (PPM + o), PPM);
    if (price <= 0n) throw new RangeError('add price not positive');
    const movesAway = side === 'long' ? price < previous : price > previous;
    if (!movesAway) throw new RangeError('add prices collide or leave the losing side');
    previous = price;
    adds.push({ k, offsetPpm: o, priceTicks: price, lots: (addMargin * lev * lotScale) / (price * tickMicro) });
  }
  return {
    side, leverage, capitalMicro: C, anchorTicks: A0, worstBaseTicks: Aw, baseMarginMicro: baseMargin, addMarginMicro: addMargin,
    baseLots, adds, maxRoundLots: adds.reduce((s, a) => s + a.lots, baseLots),
  };
}

/** The basis of fills (spec 3.4): sum(price x lots) / sum(lots), exact. */
export function basisOf(fills: readonly { readonly priceTicks: bigint; readonly lots: bigint }[]): TickPrice {
  let num = 0n;
  let den = 0n;
  for (const fl of fills) {
    if (fl.lots <= 0n || fl.priceTicks <= 0n) throw new RangeError('fills need positive lots and prices');
    num += fl.priceTicks * fl.lots;
    den += fl.lots;
  }
  if (den === 0n) throw new RangeError('no fills');
  return { num, den };
}

/**
 * The bracket for basis B (spec 3.4): take profit never closer than the target, stop never a larger loss than the
 * setting, executions inside their slippage bounds. B is the worst base price for the provisional bracket and the
 * fills' basis for the exact one.
 */
export function bracketFor(side: DcaSide, shape: Pick<DcaShape, 'takeProfitBps' | 'stopLossBps'>, basis: TickPrice): Bracket {
  if (basis.num <= 0n || basis.den <= 0n) throw new RangeError('basis must be positive');
  const tp = BigInt(shape.takeProfitBps);
  const sl = BigInt(shape.stopLossBps);
  const d = basis.den * BPS;
  if (side === 'long') {
    const tpT = ceilDiv(basis.num * (BPS + tp), d);
    const slT = ceilDiv(basis.num * (BPS - sl), d);
    return {
      takeProfit: { tradeSide: 'sell', triggerTicks: tpT, executionTicks: ceilDiv(tpT * (BPS - TP_SLIPPAGE_BPS), BPS) },
      stopLoss: { tradeSide: 'sell', triggerTicks: slT, executionTicks: ceilDiv(slT * (BPS - STOP_SLIPPAGE_BPS), BPS) },
    };
  }
  const tpT = floorDiv(basis.num * (BPS - tp), d);
  const slT = floorDiv(basis.num * (BPS + sl), d);
  return {
    takeProfit: { tradeSide: 'buy', triggerTicks: tpT, executionTicks: floorDiv(tpT * (BPS + TP_SLIPPAGE_BPS), BPS) },
    stopLoss: { tradeSide: 'buy', triggerTicks: slT, executionTicks: floorDiv(slT * (BPS + STOP_SLIPPAGE_BPS), BPS) },
  };
}

/** The provisional bracket of the open transaction (spec 3.4): computed from the worst base price. */
export function provisionalBracket(side: DcaSide, shape: Pick<DcaShape, 'takeProfitBps' | 'stopLossBps'>, anchorTicks: bigint): Bracket {
  return bracketFor(side, shape, { num: worstBaseTicks(side, anchorTicks), den: 1n });
}
