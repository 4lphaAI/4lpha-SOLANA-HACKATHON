// Grid plan: the price grid, sizes, stops and the worst loss at the stop (docs/specs/grid.md section 3).
// FULL-CHAIN ITEM (sizing): under review. Exact bigint arithmetic only; no floating point reaches a number that
// can become an order. Prices are Phoenix ticks; one tick is tickSize x 10^baseLotsDecimals micro-USDC per
// whole token (tickSize is in quote lots per base lot, and 1 quote lot = 1 micro-USDC, gate G2).
//
// The grid has `gridCount` intervals, so gridCount + 1 price lines from the lower to the upper price. The line
// nearest the mark stays empty; lines below it start with a buy, lines above with a sell (the CEX convention:
// with the empty line, a filled buy at k always re-arms a sell at k + 1 without a collision).
import { formatScaled, parseScaled, USDC_DECIMALS } from '../../lib/decimal.ts';
import { MAKER_FEE_TENTH_BPS, MIN_STEP_BPS, STOP_EXIT_COST_TENTH_BPS, STOP_STEPS } from './config.ts';

export interface GridMarketFacts {
  /** Phoenix market config `tickSize` (quote lots per base lot per tick). */
  readonly tickSize: number;
  readonly baseLotsDecimals: number;
}

interface PlanCommon extends GridMarketFacts {
  /** Mark price, USD per whole token, plain decimal string (already checked fresh and near the oracle). */
  readonly markPrice: string;
  readonly leverage: number;
  readonly amountMicro: bigint;
  /** Optional stop prices (USD decimals); default STOP_STEPS steps beyond each edge. */
  readonly stopLowerPrice?: string;
  readonly stopUpperPrice?: string;
}

/** A preset: centred on the mark, `levelsPerSide` steps each side, half-width in bps. */
export interface PresetPlanInput extends PlanCommon {
  readonly halfWidthBps: number;
  readonly levelsPerSide: number;
}

/** A free range: lower and upper prices (USD decimals) and the number of intervals. */
export interface CustomPlanInput extends PlanCommon {
  readonly lowerPrice: string;
  readonly upperPrice: string;
  readonly gridCount: number;
}

export type SlotSide = 'buy' | 'sell';

export interface GridSlot {
  /** 0..gridCount from the lowest price. */
  readonly k: number;
  /** The order the slot holds at start; null for the empty line nearest the mark. */
  readonly startSide: SlotSide | null;
  readonly priceTicks: bigint;
}

export interface GridPlan {
  readonly markMicro: bigint;
  readonly markTicks: bigint;
  readonly tickSize: bigint;
  /** micro-USDC per whole token per tick. */
  readonly tickMicro: bigint;
  readonly baseLotsDecimals: number;
  readonly gridCount: number;
  readonly leverage: number;
  readonly amountMicro: bigint;
  readonly stepTicks: bigint;
  readonly lowerTicks: bigint;
  readonly upperTicks: bigint;
  /** Index of the empty line at start. */
  readonly emptySlot: number;
  readonly buyLevels: number;
  readonly sellLevels: number;
  readonly stopLowerTicks: bigint;
  readonly stopUpperTicks: bigint;
  readonly lotsPerLevel: bigint;
  readonly maxLongLots: bigint;
  readonly maxShortLots: bigint;
  /** max(maxLongLots, maxShortLots). */
  readonly maxPositionLots: bigint;
  readonly slots: readonly GridSlot[];
  /** Price walks through every buy to the lower stop and closes there (inventory loss only). */
  readonly longWalkLossMicro: bigint;
  /** Price walks through every sell to the upper stop and closes there (inventory loss only). */
  readonly shortWalkLossMicro: bigint;
  /** The worse walk, with maker fees on its fills and the exit cost at its stop (STOP_EXIT_COST_TENTH_BPS). */
  readonly worstLossMicro: bigint;
}

export type GridPlanFailure =
  | 'bad_input'
  | 'bad_price'
  | 'bad_market'
  | 'bad_range'
  | 'step_too_small'
  | 'mark_out_of_range'
  | 'bad_stop'
  | 'stop_not_positive'
  | 'zero_lots';
export type GridPlanResult = { readonly ok: true; readonly plan: GridPlan } | { readonly ok: false; readonly reason: GridPlanFailure };

const BPS = 10_000n;
const TENTH_BPS = 100_000n;
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
const isPositiveInt = (n: number): boolean => Number.isSafeInteger(n) && n > 0;

interface Prepared {
  readonly markMicro: bigint;
  readonly tickSize: bigint;
  readonly tickMicro: bigint;
}

