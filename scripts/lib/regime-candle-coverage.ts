import type { Market } from '../../src/domain/markets.ts';
import { parseCandle } from '../../src/strategies/regime/candles.ts';
import { BUCKET_MS, HOUR_MS, REGIME_RULES } from '../../src/strategies/regime/config.ts';
import type { CandleBar } from '../../src/venue/phoenix/types.ts';

const LIST_LIMIT = 50;
const iso = (ms: number) => new Date(ms).toISOString();

function summarize(times: number[]) {
  times.sort((a, b) => a - b);
  return { count: times.length, openTimes: times.slice(0, LIST_LIMIT).map(iso) };
}

/** Measures the reader's filtered series. Counts are complete, lists show the first 50 UTC opens. */
export function coverage(market: Market, candles: readonly CandleBar[], nowMs: number) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isFinite(new Date(nowMs).getTime())) {
    throw new RangeError('Invalid probe clock');
  }
  const end = Math.floor((nowMs - REGIME_RULES.settleMs) / HOUR_MS) * HOUR_MS;
  const windowStart = end - REGIME_RULES.windowBuckets * BUCKET_MS;
  const seen = new Set<number>();
  const broken = new Set<number>();
  const duplicates = new Set<number>();
  const unaligned: number[] = [];
  const invalid: number[] = [];

  for (const candle of candles) {
    const open = Date.parse(candle.t);
    // An undatable row cannot be assigned to a UTC window or reported as an ISO open.
    if (!Number.isFinite(open)) throw new RangeError('Unreadable candle timestamp for ' + market);
    if (open + HOUR_MS > end) continue;
    const hour = Math.floor(open / HOUR_MS) * HOUR_MS;
    if (open !== hour) {
      broken.add(hour);
      if (open >= windowStart) unaligned.push(open);
    } else if (seen.has(hour)) {
      broken.add(hour);
      if (open >= windowStart) duplicates.add(hour);
    } else {
      seen.add(hour);
    }
    if (!parseCandle(candle)) {
      broken.add(hour);
      if (open >= windowStart) invalid.push(open);
    }
  }

  const missing: number[] = [];
  for (let hour = windowStart; hour < end; hour += HOUR_MS) {
    if (!seen.has(hour)) missing.push(hour);
  }
  let first = end;
  while (seen.has(first - HOUR_MS) && !broken.has(first - HOUR_MS)) first -= HOUR_MS;
  const runHours = (end - first) / HOUR_MS;
  // Only whole aligned 4h buckets fit the classifier, ending at the latest 4h boundary at or before H.
  const completeBuckets = Math.max(0, Math.floor(end / BUCKET_MS) - Math.ceil(first / BUCKET_MS));
  return {
    market, latestSettledClose: iso(end), runHours,
    firstOpen: runHours ? iso(first) : null, lastOpen: runHours ? iso(end - HOUR_MS) : null,
    completeBuckets, covers180: completeBuckets >= 180, covers240: completeBuckets >= 240,
    missing: summarize(missing), duplicates: summarize([...duplicates]),
    unaligned: summarize(unaligned), invalid: summarize(invalid),
  };
}
