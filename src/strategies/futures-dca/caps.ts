// Cap checks for a Futures DCA round (docs/specs/futures-dca.md section 8.3, condition W9). FULL-CHAIN ITEM. Code
// enforces every cap; no LLM input. Venue figures that are missing fail closed. Used by the validator for round 1 and
// by the worker before every open (with the round's C and other agents' usage only, R4).
import type { Market } from '../../domain/markets.ts';
import { usdcForText } from '../../lib/decimal.ts';
import type { VenueMarket } from '../../venue/phoenix/types.ts';
import { maintenanceMicro, tierMaxLeverage } from '../grid/caps.ts';
import { DCA_LEVERAGE_OPTIONS, DCA_PLATFORM_CAP_MICRO, MAX_AMOUNT_MICRO, MIN_AMOUNT_MICRO } from './config.ts';
import type { DcaRoundPlan } from './plan.ts';

export interface DcaCapInputs {
  readonly market: Market;
  readonly plan: DcaRoundPlan;
  readonly venueMarket: VenueMarket;
  /** Allocations of other active 4lpha agents in this market (this agent excluded). */
  readonly platformUsedMicro: bigint;
}

export interface DcaCapIssue {
  readonly field: 'amountMicro' | 'market' | 'params.leverage';
  readonly rule: string;
  readonly message: string;
  readonly nearestValid?: string;
}

export function checkDcaCaps(i: DcaCapInputs): DcaCapIssue[] {
  const issues: DcaCapIssue[] = [];
  const { plan, venueMarket: m } = i;
  if (m.status !== 'active') issues.push({ field: 'market', rule: 'market_inactive', message: `The ${i.market} market on Phoenix is not active right now.` });
  if (m.isolatedOnly) issues.push({ field: 'market', rule: 'market_isolated_only', message: `Phoenix allows only isolated accounts on ${i.market} right now.` });
  if (!DCA_LEVERAGE_OPTIONS.includes(plan.leverage) || plan.leverage > m.maxLeverage) {
    issues.push({ field: 'params.leverage', rule: 'leverage_cap', message: `Use 1x to ${Math.min(3, m.maxLeverage)}x on ${i.market}.`, nearestValid: '1' });
  }
  if (plan.capitalMicro < MIN_AMOUNT_MICRO || plan.capitalMicro > MAX_AMOUNT_MICRO) {
    issues.push({ field: 'amountMicro', rule: 'amount_bounds', message: `Use ${usdcForText(MIN_AMOUNT_MICRO)} to ${usdcForText(MAX_AMOUNT_MICRO)} USDC.` });
  }
  const left = DCA_PLATFORM_CAP_MICRO[i.market] - i.platformUsedMicro;
  if (plan.capitalMicro > left) {
    issues.push({
      field: 'amountMicro', rule: 'platform_cap',
      message: left >= MIN_AMOUNT_MICRO ? `4lpha's Futures DCA limit for ${i.market} leaves room for ${usdcForText(left)} USDC right now.`
        : `4lpha's Futures DCA limit for ${i.market} is full right now.`,
      ...(left >= MIN_AMOUNT_MICRO ? { nearestValid: left.toString() } : {}),
    });
  }
  if (m.openInterestLots === null) {
    issues.push({ field: 'market', rule: 'open_interest_unknown', message: `Phoenix's open interest for ${i.market} is not available right now.` });
  } else if (plan.maxRoundLots > m.openInterestCapLots - m.openInterestLots) {
    issues.push({ field: 'amountMicro', rule: 'phoenix_open_interest_cap', message: `Phoenix's open interest limit for ${i.market} is too close for this amount.` });
  }
  if (tierMaxLeverage(m, plan.maxRoundLots) === null) {
    issues.push({ field: 'amountMicro', rule: 'leverage_tier_unknown', message: `Phoenix's leverage limits for ${i.market} do not cover this size.` });
  }
  return issues;
}

/** The maintenance margin function the admission walk takes (spec 3.6): Phoenix's tier for the size, explicit notional. */
export function dcaMaintenance(m: VenueMarket): (lots: bigint, notionalMicro: bigint) => bigint | null {
  return (lots, notional) => {
    const tier = tierMaxLeverage(m, lots);
    return tier === null ? null : maintenanceMicro(m, notional, tier);
  };
}
