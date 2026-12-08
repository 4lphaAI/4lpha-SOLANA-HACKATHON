// Market data shapes shared by the server routes and the client screens.
// Read-only data: nothing here signs, sends or moves funds.

export const MARKETS = ["SOL", "BTC", "ETH", "HYPE"] as const;
export type Market = (typeof MARKETS)[number];

export const TIMEFRAMES = ["1m", "5m", "15m", "1h", "4h", "1d", "1w"] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];

export function isMarket(value: string): value is Market {
  return (MARKETS as readonly string[]).includes(value);
}

export function isTimeframe(value: string): value is Timeframe {
  return (TIMEFRAMES as readonly string[]).includes(value);
}

/** A Phoenix symbol as typed in a URL or topic (checked against Phoenix's list before use). */
export function isSymbolLike(value: string): boolean {
  return /^[A-Za-z0-9]{1,16}$/.test(value);
}

/** One market in the Trade picker: Phoenix metadata plus its latest stats. */
export interface TradeMarket {
  readonly takerFeeBps?: number | null;
  readonly maxOrderFeeBps?: number | null;
  readonly symbol: string;
  readonly name: string;
  readonly logo: string | null;
  readonly maxLeverage: number;
  readonly lotDecimals: number;
  /** Phoenix tickSize: micro-USDC per base lot (the price step is this x 10^lotDecimals / 1e6 USD). */
  readonly tickSize?: number | null;
  readonly price: number;
  readonly change24hPct: number;
  readonly volume24hUsd: number;
  readonly openInterestUsd: number;
  readonly marketCapUsd: number | null;
  readonly fundingHourlyPct: number;
}

/** One candle; time in seconds since the Unix epoch (UTC). */
export interface Bar {
  readonly time: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
}

export interface Ticker {
  readonly symbol: string;
  readonly markPrice: number;
  readonly indexPrice: number;
  readonly prevDayMarkPrice: number;
  /** Percent change of the mark over 24 hours. */
  readonly change24hPct: number;
  readonly volume24hUsd: number;
  /** Open interest in USD, at the mark price. */
  readonly openInterestUsd: number;
  /** Funding rate for the current hour, in percent (Phoenix settles hourly). */
  readonly fundingHourlyPct: number;
  /** Data time from Phoenix, in milliseconds. */
  readonly timestampMs: number;
}

export interface BookLevel {
  readonly price: number;
  readonly size: number;
}

export interface OrderBook {
  readonly symbol: string;
  readonly bids: readonly BookLevel[];
  readonly asks: readonly BookLevel[];
  readonly mid: number | null;
}

export interface SpotSeries {
  readonly source: "coingecko";
  readonly poolAddress: string;
  readonly poolName: string;
  readonly bars: readonly Bar[];
}

/** Groups daily bars into weeks starting Monday 00:00 UTC. */
export function weekly(bars: readonly Bar[]): Bar[] {
  const out: Bar[] = [];
  for (const b of bars) {
    const day = Math.floor(b.time / 86400);
    const start = (day - ((day + 3) % 7)) * 86400; // 1970-01-01 was a Thursday
    const cur = out[out.length - 1];
    if (cur && cur.time === start) {
      out[out.length - 1] = { time: start, open: cur.open, high: Math.max(cur.high, b.high), low: Math.min(cur.low, b.low), close: b.close, volume: cur.volume + b.volume };
    } else {
      out.push({ ...b, time: start });
    }
  }
  return out;
}

export interface FundingPoint {
  /** Seconds since the Unix epoch. */
  readonly time: number;
  /** The hourly rate annualised (x 8760), in percent. */
  readonly aprPct: number;
}

export interface FundingResponse {
  readonly symbol: Market;
  readonly source: "phoenix";
  readonly points: readonly FundingPoint[];
  /** Average hourly funding over the window, annualised, in percent; null when the window has no data. */
  readonly apr3d: number | null;
  readonly apr7d: number | null;
  readonly apr30d: number | null;
}

export type SpotResponse = SpotSeries;

export interface CandlesResponse {
  readonly symbol: string;
  readonly timeframe: Timeframe;
  readonly source: "phoenix";
  readonly price: "mark";
  readonly bars: readonly Bar[];
  /** Spot candles from CoinGecko, when a key is configured and the market has a pool. */
  readonly spot: SpotSeries | null;
  /** Why spot is missing, when it is. */
  readonly spotMissing?: string;
}

export interface ApiEnvelope<T> {
  readonly data?: T;
  readonly error?: { readonly code: string; readonly message: string };
}
