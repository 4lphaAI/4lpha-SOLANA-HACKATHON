import type { CANDLE_MS } from '../../venue/phoenix/types.ts';
import { BACKTEST_RULES } from '../neutral-carry/config.ts';

// BACKTEST: UTC hour and bucket sizes. The literal types track the reader contract.
export const HOUR_MS: typeof CANDLE_MS['1h'] = 3_600_000;
export const BUCKET_MS: typeof CANDLE_MS['4h'] = 14_400_000;
export const REGIME_RULES = {
  // BACKTEST: Wilder indicators, hysteresis and consecutive confirmations.
  period: 14, rangeBelow: 20, trendAbove: 25, confirmBars: 3,
  // BACKTEST: inputs for the Grid engine when accepting a start_grid step.
  grid: { levels: 20, halfWidthAtr: 12, minHalfWidthShare: 0.03, maxHalfWidthShare: 0.25,
    notionalEquityMultiple: 1, stopSteps: 2 },
  // BACKTEST: pinned independently of Neutral Carry's selected default.
  funding: BACKTEST_RULES,
  // PROPOSED: fixed replay window, publication delay and persistent panic entry guard.
  windowBuckets: 240, settleMs: 120_000, blockEntryDuringPanic: true,
} as const;
