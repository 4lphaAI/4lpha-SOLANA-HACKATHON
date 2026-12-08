// Venue-neutral shapes the rest of the plane uses. Only src/venue/phoenix/ knows Rise SDK types; these do not.
// Prices and rates are plain decimal strings (never exponent notation); on-chain amounts are bigint base units.

export interface VenueMarket {
  readonly symbol: string;
  readonly status: string;
  /** One base lot is 10^-baseLotsDecimals whole tokens. */
  readonly baseLotsDecimals: number;
  /**
   * Price tick in quote lots per base lot (1 quote lot = 1 micro-USDC, gate G2): one tick is
   * tickSize x 10^baseLotsDecimals micro-USDC per whole token. Optional for older fixtures; Grid refuses without it.
   */
  readonly tickSize?: number;
  readonly takerFeeBps: number;
  readonly makerFeeBps: number;
  /** Maximum leverage of the first (smallest) tier. */
  readonly maxLeverage: number;
  readonly leverageTiers: readonly { maxSizeBaseLots: number; maxLeverage: number }[];
  readonly openInterestCapLots: bigint;
  readonly openInterestLots: bigint | null;
  /** True when Phoenix allows only isolated sub-accounts on this market (the agent runs in a cross account). */
  readonly isolatedOnly: boolean;
  /** Maintenance margin as a share of initial margin, in bps (5000 = 50 %). */
  readonly maintenanceBps: number;
}

export interface VenueMarketStats {
  readonly symbol: string;
  readonly markPrice: string;
  readonly oraclePrice: string;
  /** Decimal fraction per hour (Phoenix reports percent; converted here). */
  readonly fundingRate1h: string;
  /** Decimal fraction per year. */
  readonly fundingApr: string;
  readonly dayVolumeUsd: string;
  /** Open interest in whole base tokens. */
  readonly openInterestBase: string;
  readonly asOf: string;
}

export interface VenueCollateral {
  readonly assetIndex?: number;
  /** Phoenix's collateral symbol: SOL, cbBTC, wETH, wHYPE. */
  readonly symbol: string;
  readonly decimals: number;
  /** The perp market this collateral belongs to (SOL, BTC, ETH, HYPE); null for USDC. */
  readonly perpMarketSymbol: string | null;
  /** SPL mint; null for native SOL and for USDC as listed by the registry. */
  readonly mint: string | null;
  readonly isActive: boolean;
  /** The larger of Phoenix's min and max margin discount (the conservative one). */
  readonly marginDiscountBps: number;
  readonly maxPerTraderAtoms: bigint;
  readonly maxGlobalAtoms: bigint;
  readonly currGlobalAtoms: bigint;
}

export interface FundingPoint {
  /** Unix seconds, floored to the hour. */
  readonly t: number;
  /** Decimal fraction per hour. */
  readonly rate1h: string;
}

export interface OrderbookLevel {
  readonly price: string;
  readonly size: string;
}

export const CANDLE_MS = { '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000, '1d': 86_400_000 } as const;
export type CandleInterval = keyof typeof CANDLE_MS;

export interface CandleBar {
  t: string;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
}

export interface MarketTrade {
  t: string;
  price: string;
  size: string;
  side: null;
}

export interface VenueOrderbook {
  readonly symbol: string;
  readonly bids: readonly OrderbookLevel[];
  readonly asks: readonly OrderbookLevel[];
}

export interface TraderSpotBalance {
  readonly symbol: string;
  readonly atoms: bigint;
  readonly decimals: number;
}

export interface TraderPosition {
  readonly symbol: string;
  /** Signed base lots as Phoenix reports them (negative = short). */
  readonly baseLots: string;
  readonly entryPriceUsd: string | null;
}

export interface TraderMainAccount {
  /** Phoenix's quote collateral field, verbatim. Its unit is to be confirmed on a funded account (gate G2). */
  readonly quoteCollateralRaw: string;
  readonly spot: readonly TraderSpotBalance[];
  readonly positions: readonly TraderPosition[];
  readonly openOrders: number;
  readonly triggers: number;
}

export interface VenueTraderState {
  readonly authority: string;
  /** False when the wallet has no Phoenix trader account (portfolio 0). */
  readonly exists: boolean;
  /** Portfolio 0, sub-account 0 (ruling 7); null when it does not exist. */
  readonly main: TraderMainAccount | null;
}

/** Read-only access to Phoenix. Every method may throw VenueError; none moves money. */
export interface PhoenixReader {
  markets(): Promise<readonly VenueMarket[]>;
  marketStats(): Promise<readonly VenueMarketStats[]>;
  collateral(): Promise<readonly VenueCollateral[]>;
  fundingHistory(symbol: string, fromMs: number, toMs: number): Promise<readonly FundingPoint[]>;
  orderbook(symbol: string): Promise<VenueOrderbook>;
  candles(symbol: string, interval: CandleInterval, fromMs: number, toMs: number): Promise<CandleBar[]>;
  recentTrades(symbol: string, limit: number): Promise<MarketTrade[]>;
  traderState(authority: string): Promise<VenueTraderState>;
}

/** An upstream failure. Its message is for logs only and must never reach a response. */
export class VenueError extends Error {
  override readonly name = 'VenueError';
  readonly venue: string;
  readonly operation: string;
  constructor(venue: string, operation: string, cause?: unknown) {
    super(`${venue} ${operation} failed`, cause === undefined ? undefined : { cause });
    this.venue = venue;
    this.operation = operation;
  }
}
