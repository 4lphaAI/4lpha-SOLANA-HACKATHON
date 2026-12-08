// Directional reading from 4h candles, computed by code (the LLM never sees raw prices or makes a call).
// Same regime rule as the Smart Switch backtest: ADX(14, 4h) below 20 is range, above 25 is trend.
// It describes the recent trend; it is not a forecast and its hit rate is unmeasured.

export type Bar = { t: string; o: string; h: string; l: string; c: string; v?: string };
export type Trend = "up" | "down" | "range" | "unclear" | "unknown";

export const MIN_BARS = 60;

export function ema(xs: number[], n: number): number[] {
  const k = 2 / (n + 1);
  const out: number[] = [];
  xs.forEach((x, i) => out.push(i === 0 ? x : x * k + out[i - 1]! * (1 - k)));
  return out;
}

/** Wilder's ADX. Returns NaN when there are too few bars. */
export function adx(bars: Array<{ h: number; l: number; c: number }>, n = 14): number {
  if (bars.length < 2 * n + 1) return NaN;
  const tr: number[] = [], pdm: number[] = [], ndm: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i]!, p = bars[i - 1]!;
    const up = b.h - p.h, dn = p.l - b.l;
    pdm.push(up > dn && up > 0 ? up : 0);
    ndm.push(dn > up && dn > 0 ? dn : 0);
    tr.push(Math.max(b.h - b.l, Math.abs(b.h - p.c), Math.abs(b.l - p.c)));
  }
  const smooth = (xs: number[]) => {
    const out: number[] = [];
    let s = xs.slice(0, n).reduce((a, b) => a + b, 0);
    out.push(s);
    for (let i = n; i < xs.length; i++) {
      s = s - s / n + xs[i]!;
      out.push(s);
    }
    return out;
  };
  const atr = smooth(tr), sp = smooth(pdm), sn = smooth(ndm);
  const dx = atr.map((a, i) => {
    const pdi = a ? (100 * sp[i]!) / a : 0, ndi = a ? (100 * sn[i]!) / a : 0;
    return pdi + ndi ? (100 * Math.abs(pdi - ndi)) / (pdi + ndi) : 0;
  });
  let v = dx.slice(0, n).reduce((a, b) => a + b, 0) / n;
  for (let i = n; i < dx.length; i++) v = (v * (n - 1) + dx[i]!) / n;
  return v;
}

export type TrendReading = { trend: Trend; adx: number | null; ema20: number | null; ema50: number | null; close: number | null; change7d: number | null; bars: number };

export function readTrend(raw: Bar[]): TrendReading {
  const bars = raw.map((b) => ({ h: Number(b.h), l: Number(b.l), c: Number(b.c) })).filter((b) => [b.h, b.l, b.c].every(Number.isFinite));
  if (bars.length < MIN_BARS) return { trend: "unknown", adx: null, ema20: null, ema50: null, close: null, change7d: null, bars: bars.length };
  const closes = bars.map((b) => b.c);
  const e20 = ema(closes, 20).at(-1)!, e50 = ema(closes, 50).at(-1)!, close = closes.at(-1)!;
  const a = adx(bars);
  const weekAgo = closes[closes.length - 1 - 42]; // 42 bars of 4h = 7 days
  const change7d = weekAgo ? close / weekAgo - 1 : null;
  let trend: Trend = "unclear";
  if (a < 20) trend = "range";
  else if (a > 25 && e20 > e50 && close > e50) trend = "up";
  else if (a > 25 && e20 < e50 && close < e50) trend = "down";
  return { trend, adx: a, ema20: e20, ema50: e50, close, change7d, bars: bars.length };
}