function prepare(i: PlanCommon): Prepared | GridPlanFailure {
  if (!isPositiveInt(i.leverage)) return 'bad_input';
  if (i.amountMicro <= 0n) return 'zero_lots';
  if (!isPositiveInt(i.tickSize) || !Number.isInteger(i.baseLotsDecimals) || i.baseLotsDecimals < 0 || i.baseLotsDecimals > 12) return 'bad_market';
  const markMicro = parseScaled(i.markPrice, USDC_DECIMALS);
  if (markMicro === null || markMicro <= 0n) return 'bad_price';
  const tickSize = BigInt(i.tickSize);
  return { markMicro, tickSize, tickMicro: tickSize * 10n ** BigInt(i.baseLotsDecimals) };
}

/** Preset plan: centred on the mark (the mark's nearest tick), `levelsPerSide` steps on each side. */
export function planGridPreset(input: PresetPlanInput): GridPlanResult {
  const { halfWidthBps, levelsPerSide: n } = input;
  if (!isPositiveInt(halfWidthBps) || halfWidthBps >= 10_000 || !isPositiveInt(n)) return { ok: false, reason: 'bad_input' };
  const p = prepare(input);
  if (typeof p === 'string') return { ok: false, reason: p };
  const centreTicks = (p.markMicro + p.tickMicro / 2n) / p.tickMicro;
  if (centreTicks <= 0n) return { ok: false, reason: 'bad_price' };
  const N = BigInt(n);
  const stepTicks = (centreTicks * BigInt(halfWidthBps)) / (BPS * N);
  return core(input, p, centreTicks - N * stepTicks, stepTicks, 2 * n);
}

/** Free-range plan: lower rounds up and upper rounds down to ticks; the step is a whole number of ticks. */
export function planGridCustom(input: CustomPlanInput): GridPlanResult {
  const G = input.gridCount;
  if (!isPositiveInt(G) || G < 2) return { ok: false, reason: 'bad_input' };
  const p = prepare(input);
  if (typeof p === 'string') return { ok: false, reason: p };
  const lowerMicro = parseScaled(input.lowerPrice, USDC_DECIMALS);
  const upperMicro = parseScaled(input.upperPrice, USDC_DECIMALS);
  if (lowerMicro === null || upperMicro === null || lowerMicro <= 0n || upperMicro <= lowerMicro) return { ok: false, reason: 'bad_range' };
  const lowerTicks = ceilDiv(lowerMicro, p.tickMicro);
  const upperTicksReq = upperMicro / p.tickMicro;
  if (upperTicksReq <= lowerTicks) return { ok: false, reason: 'step_too_small' };
  const stepTicks = (upperTicksReq - lowerTicks) / BigInt(G);
  return core(input, p, lowerTicks, stepTicks, G);
}

