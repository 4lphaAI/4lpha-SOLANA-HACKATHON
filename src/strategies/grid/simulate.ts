import type { GridHistory } from './history.ts';

export interface HourBar { t: number; o: number; h: number; l: number; c: number }

export interface GridSimConfig {
  lineRatios: readonly number[];
  emptySlot: number;
  stopLowerRatio: number;
  stopUpperRatio: number;
  leverage: number;
  maxLeverage: number;
}

export interface GridSimOptions {
  horizonDays: number;
  startEveryDays: number;
  fees: { makerBps: number; takerBps: number; exitImpactBps: number; stopSlippageBps: number };
}

export const DEFAULT_GRID_SIM_OPTIONS: GridSimOptions = {
  horizonDays: 30, startEveryDays: 7,
  fees: { makerBps: 0.5, takerBps: 3.5, exitImpactBps: 2, stopSlippageBps: 10 },
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CAPITAL = 10_000;
type StopExit = 'stop' | 'extreme';

function validate(cfg: GridSimConfig, opts: GridSimOptions) {
  const { lineRatios, emptySlot, stopLowerRatio, stopUpperRatio, leverage, maxLeverage } = cfg;
  const positive = (x: number) => Number.isFinite(x) && x > 0;
  if (!Array.isArray(lineRatios) || lineRatios.length < 3 || !Number.isInteger(emptySlot)
      || emptySlot < 1 || emptySlot >= lineRatios.length - 1) {
    throw new RangeError('Grid needs at least two intervals and an interior empty slot');
  }
  let previous = 0;
  for (const ratio of lineRatios) {
    if (!positive(ratio) || ratio <= previous) throw new RangeError('Grid ratios must be positive and increasing');
    previous = ratio;
  }
  if (!positive(stopLowerRatio) || !positive(stopUpperRatio)
      || stopLowerRatio >= lineRatios[0]! || stopUpperRatio <= previous) {
    throw new RangeError('Stops must be positive and outside the grid');
  }
  if (!positive(leverage) || !positive(maxLeverage)) throw new RangeError('Leverages must be positive and finite');
  if (!positive(opts.horizonDays) || !positive(opts.startEveryDays) || !Number.isSafeInteger(opts.startEveryDays * 24)) {
    throw new RangeError('Require a positive horizon and a positive whole-hour start interval');
  }
  const { makerBps, takerBps, exitImpactBps, stopSlippageBps } = opts.fees;
  if (![makerBps, takerBps, exitImpactBps, stopSlippageBps].every(x => Number.isFinite(x) && x >= 0)) {
    throw new RangeError('Fees must be finite and nonnegative');
  }
}

// Inclusive touches: a falling leg starts at the last price <= open, a rising leg
// at the first price >= open. Only visit crossed lines after the binary search.
function firstLine(prices: readonly number[], open: number, falling: boolean) {
  let lo = 0, hi = prices.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (prices[mid]! < open || (falling && prices[mid] === open)) lo = mid + 1;
    else hi = mid;
  }
  return falling ? lo - 1 : lo;
}

// Keep the research script's operation order for uniform centred grids defined in
// whole bps. Even one ULP at a candle high or low can change an inclusive fill.
// All other grids use their supplied ratios directly.
function centredWidthBps(cfg: GridSimConfig): number | undefined {
  const n = cfg.emptySlot;
  if (cfg.lineRatios.length !== 2 * n + 1) return undefined;
  const bps = Math.round((1 - cfg.lineRatios[0]!) * 10_000);
  const half = bps / 10_000;
  const matches = cfg.lineRatios.every((r, k) => r === 1 + (k - n) * half / n);
  return matches ? bps : undefined;
}

