// Futures DCA research replay (docs/specs/futures-dca.md section 8.2). Pure. Ports the rules of Codex's
// web/tools/marketplace-dca-replay.mjs (makeLadder, replayCampaign, the weekly windows and the distribution) so the
// validator can show the outcome distribution of exactly the user's setting. Floating point is fine here: nothing in
// this file becomes an order. Product rules: a take profit re-enters at the next hourly open; a stop loss stays flat
// to the window's end (RULED 2026-12-06: the agent ends after a stop loss).
import type { Market } from '../../domain/markets.ts';
import type { HourBar } from '../grid/simulate.ts';
import type { DcaShape, DcaSide } from './config.ts';
import { MARKET_MAX_LEVERAGE } from './config.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const HOURS_PER_WINDOW = 720;
/** Windows start on Fridays 00:00 UTC, as Codex's research. */
const WEEK_ANCHOR = Date.UTC(2023, 0, 6);

export interface DcaSimSetup {
  readonly market: Market;
  readonly side: DcaSide;
  readonly leverage: number;
  readonly shape: DcaShape;
}

export interface DcaSimCost {
  readonly makerBps: number;
  readonly takerBps: number;
  readonly impactBps: number;
  readonly extraStopBps: number;
}

export const DCA_SIM_COST: DcaSimCost = { makerBps: 0.5, takerBps: 3.5, impactBps: 2, extraStopBps: 10 };
/** Codex's stress case: double impact and stop slippage. */
export const DCA_SIM_STRESS_COST: DcaSimCost = { makerBps: 0.5, takerBps: 3.5, impactBps: 4, extraStopBps: 20 };

export type DcaSimPath = 'candle' | 'low-first' | 'high-first';
export type DcaSimEnd = 'stop' | 'liquidation' | 'margin' | null;

export interface DcaWindowResult {
  /** Net return on one unit of capital. */
  readonly ret: number;
  readonly end: DcaSimEnd;
  readonly takes: number;
  readonly totalAdds: number;
  readonly fees: number;
  readonly fundingPaid: number;
  /** The smallest planned order margin across rounds, as a fraction of the starting capital. */
  readonly minOrderShare: number;
}

interface Ladder {
  /** Margin share of each order, base first. */
  readonly margin: readonly number[];
  /** Cumulative offsets from the anchor, base first (0). */
  readonly offsets: readonly number[];
}

/** Codex's makeLadder with volume scale 1, from the spec's integer fields. */
export function makeLadder(shape: DcaShape): Ladder {
  const step = shape.stepBps / 10_000;
  const scale = shape.stepScalePct / 100;
  const margin = [shape.baseWeight];
  const offsets = [0];
  for (let n = 0; n < shape.adds; n++) {
    offsets.push(offsets[n]! + step * scale ** n);
    margin.push(shape.addWeight);
  }
  const capital = margin.reduce((a, b) => a + b, 0);
  return { margin: margin.map((m) => m / capital), offsets };
}

/** One self-financing window on one unit of capital (Codex's replayCampaign). */
export function replayWindow(bars: readonly HourBar[], funding: ReadonlyMap<number, number>, setup: DcaSimSetup,
  path: DcaSimPath = 'candle', cost: DcaSimCost = DCA_SIM_COST): DcaWindowResult {
  if (!bars.length) throw new RangeError('Empty window');
  const { shape, leverage } = setup;
  const sign = setup.side === 'short' ? -1 : 1;
  const ladder = makeLadder(shape);
  const smallestMargin = Math.min(...ladder.margin);
  const initialMargin = 1 / MARKET_MAX_LEVERAGE[setup.market];
  const maintenance = initialMargin / 2;
  const tp = shape.takeProfitBps / 10_000;
  const sl = shape.stopLossBps / 10_000;
  const lastBar = bars[bars.length - 1]!;
  let cash = 1, qty = 0, basis = 0, roundEquity = 0, anchor = 0, adds = 0;
  let end: DcaSimEnd = null, takes = 0, totalAdds = 0, fees = 0, fundingPaid = 0, minOrderShare = Infinity;
  const equity = (price: number) => cash + sign * (qty * price - basis);
  function halt(reason: 'liquidation' | 'margin') {
    // A modelled liquidation or margin failure charges the full capital (Codex's conservative bound).
    end = reason;
    cash = qty = basis = 0;
  }
  function fill(index: number, reference: number, marketOrder: boolean) {
    const price = marketOrder ? reference * (1 + sign * cost.impactBps / 10_000) : reference;
    const notional = roundEquity * ladder.margin[index]! * leverage;
    const size = notional / price;
    const fee = notional * (marketOrder ? cost.takerBps : cost.makerBps) / 10_000;
    fees += fee;
    cash -= fee;
    qty += size;
    basis += notional;
    if (equity(reference) < qty * reference * initialMargin) {
      halt('margin');
      return;
    }
    if (index) totalAdds++;
  }
  function close(reference: number, reason: 'take' | 'stop' | 'expiry') {
    const bps = cost.impactBps + (reason === 'stop' ? cost.extraStopBps : 0);
    const price = reference * (1 - sign * bps / 10_000);
    const fee = qty * price * cost.takerBps / 10_000;
    const pnl = sign * (qty * price - basis);
    fees += fee;
    cash += pnl - fee;
    qty = basis = 0;
    if (cash <= 0) {
      halt('liquidation');
      return;
    }
    if (reason === 'take') takes++;
    if (reason === 'stop') end = 'stop';
  }
  function visit(price: number, gap = false) {
    if (!qty) return;
    const target = basis / qty * (1 + sign * tp);
    if (sign * (price - target) >= 0) {
      close(target, 'take');
      return;
    }
    while (qty) {
      const trigger = basis / qty * (1 - sign * sl);
      const next = adds < shape.adds ? anchor * (1 - sign * ladder.offsets[adds + 1]!) : null;
      // equity(mark) = maintenance x filled notional(mark), for the whole account
      const liqMark = (sign * basis - cash) / (qty * (sign - maintenance));
      const reachesLiq = liqMark > 0 && sign * (price - liqMark) <= 0;
      const reachesStop = sign * (price - trigger) <= 0;
      const reachesAdd = next !== null && sign * (price - next) <= 0;
      if (reachesLiq && (gap || ((!reachesStop || sign * (liqMark - trigger) >= 0) && (!reachesAdd || sign * (liqMark - next!) >= 0)))) {
        halt('liquidation');
        return;
      }
      if (reachesStop && (gap || !reachesAdd || sign * (trigger - next!) >= 0)) {
        close(gap ? price : trigger, 'stop');
        return;
      }
      if (!reachesAdd) return;
      fill(++adds, next!, false);
    }
  }
  for (const bar of bars) {
    if (end) break;
    if (qty) {
      const rate = funding.get(bar.t / HOUR);
      if (rate === undefined || !Number.isFinite(rate)) throw new RangeError('Missing funding in the window');
      const payment = sign * qty * bar.o * rate;
      cash -= payment;
      fundingPaid += payment;
      visit(bar.o, true);
    } else {
      anchor = bar.o;
      roundEquity = cash;
      minOrderShare = Math.min(minOrderShare, roundEquity * smallestMargin);
      adds = 0;
      fill(0, anchor, true);
    }
    if (end) break;
    const lowFirst = path === 'low-first' || (path === 'candle' && bar.c >= bar.o);
    visit(lowFirst ? bar.l : bar.h);
    visit(lowFirst ? bar.h : bar.l);
    visit(bar.c);
    if (bar === lastBar && qty) close(bar.c, 'expiry');
  }
  return { ret: cash - 1, end, takes, totalAdds, fees, fundingPaid, minOrderShare };
}