function core(input: PlanCommon, p: Prepared, lowerTicks: bigint, stepTicks: bigint, G: number): GridPlanResult {
  const { leverage, amountMicro, baseLotsDecimals } = input;
  if (lowerTicks <= 0n) return { ok: false, reason: 'stop_not_positive' };
  const GG = BigInt(G);
  const upperTicks = lowerTicks + GG * stepTicks;
  // The step is checked against the highest line, where it is the smallest share of the price (audit 13).
  if (stepTicks <= 0n || stepTicks * BPS < upperTicks * BigInt(MIN_STEP_BPS)) return { ok: false, reason: 'step_too_small' };
  const markTicks = (p.markMicro + p.tickMicro / 2n) / p.tickMicro;

  // The empty line: the one nearest the mark (ties go to the lower line). At least one buy and one sell.
  let emptySlot = 0;
  let best: bigint | null = null;
  for (let k = 0; k <= G; k++) {
    const price = lowerTicks + BigInt(k) * stepTicks;
    const d = price > markTicks ? price - markTicks : markTicks - price;
    if (best === null || d < best) {
      best = d;
      emptySlot = k;
    }
  }
  if (markTicks <= lowerTicks || markTicks >= upperTicks || emptySlot < 1 || emptySlot > G - 1) return { ok: false, reason: 'mark_out_of_range' };

  const S = BigInt(STOP_STEPS);
  let stopLowerTicks = lowerTicks - S * stepTicks;
  let stopUpperTicks = upperTicks + S * stepTicks;
  if (input.stopLowerPrice !== undefined) {
    const v = parseScaled(input.stopLowerPrice, USDC_DECIMALS);
    if (v === null) return { ok: false, reason: 'bad_stop' };
    stopLowerTicks = v / p.tickMicro; // floor: never closer to the range than asked
    if (stopLowerTicks >= lowerTicks) return { ok: false, reason: 'bad_stop' };
  }
  if (input.stopUpperPrice !== undefined) {
    const v = parseScaled(input.stopUpperPrice, USDC_DECIMALS);
    if (v === null) return { ok: false, reason: 'bad_stop' };
    stopUpperTicks = ceilDiv(v, p.tickMicro);
    if (stopUpperTicks <= upperTicks) return { ok: false, reason: 'bad_stop' };
  }
  if (stopLowerTicks <= 0n) return { ok: false, reason: 'stop_not_positive' };

  const lotScale = 10n ** BigInt(baseLotsDecimals);
  const lotsPerLevel = (BigInt(leverage) * amountMicro * lotScale) / (GG * p.markMicro);
  if (lotsPerLevel <= 0n) return { ok: false, reason: 'zero_lots' };

  const slots: GridSlot[] = [];
  let longTicks = 0n;
  let shortTicks = 0n;
  for (let k = 0; k <= G; k++) {
    const priceTicks = lowerTicks + BigInt(k) * stepTicks;
    const startSide: SlotSide | null = k < emptySlot ? 'buy' : k > emptySlot ? 'sell' : null;
    if (startSide === 'buy') longTicks += priceTicks - stopLowerTicks;
    if (startSide === 'sell') shortTicks += stopUpperTicks - priceTicks;
    slots.push({ k, startSide, priceTicks });
  }
  const buyLevels = emptySlot;
  const sellLevels = G - emptySlot;
  const maxLongLots = BigInt(buyLevels) * lotsPerLevel;
  const maxShortLots = BigInt(sellLevels) * lotsPerLevel;
  const longWalkLossMicro = longTicks * lotsPerLevel * p.tickSize;
  const shortWalkLossMicro = shortTicks * lotsPerLevel * p.tickSize;
  const costs = (lots: bigint, fillTicks: bigint, stopTicks: bigint) =>
    ceilDiv(lots * fillTicks * p.tickSize * MAKER_FEE_TENTH_BPS, TENTH_BPS) + ceilDiv(lots * stopTicks * p.tickSize * STOP_EXIT_COST_TENTH_BPS, TENTH_BPS);
  const longWorst = longWalkLossMicro + costs(maxLongLots, upperTicks, stopLowerTicks);
  const shortWorst = shortWalkLossMicro + costs(maxShortLots, upperTicks, stopUpperTicks);

  return {
    ok: true,
    plan: {
      markMicro: p.markMicro,
      markTicks,
      tickSize: p.tickSize,
      tickMicro: p.tickMicro,
      baseLotsDecimals,
      gridCount: G,
      leverage,
      amountMicro,
      stepTicks,
      lowerTicks,
      upperTicks,
      emptySlot,
      buyLevels,
      sellLevels,
      stopLowerTicks,
      stopUpperTicks,
      lotsPerLevel,
      maxLongLots,
      maxShortLots,
      maxPositionLots: maxLongLots > maxShortLots ? maxLongLots : maxShortLots,
      slots,
      longWalkLossMicro,
      shortWalkLossMicro,
      worstLossMicro: longWorst > shortWorst ? longWorst : shortWorst,
    },
  };
}

/** The smallest amount (whole USDC, in micro) that gives at least one lot per order at this mark. */
export function minAmountForOneLot(markMicro: bigint, gridCount: number, leverage: number, baseLotsDecimals: number): bigint {
  if (markMicro <= 0n || !isPositiveInt(gridCount) || !isPositiveInt(leverage)) return 0n;
  const lotScale = 10n ** BigInt(baseLotsDecimals);
  // lotsPerLevel >= 1  <=>  leverage x amount x lotScale >= gridCount x mark
  const raw = ceilDiv(BigInt(gridCount) * markMicro, BigInt(leverage) * lotScale);
  return ceilDiv(raw, 1_000_000n) * 1_000_000n;
}

/** Ticks to a plain USD decimal string per whole token. */
export function ticksToUsd(plan: Pick<GridPlan, 'tickMicro'>, ticks: bigint): string {
  return formatScaled(ticks * plan.tickMicro, USDC_DECIMALS);
}

/** Lots to whole tokens, plain decimal. */
export function lotsToQty(plan: Pick<GridPlan, 'baseLotsDecimals'>, lots: bigint): string {
  return formatScaled(lots, plan.baseLotsDecimals);
}

/** Notional in micro-USDC of `lots` at `ticks`. */
export function notionalMicro(plan: Pick<GridPlan, 'tickSize'>, lots: bigint, ticks: bigint): bigint {
  return lots * ticks * plan.tickSize;
}