function runWindow(bars: readonly HourBar[], funding: ReadonlyMap<number, number>, i0: number,
                   cfg: GridSimConfig, opts: GridSimOptions, stopExit: StopExit, widthBps: number | undefined) {
  const start = bars[i0]!;
  const end = start.t + opts.horizonDays * DAY;
  if (end > bars[bars.length - 1]!.t) return null;
  let lo = i0 + 1, hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid]!.t <= end) lo = mid + 1;
    else hi = mid;
  }
  const endIndex = lo - 1;
  const p0 = start.c;
  let lower = cfg.stopLowerRatio * p0, upper = cfg.stopUpperRatio * p0;
  let prices: number[];
  if (widthBps !== undefined) {
    const half = p0 * widthBps / 10_000;
    const step = half / cfg.emptySlot;
    const low = p0 - half;
    prices = cfg.lineRatios.map((_, k) => low + k * step);
    // For stops specified in whole steps, preserve the edge-plus-steps formula too.
    const h = widthBps / 10_000, s = h / cfg.emptySlot;
    const below = Math.round((1 - h - cfg.stopLowerRatio) / s);
    const above = Math.round((cfg.stopUpperRatio - (1 + h)) / s);
    if (cfg.stopLowerRatio === 1 - h - below * s) lower = low - below * step;
    if (cfg.stopUpperRatio === 1 + h + above * s) upper = p0 + half + above * step;
  } else {
    prices = cfg.lineRatios.map(r => r * p0);
  }
  const slots = Int8Array.from(prices, (_, k) => Math.sign(cfg.emptySlot - k));
  const qty = cfg.leverage * CAPITAL / (prices.length - 1) / p0;
  const maker = opts.fees.makerBps / 1e4;
  const exitCost = (opts.fees.takerBps + opts.fees.exitImpactBps) / 1e4;
  const stopCost = exitCost + opts.fees.stopSlippageBps / 1e4;
  const maintenance = 0.5 / cfg.maxLeverage;
  let cash = CAPITAL, pos = 0, fees = 0, netFunding = 0, fills = 0, minEq = CAPITAL;
  let stoppedAtDay: number | null = null;
  let liquidated = false, last = bars[endIndex]!, stressCash = 0;

  function trade(dq: number, price: number, cost: number) {
    cash -= dq * price;
    const fee = Math.abs(dq) * price * cost;
    cash -= fee;
    fees += fee;
    pos += dq;
  }

  function stop(price: number, extreme: number) {
    stressCash = cash + pos * extreme - Math.abs(pos) * extreme * stopCost;
    trade(-pos, stopExit === 'stop' ? price : extreme, stopCost);
  }

  function leg(open: number, close: number): boolean {
    if (close < open) {
      for (let k = firstLine(prices, open, true); k >= 0 && prices[k]! >= close; k--) {
        if (slots[k] !== 1) continue;
        trade(qty, prices[k]!, maker);
        fills++;
        slots[k] = 0;
        if (k + 1 < slots.length) slots[k + 1] = -1;
      }
      if (close <= lower) { stop(lower, close); return true; }
    } else if (close > open) {
      for (let k = firstLine(prices, open, false); k < prices.length && prices[k]! <= close; k++) {
        if (slots[k] !== -1) continue;
        trade(-qty, prices[k]!, maker);
        fills++;
        slots[k] = 0;
        if (k > 0) slots[k - 1] = 1;
      }
      if (close >= upper) { stop(upper, close); return true; }
    }
    return false;
  }

  for (let i = i0 + 1; i <= endIndex; i++) {
    const b = bars[i]!;
    if (pos !== 0) {
      const pay = pos * b.o * (funding.get(Math.floor(b.t / HOUR)) ?? 0);
      cash -= pay;
      netFunding -= pay;
    }
    const gap = b.o <= lower || b.o >= upper;
    const up = b.c >= b.o;
    const first = up ? b.l : b.h, second = up ? b.h : b.l;
    if (gap) stop(b.o, b.o);
    if (gap || leg(b.o, first) || leg(first, second) || leg(second, b.c)) {
      stoppedAtDay = (b.t - start.t) / DAY;
      minEq = Math.min(minEq, cash);
      break;
    }
    const equity = cash + pos * b.c;
    minEq = Math.min(minEq, equity);
    if (pos !== 0 && equity < maintenance * Math.abs(pos) * b.c) {
      liquidated = true;
      last = b;
      break;
    }
  }
  if (pos !== 0 && !liquidated) trade(-pos, last.c, exitCost);
  const ret = (liquidated ? Math.max(0, cash + pos * last.c) : cash) / CAPITAL - 1;
  const result = {
    ret, maxDrawdown: 1 - minEq / CAPITAL,
    stopped: stoppedAtDay !== null, stoppedAtDay, liquidated, fills,
    fundingShare: netFunding / CAPITAL, feeShare: fees / CAPITAL, move: last.c / p0 - 1,
  };
  return { result, stressRet: stoppedAtDay === null ? ret : stressCash / CAPITAL - 1 };
}

export function simulateWindow(bars: readonly HourBar[], funding: ReadonlyMap<number, number>, i0: number,
                               cfg: GridSimConfig, opts = DEFAULT_GRID_SIM_OPTIONS, stopExit: StopExit = 'stop') {
  validate(cfg, opts);
  if (!Number.isSafeInteger(i0) || i0 < 0 || i0 >= bars.length) throw new RangeError('Invalid window start index');
  return runWindow(bars, funding, i0, cfg, opts, stopExit, centredWidthBps(cfg))?.result ?? null;
}

const r4 = (x: number) => Math.round(x * 1e4) / 1e4 || 0;
const quantile = (sorted: number[], p: number) => r4(sorted[Math.floor(p * (sorted.length - 1))]!);
const isoDay = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Throws RangeError if the history contains no complete window to measure. */
export function simulateDistribution(history: Pick<GridHistory, 'bars' | 'funding'>, cfg: GridSimConfig,
                                     opts = DEFAULT_GRID_SIM_OPTIONS) {
  validate(cfg, opts);
  const { bars, funding } = history;
  const returns: number[] = [], stress: number[] = [];
  let positive = 0, stressPositive = 0, stopped = 0, liquidations = 0, fills = 0, drawdown = 0;
  const widthBps = centredWidthBps(cfg);
  for (let i = 0; i < bars.length; i += opts.startEveryDays * 24) {
    const pair = runWindow(bars, funding, i, cfg, opts, 'stop', widthBps);
    if (!pair) break;
    const { result, stressRet } = pair;
    returns.push(result.ret);
    stress.push(stressRet);
    positive += Number(result.ret > 0);
    stressPositive += Number(stressRet > 0);
    stopped += Number(result.stopped);
    liquidations += Number(result.liquidated);
    fills += result.fills;
    drawdown += result.maxDrawdown;
  }
  const windows = returns.length;
  if (!windows) throw new RangeError('History contains no complete simulation window');
  returns.sort((a, b) => a - b);
  stress.sort((a, b) => a - b);
  return {
    period: { from: isoDay(bars[0]!.t), to: isoDay(bars[bars.length - 1]!.t) },
    windows, positiveShare: r4(positive / windows),
    p10: quantile(returns, 0.1), p25: quantile(returns, 0.25), median: quantile(returns, 0.5),
    p75: quantile(returns, 0.75), p90: quantile(returns, 0.9), worst: quantile(returns, 0), best: quantile(returns, 1),
    stoppedShare: r4(stopped / windows), liquidations, avgFills: Math.round(fills / windows),
    avgMaxDrawdown: r4(drawdown / windows),
    stress: { median: quantile(stress, 0.5), p10: quantile(stress, 0.1), worst: quantile(stress, 0),
      positiveShare: r4(stressPositive / windows) },
  };
}
