import type { CandleBar } from '../../venue/phoenix/types.ts';
import { BUCKET_MS, HOUR_MS, REGIME_RULES } from './config.ts';

export interface PriceBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface Bucket extends PriceBar {
  k: number;
  /** Open time of the last contributing hour, as in to4h. */
  end: number;
}

const decimal = /^\d+(?:\.\d+)?$/;
const price = (s: string) => decimal.test(s) ? Number(s) : NaN;

// CandleBar timestamps are canonical UTC ISO strings from mapCandle.
function timestamp(s: string): number {
  const ms = Date.parse(s);
  return Number.isFinite(ms) && new Date(ms).toISOString() === s ? ms : NaN;
}

function parsePrices(bar: CandleBar, t: number): PriceBar | null {
  const o = price(bar.o), h = price(bar.h), l = price(bar.l), c = price(bar.c);
  if (![t, o, h, l, c].every(Number.isFinite) || l <= 0 || l > Math.min(o, c) || h < Math.max(o, c)) return null;
  return { t, o, h, l, c };
}

export function parseCandle(bar: CandleBar): PriceBar | null {
  return parsePrices(bar, timestamp(bar.t));
}

// Agreement core: the historical script includes partial boundary buckets here.
export function aggregate4h(bars: readonly PriceBar[]): Bucket[] {
  const out: Bucket[] = [];
  for (const bar of bars) {
    const k = Math.floor(bar.t / BUCKET_MS);
    const last = out.at(-1);
    if (last && last.k === k) {
      last.h = Math.max(last.h, bar.h);
      last.l = Math.min(last.l, bar.l);
      last.end = bar.t;
      last.c = bar.c;
    } else {
      out.push({ ...bar, k, end: bar.t });
    }
  }
  return out;
}

export type CandleReason = 'invalid_clock' | 'settling' | 'invalid_candle' | 'unaligned_candle'
  | 'candle_gap' | 'short_history' | 'missing_close';

type CandleFailure = { ok: false; reason: CandleReason };

function hourlyRun(candles: readonly CandleBar[], startMs: number, endMs: number):
  { ok: true; rows: PriceBar[] } | CandleFailure {
  const rows: PriceBar[] = [];
  for (const candle of candles) {
    const t = timestamp(candle.t);
    if (!Number.isFinite(t)) return { ok: false, reason: 'invalid_candle' };
    if (t < startMs || t >= endMs) continue;
    if (t % HOUR_MS !== 0) return { ok: false, reason: 'unaligned_candle' };
    const bar = parsePrices(candle, t);
    if (!bar) return { ok: false, reason: 'invalid_candle' };
    const previous = rows.at(-1);
    if (previous && bar.t !== previous.t + HOUR_MS) return { ok: false, reason: 'candle_gap' };
    rows.push(bar);
  }
  if (rows.at(-1)?.t !== endMs - HOUR_MS) return { ok: false, reason: 'missing_close' };
  if (rows[0]?.t !== startMs) return { ok: false, reason: 'short_history' };
  return { ok: true, rows };
}

export function closedWindow(candles: readonly CandleBar[], nowMs: number):
  { ok: true; buckets: Bucket[]; endMs: number } | CandleFailure {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return { ok: false, reason: 'invalid_clock' };
  const endMs = Math.floor(nowMs / BUCKET_MS) * BUCKET_MS;
  if (nowMs - endMs < REGIME_RULES.settleMs) return { ok: false, reason: 'settling' };
  const run = hourlyRun(candles, endMs - REGIME_RULES.windowBuckets * BUCKET_MS, endMs);
  return run.ok ? { ok: true, buckets: aggregate4h(run.rows), endMs } : run;
}

/** Join the latest complete bucket's last hour to the settled entry hour, including both. */
export function hourlyGridCentre(candles: readonly CandleBar[], bucketEndMs: number, hourEndMs: number):
  { ok: true; close: number } | CandleFailure {
  const run = hourlyRun(candles, bucketEndMs - HOUR_MS, hourEndMs);
  return run.ok ? { ok: true, close: run.rows.at(-1)!.c } : run;
}
