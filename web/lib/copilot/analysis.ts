// Trader-grade figures for the market brief, all computed by code from candles and funding points:
// multi-timeframe trend, volatility (ATR), reference levels (window highs and lows), funding averages
// by period, volume change, relative move against BTC. Descriptive statistics of the past; not forecasts.
import { readTrend, type Bar, type Trend } from "./trend";

export type NumBar = { t: number; h: number; l: number; c: number; v: number | null };

export const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const HOURS_PER_YEAR = 24 * 365;

/** Parsed, valid bars, oldest first. */
export function toBars(raw: Bar[] | undefined | null): NumBar[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((b) => ({ t: Date.parse(b.t), h: Number(b.h), l: Number(b.l), c: Number(b.c), v: b.v === undefined ? null : Number(b.v) }))
    .filter((b) => [b.t, b.h, b.l, b.c].every(Number.isFinite))
    .map((b) => ({ ...b, v: b.v !== null && Number.isFinite(b.v) ? b.v : null }))
    .sort((a, b) => a.t - b.t);
}

/** The bar spacing (median gap), or null with fewer than two bars. */
export function barMs(bars: NumBar[]): number | null {
  if (bars.length < 2) return null;
  const gaps = bars.slice(1).map((b, i) => b.t - bars[i]!.t).sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)]!;
}

/** Wilder's ATR, one value per bar from index n (the first is the mean of the first n true ranges). */
export function atrSeries(bars: Array<{ h: number; l: number; c: number }>, n = 14): number[] {
  if (bars.length < n + 1) return [];
  const tr: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i]!, p = bars[i - 1]!;
    tr.push(Math.max(b.h - b.l, Math.abs(b.h - p.c), Math.abs(b.l - p.c)));
  }
  const out: number[] = [];
  let a = tr.slice(0, n).reduce((s, x) => s + x, 0) / n;
  out.push(a);
  for (let i = n; i < tr.length; i++) {
    a = (a * (n - 1) + tr[i]!) / n;
    out.push(a);
  }
  return out;
}

export type VolState = "expanding" | "compressing" | "normal" | "unknown";
export type Volatility = { atrPct: number | null; avgAtrPct: number | null; avgDays: number | null; state: VolState };

/** Minimum history for the average (10 days of bars); the average uses up to 30 days. */
const VOL_MIN_DAYS = 10;
const VOL_MAX_DAYS = 30;

/**
 * ATR(14) as a share of the close, now and averaged over up to the last 30 days of bars.
 * Expanding: more than 15 % above that average; compressing: more than 15 % below.
 */
export function volatility(bars: NumBar[], n = 14): Volatility {
  const atr = atrSeries(bars, n);
  const step = barMs(bars);
  if (!atr.length || !step) return { atrPct: null, avgAtrPct: null, avgDays: null, state: "unknown" };
  // atr[i] belongs to bars[i + n].
  const pct = atr.map((a, i) => a / bars[i + n]!.c).filter(Number.isFinite);
  const now = pct.at(-1) ?? null;
  const perDay = DAY_MS / step;
  const window = pct.slice(-Math.round(VOL_MAX_DAYS * perDay));
  const days = window.length / perDay;
  if (now === null || days < VOL_MIN_DAYS) return { atrPct: now, avgAtrPct: null, avgDays: null, state: "unknown" };
  const avg = window.reduce((s, x) => s + x, 0) / window.length;
  const state: VolState = now > avg * 1.15 ? "expanding" : now < avg * 0.85 ? "compressing" : "normal";
  return { atrPct: now, avgAtrPct: avg, avgDays: Math.round(days), state };
}

export type Level = { high: number; low: number; fromHigh: number; fromLow: number };

/**
 * High and low over the last `windowMs` of bars (ending at the last bar's close) and the price's
 * distance to each, as fractions (-0.05 is 5 % below the high). Null when the bars do not cover the window.
 */
export function windowLevel(bars: NumBar[], windowMs: number, price: number): Level | null {
  const step = barMs(bars);
  if (!step || !Number.isFinite(price) || price <= 0) return null;
  const end = bars.at(-1)!.t + step;
  const start = end - windowMs;
  if (bars[0]!.t > start) return null;
  const inside = bars.filter((b) => b.t >= start);
  if (!inside.length) return null;
  const high = Math.max(...inside.map((b) => b.h));
  const low = Math.min(...inside.map((b) => b.l));
  return { high, low, fromHigh: price / high - 1, fromLow: price / low - 1 };
}

/** The finest series that covers the window. */
export function levelFrom(series: NumBar[][], windowMs: number, price: number): Level | null {
  for (const s of series) {
    const l = windowLevel(s, windowMs, price);
    if (l) return l;
  }
  return null;
}

/** Percent change of the close over the window (last close vs the last close at or before the window start). */
export function changeOver(bars: NumBar[], windowMs: number): number | null {
  const step = barMs(bars);
  if (!step) return null;
  const last = bars.at(-1)!;
  const start = last.t - windowMs;
  let base: NumBar | undefined;
  for (const b of bars) if (b.t <= start) base = b;
  return base && base.c > 0 ? last.c / base.c - 1 : null;
}

/** Sum of 1h volume over the last 24 bars vs the 24 before, as a fraction. Null without volume or history. */
export function volumeChange24h(bars1h: NumBar[]): number | null {
  if (barMs(bars1h) !== HOUR_MS || bars1h.length < 48) return null;
  const last = bars1h.slice(-48);
  if (last.some((b) => b.v === null)) return null;
  const prev = last.slice(0, 24).reduce((s, b) => s + b.v!, 0);
  const cur = last.slice(24).reduce((s, b) => s + b.v!, 0);
  return prev > 0 ? cur / prev - 1 : null;
}

export type FundingAverages = { avg24h: number | null; avg3d: number | null; avg7d: number | null };

/**
 * Average funding over 24 hours, 3 days and 7 days, as yearly fractions. Hourly points ("1h") or daily
 * points (anything else); each average needs at least 85 % of its points, else null.
 */
export function fundingAverages(points: Array<{ rate: string }> | undefined, interval: string | undefined): FundingAverages {
  const rates = (points ?? []).map((p) => Number(p.rate)).filter(Number.isFinite);
  const hourly = interval === "1h";
  const avg = (hours: number) => {
    const want = hourly ? hours : hours / 24;
    if (want < 1 || rates.length < Math.ceil(want * 0.85)) return null;
    const xs = rates.slice(-want);
    // Daily points are daily averages of the hourly rate.
    return (xs.reduce((s, x) => s + x, 0) / xs.length) * HOURS_PER_YEAR;
  };
  return { avg24h: hourly ? avg(24) : null, avg3d: avg(72), avg7d: avg(168) };
}

/** Who pays funding at this rate: positive means longs pay shorts. */
export function fundingPayer(rate: number | null): "longs pay shorts" | "shorts pay longs" | "no payment" | null {
  if (rate === null || !Number.isFinite(rate)) return null;
  return rate > 0 ? "longs pay shorts" : rate < 0 ? "shorts pay longs" : "no payment";
}

export type TfTrend = { tf: "1h" | "4h" | "1d"; trend: Trend; adx: number | null };

/** The Smart Switch trend rule (ADX 14, EMA 20 and 50) on each timeframe that has enough bars. */
export function multiTrend(series: Partial<Record<TfTrend["tf"], Bar[]>>): TfTrend[] {
  return (["1h", "4h", "1d"] as const).map((tf) => {
    const r = readTrend(series[tf] ?? []);
    return { tf, trend: r.trend, adx: r.adx !== null && Number.isFinite(r.adx) ? r.adx : null };
  });
}
