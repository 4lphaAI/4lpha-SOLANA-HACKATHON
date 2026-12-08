// Market data for the HTTP API and the validator: cached venue reads composed into docs/API.md shapes.
import { HYPERLIQUID_COIN, MARKETS, type Market } from '../domain/markets.ts';
import { formatScaled, parseScaled, ratioToDecimal } from '../lib/decimal.ts';
import { TtlCache } from '../lib/ttl-cache.ts';
import type { HyperliquidFundingReader } from '../venue/hyperliquid/funding.ts';
import type { CandleBar, CandleInterval, FundingPoint, MarketTrade, PhoenixReader, VenueCollateral, VenueMarket, VenueMarketStats, VenueOrderbook } from '../venue/phoenix/types.ts';

const SNAPSHOT_TTL_MS = 20_000;
const FUNDING_TTL_MS = 5 * 60_000;
const HISTORY_TTL_MS = 60 * 60_000;
const HOUR_MS = 3_600_000;

export interface MarketSnapshot {
  readonly venueMarket: VenueMarket;
  readonly stats: VenueMarketStats;
  readonly collateral: VenueCollateral | undefined;
}

export interface MarketView {
  readonly symbol: Market;
  readonly markPrice: string;
  readonly fundingRate1h: string;
  readonly fundingApr: string;
  readonly dayVolumeUsd: string;
  readonly openInterestUsd: string;
  readonly maxLeverage: number;
  readonly collateral: {
    readonly accepted: boolean;
    readonly symbol: string | null;
    readonly marginDiscountBps: number | null;
    readonly perTraderCap: string | null;
    readonly globalRoom: string | null;
  };
  readonly asOf: string;
}

export type FundingSource = 'phoenix' | 'hyperliquid';
export type FundingInterval = '1h' | '1d';

export interface FundingSeriesPoint {
  readonly t: string;
  readonly rate: string;
  /** For interval=1d: hours with data that day (Phoenix history has gaps). */
  readonly hours?: number;
}

export interface MarketDataService {
  candles(market: Market, interval: CandleInterval, from: number, to: number): Promise<CandleBar[]>;
  orderbook(market: Market, depth: number): Promise<VenueOrderbook & { spreadBps: number | null; asOf: string }>;
  recentTrades(market: Market, limit: number): Promise<MarketTrade[]>;
  snapshots(): Promise<ReadonlyMap<Market, MarketSnapshot>>;
  marketViews(): Promise<MarketView[]>;
  /** Hourly points, ascending. Cached; the window is aligned to the hour. */
  fundingHistory(market: Market, source: FundingSource, fromMs: number, toMs: number): Promise<readonly FundingPoint[]>;
}

export function collateralFor(market: Market, list: readonly VenueCollateral[]): VenueCollateral | undefined {
  return list.find((c) => c.perpMarketSymbol === market);
}

export function toMarketView(market: Market, s: MarketSnapshot): MarketView {
  const mark = parseScaled(s.stats.markPrice, 8) ?? 0n;
  const oi = parseScaled(s.stats.openInterestBase, 8) ?? 0n;
  const c = s.collateral;
  const room = c ? (c.maxGlobalAtoms > c.currGlobalAtoms ? c.maxGlobalAtoms - c.currGlobalAtoms : 0n) : null;
  return {
    symbol: market,
    markPrice: s.stats.markPrice,
    fundingRate1h: s.stats.fundingRate1h,
    fundingApr: s.stats.fundingApr,
    dayVolumeUsd: ratioToDecimal(parseScaled(s.stats.dayVolumeUsd, 2) ?? 0n, 100n, 0),
    openInterestUsd: ratioToDecimal(mark * oi, 10n ** 16n, 0),
    maxLeverage: s.venueMarket.maxLeverage,
    collateral: c
      ? {
          accepted: c.isActive,
          symbol: c.symbol,
          marginDiscountBps: c.marginDiscountBps,
          perTraderCap: formatScaled(c.maxPerTraderAtoms, c.decimals),
          globalRoom: room === null ? null : formatScaled(room, c.decimals),
        }
      : { accepted: false, symbol: null, marginDiscountBps: null, perTraderCap: null, globalRoom: null },
    asOf: s.stats.asOf,
  };
}

