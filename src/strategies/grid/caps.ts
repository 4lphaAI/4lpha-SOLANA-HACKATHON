// Cap checks for a Grid start (docs/specs/grid.md section 4). FULL-CHAIN ITEM: under review. Code enforces
// every cap; no LLM input. Venue figures that are missing fail closed.
import type { Market } from '../../domain/markets.ts';
import { usdcForText } from '../../lib/decimal.ts';
import type { VenueMarket } from '../../venue/phoenix/types.ts';
import { MIN_AMOUNT_MICRO } from '../neutral-carry/config.ts';
import {
  GRID_PLATFORM_CAP_MICRO,
  LIQ_SAFETY,
  MAX_GRID_COUNT,
  MAX_INITIAL_MARGIN_SHARE_BPS,
  MAX_UPPER_OF_MARK_BPS,
  MIN_GRID_COUNT,
  MIN_LOWER_OF_MARK_BPS,
  PHOENIX_MAX_RESTING_PER_SIDE,
} from './config.ts';

/**
 * The executor refuses a short's stop more than +100 % above the mark; the upper stop must stay below 1.9 x the
 * mark at validation so the backstop can always be placed (audit 6). Long stops have no lower bound there.
 */
export const MAX_UPPER_STOP_OF_MARK_BPS = 19_000n;
import { notionalMicro, type GridPlan } from './plan.ts';

export interface GridCapInputs {
  readonly market: Market;
  readonly plan: GridPlan;
  readonly venueMarket: VenueMarket;
  /** Allocations of active 4lpha Grid agents in this market. */
  readonly platformUsedMicro: bigint;
}

export interface GridCapIssue {
  readonly field: 'amountMicro' | 'market' | 'range' | 'stops' | 'params.leverage';
  readonly rule: string;
  readonly message: string;
  readonly nearestValid?: string;
}

/** The maximum leverage Phoenix allows for a position of `lots`; null when no tier covers it (fail closed). */
export function tierMaxLeverage(m: VenueMarket, lots: bigint): number | null {
  for (const t of m.leverageTiers) {
    if (Number.isSafeInteger(t.maxSizeBaseLots) && lots <= BigInt(t.maxSizeBaseLots) && t.maxLeverage > 0) return t.maxLeverage;
  }
  return null;
}

const levX100 = (lev: number): bigint => BigInt(Math.round(lev * 100));

/** Maintenance margin in micro-USDC for a notional, rounded up: notional x maintenanceBps / 10000 / leverage. */
export function maintenanceMicro(m: VenueMarket, notional: bigint, tierLeverage: number): bigint {
  const den = 10_000n * levX100(tierLeverage);
  return (notional * BigInt(m.maintenanceBps) * 100n + den - 1n) / den;
}

