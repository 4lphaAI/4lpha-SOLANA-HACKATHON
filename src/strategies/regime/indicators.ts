import type { Bucket } from './candles.ts';
import { REGIME_RULES } from './config.ts';

export interface IndicatorPoint {
  k: number;
  atr: number | null;
  adx: number | null;
  end: number;
}

// Keep the arithmetic order of grid-regime-backtest.mjs lines 90 to 107.
export function indicators(buckets: readonly Bucket[]): IndicatorPoint[] {
  const n = REGIME_RULES.period;
  let atr = 0, pdm = 0, ndm = 0, dxSum = 0;
  let adx: number | null = null;
  const points: IndicatorPoint[] = [];
  let previous: Bucket | undefined;
  for (const [i, bar] of buckets.entries()) {
    if (previous) {
      const tr = Math.max(bar.h - bar.l, Math.abs(bar.h - previous.c), Math.abs(bar.l - previous.c));
      const up = bar.h - previous.h, down = previous.l - bar.l;
      const pd = up > down && up > 0 ? up : 0;
      const nd = down > up && down > 0 ? down : 0;
      if (i <= n) {
        atr += tr / n;
        pdm += pd / n;
        ndm += nd / n;
      } else {
        atr = (atr * (n - 1) + tr) / n;
        pdm = (pdm * (n - 1) + pd) / n;
        ndm = (ndm * (n - 1) + nd) / n;
      }
      if (i >= n) {
        const pdi = 100 * pdm / atr, ndi = 100 * ndm / atr;
        const dx = pdi + ndi ? 100 * Math.abs(pdi - ndi) / (pdi + ndi) : 0;
        if (adx === null) {
          dxSum += dx;
          if (i === 2 * n - 1) adx = dxSum / n;
        } else {
          adx = (adx * (n - 1) + dx) / n;
        }
      }
    }
    points.push({ k: bar.k, end: bar.end, atr: previous ? atr : null, adx });
    previous = bar;
  }
  return points;
}
