// Smart Switch's grid leg (docs/specs/regime-switch-worker.md section 4; regime-switch.md v0.3 section 4): 20 levels,
// half-width 12 x ATR clamped to 3 to 25 %, 1x, stops two steps outside, centred on the mark at leg start. Levels are
// cut to what the amount carries (one lot per order). The result is a normal Grid draft and plan: the Grid engine,
// signer checks and caps apply to it unchanged.
import { isDeepStrictEqual } from 'node:util';
import type { Market } from '../../domain/markets.ts';
import { MIN_AMOUNT_MICRO } from '../neutral-carry/config.ts';
import { planGridCustom, planGridPreset, ticksToUsd, type GridMarketFacts, type GridPlan, type GridPlanFailure } from '../grid/plan.ts';
import type { GridNormalizedDraft } from '../grid/validate.ts';
import { REGIME_RULES } from './config.ts';

export type LegGridFailure = GridPlanFailure | 'bad_atr' | 'equity_below_minimum' | 'rebuild_mismatch';

export interface LegGrid {
  readonly plan: GridPlan;
  readonly draft: GridNormalizedDraft;
  readonly halfWidthBps: number;
  readonly levelsPerSide: number;
}

export interface LegGridInput extends GridMarketFacts {
  readonly market: Market;
  /** The classifier's grid ATR (USD per token). */
  readonly gridAtr: number;
  /** Fresh mark, checked usable by the caller (plain decimal). */
  readonly markPrice: string;
  readonly amountMicro: bigint;
}

/** Half-width in bps: 12 x ATR / mark, clamped to 300 to 2,500 bps. */
export function legHalfWidthBps(gridAtr: number, mark: number): number | null {
  if (!Number.isFinite(gridAtr) || gridAtr < 0 || !Number.isFinite(mark) || mark <= 0) return null;
  const g = REGIME_RULES.grid;
  const raw = Math.round((g.halfWidthAtr * gridAtr / mark) * 10_000);
  return Math.min(g.maxHalfWidthShare * 10_000, Math.max(g.minHalfWidthShare * 10_000, raw));
}

export function legGrid(i: LegGridInput): { ok: true; leg: LegGrid } | { ok: false; reason: LegGridFailure } {
  if (i.amountMicro < MIN_AMOUNT_MICRO) return { ok: false, reason: 'equity_below_minimum' };
  const halfWidthBps = legHalfWidthBps(i.gridAtr, Number(i.markPrice));
  if (halfWidthBps === null) return { ok: false, reason: 'bad_atr' };
  const facts = { tickSize: i.tickSize, baseLotsDecimals: i.baseLotsDecimals };
  let last: GridPlanFailure = 'zero_lots';
  for (let n = REGIME_RULES.grid.levels / 2; n >= 1; n--) {
    const r = planGridPreset({ ...facts, markPrice: i.markPrice, leverage: REGIME_RULES.grid.notionalEquityMultiple,
      amountMicro: i.amountMicro, halfWidthBps, levelsPerSide: n });
    if (!r.ok) {
      last = r.reason;
      if (r.reason === 'zero_lots' || r.reason === 'step_too_small') continue;
      return { ok: false, reason: r.reason };
    }
    const p = r.plan;
    const draft: GridNormalizedDraft = {
      strategyId: 'grid', market: i.market, preset: null,
      range: { lowerPrice: ticksToUsd(p, p.lowerTicks), upperPrice: ticksToUsd(p, p.upperTicks), gridCount: p.gridCount },
      stops: { lowerPrice: ticksToUsd(p, p.stopLowerTicks), upperPrice: ticksToUsd(p, p.stopUpperTicks) },
      params: { leverage: p.leverage }, amountMicro: i.amountMicro.toString(),
    };
    // The worker and the signer rebuild the plan from the draft as a free range: it must come out identical.
    const again = planGridCustom({ ...facts, ...draft.range, ...draft.params, markPrice: i.markPrice, amountMicro: i.amountMicro,
      stopLowerPrice: draft.stops.lowerPrice, stopUpperPrice: draft.stops.upperPrice });
    if (!again.ok || !isDeepStrictEqual(again.plan, p)) return { ok: false, reason: 'rebuild_mismatch' };
    return { ok: true, leg: { plan: p, draft, halfWidthBps, levelsPerSide: n } };
  }
  return { ok: false, reason: last };
}

/** Short text for a leg grid that cannot start (shown as the agent's reason). */
export function legGridFailureText(reason: LegGridFailure): string {
  if (reason === 'equity_below_minimum') return 'Equity is below 10 USDC. Grid cannot start.';
  if (reason === 'zero_lots') return 'The amount is below one lot per order.';
  if (reason === 'bad_atr') return 'No usable ATR yet.';
  return 'The grid could not be built at this price.';
}
