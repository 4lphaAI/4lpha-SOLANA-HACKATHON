import { BUCKET_MS, HOUR_MS, REGIME_RULES } from './config.ts';
import type { IndicatorPoint } from './indicators.ts';

export type Regime = 'unknown' | 'range' | 'trend';
export type Mode = 'flat' | 'grid' | 'carry';

export function classify(points: readonly IndicatorPoint[]) {
  let regime: Regime = 'unknown';
  let pending: Regime | null = null;
  let count = 0;
  return points.map(point => {
    if (point.adx !== null && (point.end + HOUR_MS) % BUCKET_MS === 0) {
      const raw: Regime = point.adx < REGIME_RULES.rangeBelow ? 'range'
        : point.adx > REGIME_RULES.trendAbove ? 'trend' : regime;
      if (raw === regime) {
        pending = null;
        count = 0;
      } else {
        count = raw === pending ? count + 1 : 1;
        pending = raw;
        if (count === REGIME_RULES.confirmBars) {
          regime = raw;
          pending = null;
          count = 0;
        }
      }
    }
    return { ...point, regime };
  });
}

export interface ModeInputs {
  mode: Mode;
  regime: Regime;
  carryOk: boolean;
  carryExit: boolean;
  held: boolean;
  isBarEnd: boolean;
}

export function targetMode(input: ModeInputs): Mode | 'regime_unknown' {
  const { mode, regime } = input;
  if (regime === 'unknown') return 'regime_unknown';
  if (mode !== 'flat' && !input.isBarEnd) return mode;
  if (mode === 'carry') {
    if (input.carryExit) return 'flat';
    return regime === 'range' && input.held ? 'grid' : 'carry';
  }
  if (regime === 'range') return 'grid';
  return input.carryOk ? 'carry' : 'flat';
}