export interface DcaHistory {
  readonly bars: readonly HourBar[];
  readonly funding: ReadonlyMap<number, number>;
}

/** Complete 30-day windows started every Friday 00:00 UTC in [start, end). Incomplete windows are counted, not used. */
export function weeklyWindows(history: DcaHistory, start: number, end: number): { windows: HourBar[][]; omitted: number } {
  const index = new Map(history.bars.map((b, i) => [b.t, i]));
  const first = Math.max(start, history.bars[0]?.t ?? start);
  const windows: HourBar[][] = [];
  let omitted = 0;
  for (let t = WEEK_ANCHOR + Math.ceil((first - WEEK_ANCHOR) / (7 * DAY)) * 7 * DAY; t + HOURS_PER_WINDOW * HOUR <= end; t += 7 * DAY) {
    const i = index.get(t);
    const bars = i === undefined ? [] : history.bars.slice(i, i + HOURS_PER_WINDOW);
    if (bars.length !== HOURS_PER_WINDOW || bars.some((b, j) => b.t !== t + j * HOUR || !history.funding.has(b.t / HOUR))) omitted++;
    else windows.push([...bars]);
  }
  return { windows, omitted };
}

export interface DcaDistribution {
  readonly windows: number;
  readonly omitted: number;
  readonly from: string;
  readonly to: string;
  readonly meanReturn: number;
  readonly median: number;
  readonly p10: number;
  readonly worst: number;
  readonly best: number;
  readonly positiveShare: number;
  readonly stoppedShare: number;
  /** Windows that ended in a modelled liquidation or margin failure. */
  readonly riskEvents: number;
  readonly minOrderShare: number;
  readonly returns: readonly number[];
}

const mean = (xs: readonly number[]) => xs.reduce((s, v) => s + v, 0) / xs.length;
const day = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Codex's summary: arithmetic mean, conventional median, lower-index 10th percentile. Null with no windows. */
export function dcaDistribution(set: { windows: readonly (readonly HourBar[])[]; omitted: number }, funding: ReadonlyMap<number, number>,
  setup: DcaSimSetup, cost: DcaSimCost = DCA_SIM_COST, path: DcaSimPath = 'candle'): DcaDistribution | null {
  if (!set.windows.length) return null;
  const runs = set.windows.map((bars) => replayWindow(bars, funding, setup, path, cost));
  const rets = runs.map((r) => r.ret);
  const sorted = [...rets].sort((a, b) => a - b);
  const count = rets.length;
  const middle = Math.floor(count / 2);
  return {
    windows: count,
    omitted: set.omitted,
    from: day(set.windows[0]![0]!.t),
    to: day(set.windows[count - 1]![HOURS_PER_WINDOW - 1]!.t),
    meanReturn: mean(rets),
    median: count % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2,
    p10: sorted[Math.floor(0.1 * (count - 1))]!,
    worst: sorted[0]!,
    best: sorted[count - 1]!,
    positiveShare: rets.filter((r) => r > 0).length / count,
    stoppedShare: runs.filter((r) => r.end === 'stop').length / count,
    riskEvents: runs.filter((r) => r.end === 'liquidation' || r.end === 'margin').length,
    minOrderShare: Math.min(...runs.map((r) => r.minOrderShare)),
    returns: rets,
  };
}
