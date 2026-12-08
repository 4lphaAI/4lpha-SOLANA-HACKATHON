// The live Neutral Carry funding rule (src/strategies/neutral-carry/funding-rules.ts, BACKTEST_RULES) on Phoenix's
// hourly funding history: enter when the 7-day average is above 5 % a year; in a trade, exit at once when the 24-hour
// average is below -30 % a year, exit when the 7-day average is below 0 after a 168-hour minimum hold, exit after 6 hours
// without evaluable data. Windows need 12 (24 h), 36 (3 d) and 120 (7 d) hourly points; data older than 3 h is stale.
import { deps } from "../deps";
import type { Symbol } from "../exchange";

export const RULES = { entry7d: 0.05, exit7d: 0, panic24h: -0.3, minHoldHours: 168, maxStalenessHours: 3, staleExitAfterHours: 6 };
const HOURS_PER_YEAR = 8760;

export interface FundingWindows {
  h24: number | null;
  d3: number | null;
  d7: number | null;
  stale: boolean;
}

export type FundingAction = { action: "enter" | "stay_out" | "hold" | "exit" | "exit_now"; reason: string; windows: FundingWindows };

export function windowsOf(points: readonly { time: number; aprPct: number }[], nowMs: number): FundingWindows {
  const nowS = nowMs / 1000;
  const avg = (hours: number, min: number) => {
    const xs = points.filter((p) => p.time > nowS - hours * 3600 && p.time <= nowS);
    return xs.length >= min ? xs.reduce((s, p) => s + p.aprPct / 100, 0) / xs.length : null;
  };
  const newest = points.length ? Math.max(...points.map((p) => p.time)) : null;
  const stale = newest === null || (nowS - newest) / 3600 > RULES.maxStalenessHours;
  return { h24: avg(24, 12), d3: avg(72, 36), d7: avg(168, 120), stale };
}

export function decideFunding(w: FundingWindows, inTrade: boolean, nowMs: number, enteredAtMs: number | null, lastEvaluableAtMs: number | null, liveApr: number | null): FundingAction {
  const evaluable = !w.stale && w.d7 !== null && w.h24 !== null;
  if (!inTrade) {
    if (w.stale || w.d7 === null) return { action: "stay_out", reason: "insufficient_data", windows: w };
    return w.d7 > RULES.entry7d ? { action: "enter", reason: "rules_met", windows: w } : { action: "stay_out", reason: "below_entry", windows: w };
  }
  if (w.h24 !== null && !w.stale && w.h24 < RULES.panic24h) return { action: "exit_now", reason: "panic", windows: w };
  if (!evaluable) {
    if (liveApr !== null && liveApr < RULES.panic24h) return { action: "exit_now", reason: "panic_live", windows: w };
    if (lastEvaluableAtMs !== null && nowMs - lastEvaluableAtMs > RULES.staleExitAfterHours * 3_600_000) return { action: "exit", reason: "no_data", windows: w };
    return { action: "hold", reason: "insufficient_data", windows: w };
  }
  if (w.d7! < RULES.exit7d) {
    const held = enteredAtMs === null ? 0 : (nowMs - enteredAtMs) / 3_600_000;
    return held >= RULES.minHoldHours ? { action: "exit", reason: "below_exit", windows: w } : { action: "hold", reason: "min_hold", windows: w };
  }
  return { action: "hold", reason: "rules_met", windows: w };
}

/** Phoenix funding windows now (cached 5 minutes by the market client), or null when Phoenix is unavailable. */
export async function fundingWindows(symbol: Symbol, nowMs: number): Promise<FundingWindows | null> {
  try {
    const f = await deps().funding(symbol, nowMs);
    return windowsOf(f.points, nowMs);
  } catch {
    return null;
  }
}

export const aprFromHourly = (rate1h: number) => rate1h * HOURS_PER_YEAR;