/** Daily averages of hourly rates (UTC days), with the number of hours present. */
export function dailyAverages(points: readonly FundingPoint[]): FundingSeriesPoint[] {
  const days = new Map<number, { sum: number; n: number }>();
  for (const p of points) {
    const d = Math.floor(p.t / 86_400) * 86_400;
    const r = Number(p.rate1h);
    if (!Number.isFinite(r)) continue;
    const acc = days.get(d) ?? { sum: 0, n: 0 };
    acc.sum += r;
    acc.n += 1;
    days.set(d, acc);
  }
  return [...days.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([d, { sum, n }]) => ({ t: new Date(d * 1000).toISOString().replace('.000Z', 'Z'), rate: plainRate(sum / n), hours: n }));
}

export function hourlySeries(points: readonly FundingPoint[]): FundingSeriesPoint[] {
  return points.map((p) => ({ t: new Date(p.t * 1000).toISOString().replace('.000Z', 'Z'), rate: p.rate1h }));
}

function plainRate(r: number): string {
  let s = r.toFixed(12);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s === '-0' ? '0' : s;
}

export function createMarketDataService(
  phoenix: PhoenixReader,
  hyperliquid: HyperliquidFundingReader,
  cache: TtlCache = new TtlCache(),
): MarketDataService {
  const snapshots = () =>
    cache.get('snapshots', SNAPSHOT_TTL_MS, async () => {
      const [markets, stats, collateral] = await Promise.all([phoenix.markets(), phoenix.marketStats(), phoenix.collateral()]);
      const out = new Map<Market, MarketSnapshot>();
      for (const m of MARKETS) {
        const venueMarket = markets.find((x) => x.symbol === m);
        const st = stats.find((x) => x.symbol === m);
        if (!venueMarket || !st) continue;
        out.set(m, { venueMarket, stats: st, collateral: collateralFor(m, collateral) });
      }
      return out as ReadonlyMap<Market, MarketSnapshot>;
    });

  return {
    snapshots,
    candles(market, interval, from, to) {
      return cache.get(`candles:${market}:${interval}:${from}:${to}`, 5000, () => phoenix.candles(market, interval, from, to));
    },
    async orderbook(market, depth) {
      const book = await cache.get(`book:${market}`, 2000, async () => {
        const snapshot = await phoenix.orderbook(market);
        const bid = snapshot.bids[0];
        const ask = snapshot.asks[0];
        const spreadBps = bid && ask
          ? Number((20_000 * (Number(ask.price) - Number(bid.price)) / (Number(ask.price) + Number(bid.price))).toFixed(4))
          : null;
        return { ...snapshot, spreadBps, asOf: new Date().toISOString() };
      });
      return { ...book, bids: book.bids.slice(0, depth), asks: book.asks.slice(0, depth) };
    },
    recentTrades(market, limit) {
      return cache.get(`trades:${market}:${limit}`, 2000, () => phoenix.recentTrades(market, limit));
    },
    async marketViews() {
      const snaps = await snapshots();
      return MARKETS.flatMap((m) => {
        const s = snaps.get(m);
        return s ? [toMarketView(m, s)] : [];
      });
    },
    fundingHistory(market, source, fromMs, toMs) {
      const from = Math.floor(fromMs / HOUR_MS) * HOUR_MS;
      const to = Math.floor(toMs / HOUR_MS) * HOUR_MS;
      const ttl = to - from > 8 * 24 * HOUR_MS ? HISTORY_TTL_MS : FUNDING_TTL_MS;
      return cache.get(`funding:${source}:${market}:${from}:${to}`, ttl, () =>
        source === 'phoenix' ? phoenix.fundingHistory(market, from, to) : hyperliquid.fundingHistory(HYPERLIQUID_COIN[market], from, to),
      );
    },
  };
}
