import type { Market } from '../../domain/markets.ts';
import { MAX_PRICE_AGE_MS } from '../../strategies/neutral-carry/config.ts';
import { assertPricesUsable } from '../../strategies/validate.ts';
import type { FundingPoint, MarketTrade, PhoenixReader, VenueCollateral, VenueMarket, VenueMarketStats, VenueOrderbook } from '../phoenix/types.ts';
import { VenueError } from '../phoenix/types.ts';

export interface PaperFrame {
  readonly market: Market;
  readonly venueMarket: VenueMarket;
  readonly collateral: VenueCollateral;
  readonly stats: VenueMarketStats;
  readonly book: VenueOrderbook;
  readonly trades: readonly MarketTrade[];
  readonly funding: readonly FundingPoint[];
}

function integerInRange(value: number, min: number, max: number) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

export function validateFrame(frame: PaperFrame, at: number): void {
  const { market, venueMarket: m, collateral: c, stats, book } = frame;
  if (m.symbol !== market || book.symbol !== market || stats.symbol !== market || c.perpMarketSymbol !== market) {
    throw new Error('Mismatched paper observation');
  }
  if (!Number.isSafeInteger(at) || Date.parse(stats.asOf) - at > MAX_PRICE_AGE_MS) throw new Error('Invalid observation time');
  assertPricesUsable(frame, at);
  if (!Number.isFinite(m.makerFeeBps) || !Number.isFinite(m.takerFeeBps)) throw new Error('Invalid market fee');
  if (!integerInRange(m.baseLotsDecimals, 0, 18) || !integerInRange(c.decimals, m.baseLotsDecimals, 18)) {
    throw new Error('Invalid lot or collateral decimals');
  }
  if (!integerInRange(c.marginDiscountBps, 0, 10000) || !integerInRange(m.maintenanceBps, 0, 10000)) {
    throw new Error('Invalid margin factors');
  }
  const capacities = [c.maxPerTraderAtoms, c.maxGlobalAtoms, c.currGlobalAtoms, m.openInterestCapLots];
  if (m.openInterestLots !== null) capacities.push(m.openInterestLots);
  if (capacities.some(n => typeof n !== 'bigint' || n < 0n)) throw new Error('Invalid market capacity');
  if (!m.leverageTiers.length) throw new Error('Missing leverage tiers');
  let previous = -1;
  for (const tier of m.leverageTiers) {
    if (!Number.isSafeInteger(tier.maxLeverage) || tier.maxLeverage < 1 ||
        !Number.isSafeInteger(tier.maxSizeBaseLots) || tier.maxSizeBaseLots <= previous) throw new Error('Invalid leverage tier');
    previous = tier.maxSizeBaseLots;
  }
}

export async function readPaperFrame(reader: PhoenixReader, market: Market, nowMs: number): Promise<PaperFrame> {
  const [markets, registry, prices, book, trades, funding] = await Promise.all([
    reader.markets(), reader.collateral(), reader.marketStats(), reader.orderbook(market),
    reader.recentTrades(market, 100), reader.fundingHistory(market, nowMs - 7 * 86_400_000, nowMs).catch((error: unknown) => {
      if (!(error instanceof VenueError)) throw error;
      // The existing strategy can exit on missing history or a panic in the live rate.
      return [];
    }),
  ]);
  const venueMarket = markets.find(m => m.symbol === market);
  const collateral = registry.find(c => c.perpMarketSymbol === market);
  const stats = prices.find(s => s.symbol === market);
  if (!venueMarket || !collateral || !stats) throw new Error('Missing market, collateral or price data');
  return { market, venueMarket, collateral, stats, book, trades, funding };
}