export function checkGridCaps(i: GridCapInputs): GridCapIssue[] {
  const issues: GridCapIssue[] = [];
  const { plan, venueMarket: m } = i;

  if (m.status !== 'active') {
    issues.push({ field: 'market', rule: 'market_inactive', message: `The ${i.market} market on Phoenix is not active right now.` });
  }
  if (m.isolatedOnly) {
    issues.push({ field: 'market', rule: 'market_isolated_only', message: `Phoenix allows only isolated accounts on ${i.market} right now.` });
  }
  // After a run through one side, every order rests on the other side: the grid count must fit Phoenix's per-side limit.
  if (plan.gridCount < MIN_GRID_COUNT || plan.gridCount > MAX_GRID_COUNT || plan.gridCount > PHOENIX_MAX_RESTING_PER_SIDE) {
    issues.push({ field: 'range', rule: 'grid_count', message: `Use between ${MIN_GRID_COUNT} and ${MAX_GRID_COUNT} grids.` });
  }
  const lowerMicro = plan.lowerTicks * plan.tickMicro;
  const upperMicro = plan.upperTicks * plan.tickMicro;
  if (lowerMicro * 10_000n < plan.markMicro * MIN_LOWER_OF_MARK_BPS || upperMicro * 10_000n > plan.markMicro * MAX_UPPER_OF_MARK_BPS) {
    issues.push({ field: 'range', rule: 'range_too_wide', message: 'The range must sit between half and twice the current price.' });
  }

  const platformLeft = GRID_PLATFORM_CAP_MICRO[i.market] - i.platformUsedMicro;
  if (plan.amountMicro > platformLeft) {
    issues.push({
      field: 'amountMicro',
      rule: 'platform_cap',
      message:
        platformLeft >= MIN_AMOUNT_MICRO
          ? `4lpha's Grid limit for ${i.market} leaves room for ${usdcForText(platformLeft)} USDC right now.`
          : `4lpha's Grid limit for ${i.market} is full right now.`,
      ...(platformLeft >= MIN_AMOUNT_MICRO ? { nearestValid: platformLeft.toString() } : {}),
    });
  }

  if (m.openInterestLots === null) {
    issues.push({ field: 'market', rule: 'open_interest_unknown', message: `Phoenix's open interest for ${i.market} is not available right now.` });
  } else if (plan.maxPositionLots > m.openInterestCapLots - m.openInterestLots) {
    issues.push({ field: 'amountMicro', rule: 'phoenix_open_interest_cap', message: `Phoenix's open interest limit for ${i.market} is too close for this amount.` });
  }

  // Margin. Phoenix reserves max(bid side, ask side) x the limit-order risk factor (100 %); counting every order
  // at the upper edge is conservative.
  const allOrderLots = BigInt(plan.gridCount) * plan.lotsPerLevel;
  const tierLev = tierMaxLeverage(m, allOrderLots);
  if (tierLev === null) {
    issues.push({ field: 'amountMicro', rule: 'leverage_tier_unknown', message: `Phoenix's leverage limits for ${i.market} do not cover this size.` });
    return issues;
  }
  const initialMicro = (notionalMicro(plan, allOrderLots, plan.upperTicks) * 100n + levX100(tierLev) - 1n) / levX100(tierLev);
  if (initialMicro * 10_000n > plan.amountMicro * MAX_INITIAL_MARGIN_SHARE_BPS) {
    issues.push({ field: 'params.leverage', rule: 'margin_too_high', message: 'The orders would use too much of your margin.' });
  }

  // Liquidation stays well beyond the stops: after the worst walk, equity covers LIQ_SAFETY x maintenance of the
  // larger of the full long at the lower stop and the full short at the upper stop.
  const longAtStop = notionalMicro(plan, plan.maxLongLots, plan.stopLowerTicks);
  const shortAtStop = notionalMicro(plan, plan.maxShortLots, plan.stopUpperTicks);
  const maint = maintenanceMicro(m, longAtStop > shortAtStop ? longAtStop : shortAtStop, tierLev);
  const left = plan.amountMicro - plan.worstLossMicro;
  if (left <= 0n || left < LIQ_SAFETY * maint) {
    issues.push({ field: 'stops', rule: 'liquidation_too_close', message: 'A run to a stop would bring the account too close to liquidation. Move the stops closer to the range.' });
  }
  // The equity stop fires at amount - 3/2 x worst loss: that floor must stay above zero (audit 6).
  if ((plan.worstLossMicro * 3n) / 2n >= plan.amountMicro) {
    issues.push({ field: 'stops', rule: 'stops_too_far', message: 'The stops are so far from the range that the loss at a stop would be most of the amount. Move them closer.' });
  }
  if (plan.stopUpperTicks * plan.tickMicro * 10_000n > plan.markMicro * MAX_UPPER_STOP_OF_MARK_BPS) {
    issues.push({ field: 'stops', rule: 'upper_stop_too_far', message: 'The upper stop must be below 1.9 times the current price.' });
  }
  return issues;
}
