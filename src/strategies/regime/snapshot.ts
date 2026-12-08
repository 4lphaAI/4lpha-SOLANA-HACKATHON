// Smart Switch "now" for the form and the review (docs/specs/regime-switch-worker.md section 3): the confirmed regime,
// ADX and ATR of the last closed 4h bucket, the 7-day funding average and the mode the rules would pick. Display only:
// no number from this module reaches a transaction (the worker decides with decideRegime).
import type { CandleBar, FundingPoint } from '../../venue/phoenix/types.ts';
import { decideFunding } from '../neutral-carry/funding-rules.ts';
import { closedWindow } from './candles.ts';
import { classify, type Mode, type Regime } from './classifier.ts';
import { BUCKET_MS, HOUR_MS, REGIME_RULES } from './config.ts';
import { carryEntryAllowed } from './decide.ts';
import { indicators } from './indicators.ts';

export interface RegimeNow {
  readonly regime: Regime | null;
  readonly adx: number | null;
  readonly atr: number | null;
  /** ATR of the bucket a grid started now would use (v0.3 section 4). */
  readonly gridAtr: number | null;
  /** Annualised 7-day Phoenix funding average as a fraction, or null when the history is too thin. */
  readonly fundingApr7d: number | null;
  readonly mode: Mode | null;
  readonly reason: string;
}

/** The 1h candle window to request for a snapshot at `nowMs`: exactly the classifier's replay window. */
export function candleWindow(nowMs: number): { fromMs: number; toMs: number } {
  const endMs = Math.floor(nowMs / BUCKET_MS) * BUCKET_MS;
  return { fromMs: endMs - REGIME_RULES.windowBuckets * BUCKET_MS - BUCKET_MS, toMs: nowMs };
}

const round = (x: number, d: number) => Number(x.toFixed(d));

export function regimeNow(candles: readonly CandleBar[], funding: readonly FundingPoint[], nowMs: number, liveApr: number | null): RegimeNow {
  const evaln = decideFunding(funding, nowMs, { inTrade: false, lastExitAtMs: null }, REGIME_RULES.funding, liveApr);
  const fundingApr7d = evaln.averages.d7.apr;
  let window = closedWindow(candles, nowMs);
  // In the first minutes after a 4h close the newest bucket is still settling: show the previous close.
  if (!window.ok && window.reason === 'settling') window = closedWindow(candles, nowMs - REGIME_RULES.settleMs);
  if (!window.ok) return { regime: null, adx: null, atr: null, gridAtr: null, fundingApr7d, mode: null, reason: 'Not enough Phoenix candles yet.' };
  const points = classify(indicators(window.buckets));
  const last = points.at(-1);
  if (!last || last.adx === null || last.atr === null) {
    return { regime: null, adx: null, atr: null, gridAtr: null, fundingApr7d, mode: null, reason: 'Not enough Phoenix candles yet.' };
  }
  const atClose = Math.floor(nowMs / HOUR_MS) * HOUR_MS === window.endMs;
  const gridAtr = atClose ? points.at(-2)?.atr ?? null : last.atr;
  const regime = last.regime;
  const carryOk = carryEntryAllowed(evaln, liveApr);
  const adx = round(last.adx, 2);
  let mode: Mode | null;
  let reason: string;
  if (regime === 'unknown') { mode = null; reason = 'Waiting for 3 confirming candles.'; }
  else if (regime === 'range') { mode = 'grid'; reason = `Range: ADX ${adx} below ${REGIME_RULES.trendAbove}.`; }
  else if (carryOk) { mode = 'carry'; reason = `Trend: ADX ${adx}, funding high enough.`; }
  else { mode = 'flat'; reason = `Trend: ADX ${adx}, funding too low.`; }
  return { regime, adx, atr: round(last.atr, 6), gridAtr, fundingApr7d, mode, reason };
}
