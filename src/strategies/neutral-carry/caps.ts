// Cap checks for a Neutral Carry entry. FULL-CHAIN ITEM: unreviewed. Code enforces every cap; no LLM input.
// Phoenix: collateral above the per-trader or global capacity "carries no margin value", so check before
// swapping. 4lpha: a platform-wide cap per market and a share of Phoenix's remaining global room.
import type { Market } from '../../domain/markets.ts';
import { usdcForText } from '../../lib/decimal.ts';
import type { VenueCollateral, VenueMarket } from '../../venue/phoenix/types.ts';
import { MAX_AMOUNT_MICRO, MAX_SHARE_OF_GLOBAL_ROOM_BPS, MIN_AMOUNT_MICRO, PLATFORM_CAP_MICRO } from './config.ts';
import { maxDepositForSpotAtoms, type SizingPlan } from './sizing.ts';

export interface CapInputs {
  readonly market: Market;
  readonly plan: SizingPlan;
  readonly venueMarket: VenueMarket;
  /** The market's spot collateral from the live registry (matched by perpMarketSymbol), if listed. */
  readonly collateral: VenueCollateral | undefined;
  /** Balance of that collateral already in the owner's main account (0 when unknown, at validate). */
  readonly traderSpotAtoms: bigint;
  /** Deposits of active 4lpha agents in this market. */
  readonly platformUsedMicro: bigint;
}

export interface CapIssue {
  readonly field: 'amountMicro' | 'market';
  readonly rule: string;
  readonly message: string;
  readonly nearestValid?: string;
}

function hint(maxDeposit: bigint): { nearestValid: string } | Record<string, never> {
  const capped = maxDeposit > MAX_AMOUNT_MICRO ? MAX_AMOUNT_MICRO : maxDeposit;
  return capped >= MIN_AMOUNT_MICRO ? { nearestValid: capped.toString() } : {};
}

export interface RoomInputs {
  readonly venueMarket: VenueMarket;
  readonly collateral: VenueCollateral | undefined;
  /** Collateral the owner's main account holds now, in atoms. */
  readonly traderSpotAtoms: bigint;
}

/**
 * After entry: the lots the caps still allow the agent to add (rebalance `increaseRoomLots`). The same caps
 * as at entry: Phoenix per-trader and global collateral room (4lpha's share of it) and open interest. Zero,
 * not a guess, when the market or collateral is inactive or a figure is missing (fail closed). The 4lpha
 * per-market cap counts deposits, which an increase within the allocation does not change.
 */
export function increaseRoomLots(i: RoomInputs): bigint {
  const { venueMarket: m, collateral: c } = i;
  if (m.status !== 'active' || m.isolatedOnly || !c || !c.isActive || m.openInterestLots === null) return 0n;
  if (c.decimals < m.baseLotsDecimals) return 0n;
  const atomsPerLot = 10n ** BigInt(c.decimals - m.baseLotsDecimals);
  const perTraderLots = (c.maxPerTraderAtoms - i.traderSpotAtoms) / atomsPerLot;
  const room = c.maxGlobalAtoms > c.currGlobalAtoms ? c.maxGlobalAtoms - c.currGlobalAtoms : 0n;
  const roomShareLots = (room * BigInt(MAX_SHARE_OF_GLOBAL_ROOM_BPS)) / 10_000n / atomsPerLot;
  const oiLots = m.openInterestCapLots - m.openInterestLots;
  let lots = perTraderLots;
  if (roomShareLots < lots) lots = roomShareLots;
  if (oiLots < lots) lots = oiLots;
  return lots > 0n ? lots : 0n;
}

export function checkCaps(i: CapInputs): CapIssue[] {
  const issues: CapIssue[] = [];
  const { plan, collateral, venueMarket } = i;

  if (venueMarket.status !== 'active') {
    issues.push({ field: 'market', rule: 'market_inactive', message: `The ${i.market} market on Phoenix is not active right now.` });
  }
  if (venueMarket.isolatedOnly) {
    issues.push({ field: 'market', rule: 'market_isolated_only', message: `Phoenix allows only isolated accounts on ${i.market} right now.` });
  }
  if (!collateral || !collateral.isActive) {
    issues.push({ field: 'market', rule: 'collateral_unavailable', message: `Phoenix does not accept ${i.market} as collateral right now.` });
    return issues;
  }

  const perTraderLeft = collateral.maxPerTraderAtoms - i.traderSpotAtoms;
  if (plan.spotAtoms > perTraderLeft) {
    issues.push({
      field: 'amountMicro',
      rule: 'phoenix_trader_cap',
      message: `This amount would exceed Phoenix's ${collateral.symbol} limit per account.`,
      ...hint(maxDepositForSpotAtoms(perTraderLeft, plan.bufferBps, plan.priceMicro, collateral.decimals)),
    });
  }

  const room = collateral.maxGlobalAtoms > collateral.currGlobalAtoms ? collateral.maxGlobalAtoms - collateral.currGlobalAtoms : 0n;
  const roomShare = (room * BigInt(MAX_SHARE_OF_GLOBAL_ROOM_BPS)) / 10_000n;
  if (plan.spotAtoms > roomShare) {
    issues.push({
      field: 'amountMicro',
      rule: 'phoenix_global_room',
      message: `Phoenix's remaining ${collateral.symbol} collateral room is too small for this amount right now.`,
      ...hint(maxDepositForSpotAtoms(roomShare, plan.bufferBps, plan.priceMicro, collateral.decimals)),
    });
  }

  const platformLeft = PLATFORM_CAP_MICRO[i.market] - i.platformUsedMicro;
  if (plan.depositMicro > platformLeft) {
    issues.push({
      field: 'amountMicro',
      rule: 'platform_cap',
      message:
        platformLeft >= MIN_AMOUNT_MICRO
          ? `4lpha's limit for ${i.market} leaves room for ${usdcForText(platformLeft)} USDC right now.`
          : `4lpha's limit for ${i.market} is full right now.`,
      ...hint(platformLeft),
    });
  }

  if (venueMarket.openInterestLots === null) {
    // Fail closed: without the current open interest the cap cannot be checked.
    issues.push({ field: 'market', rule: 'open_interest_unknown', message: `Phoenix's open interest for ${i.market} is not available right now.` });
  } else if (plan.shortLots > venueMarket.openInterestCapLots - venueMarket.openInterestLots) {
    issues.push({ field: 'amountMicro', rule: 'phoenix_open_interest_cap', message: `Phoenix's open interest limit for ${i.market} is too close for this amount.` });
  }
  return issues;
}
