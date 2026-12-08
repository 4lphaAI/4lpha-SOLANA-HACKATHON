// PhoenixReader backed by the Rise SDK's public HTTP routes. Read-only: no wallet, no auth, no websocket.
import { createPhoenixClient, type PhoenixClient } from '@ellipsis-labs/rise';
import {
  mapCandle,
  mapTrade,
  mapCollateral,
  mapFundingHistory,
  mapMarket,
  mapMarketStats,
  mapOrderbook,
  mapTraderState,
  mergeFundingPoints,
} from './map.ts';
import { type CandleBar, type FundingPoint, type PhoenixReader, VenueError } from './types.ts';

const HOUR_MS = 3_600_000;
const FUNDING_PAGE_HOURS = 1000; // the API's page limit
const MAX_FUNDING_PAGES = 12;
const PUBLIC_RPC = 'https://api.mainnet-beta.solana.com';

export interface RiseReaderOptions {
  readonly apiUrl: string;
  /** Solana RPC. Public reads do not need it; instruction builders do (some check accounts on-chain). */
  readonly rpcUrl?: string;
  /** Per-attempt timeout in ms. */
  readonly timeoutMs?: number;
}

/** Creates the SDK client the plane uses for reads. Never streams; RPC is not needed for public reads. */
export function createReadClient(opts: RiseReaderOptions): PhoenixClient {
  return createPhoenixClient({
    apiUrl: opts.apiUrl,
    // Always explicit, so the SDK never picks up SOLANA_RPC_URL from the environment on its own.
    rpcUrl: opts.rpcUrl ?? PUBLIC_RPC,
    ws: false,
    timeout: opts.timeoutMs ?? 8000,
    exchangeMetadata: { stream: false, priority: 'api' },
  });
}

async function call<T>(operation: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw new VenueError('phoenix', operation, err);
  }
}

export function createRisePhoenixReader(opts: RiseReaderOptions, client: PhoenixClient = createReadClient(opts)): PhoenixReader {
  return {
    markets: () => call('markets', async () => (await client.api.markets().getMarkets()).map(mapMarket)),
    marketStats: () =>
      call('marketStats', async () => (await client.api.markets().getLatestMarketsStats()).markets.map(mapMarketStats)),
    collateral: () => call('collateral', async () => mapCollateral(await client.api.collateral().getAssets())),
    fundingHistory: (symbol, fromMs, toMs) =>
      call('fundingHistory', async () => {
        const pages: FundingPoint[][] = [];
        let start = fromMs;
        for (let i = 0; i < MAX_FUNDING_PAGES && start < toMs; i++) {
          const end = Math.min(toMs, start + FUNDING_PAGE_HOURS * HOUR_MS);
          const res = await client.api.funding().getFundingRateHistory(symbol, { startTime: start, endTime: end, limit: FUNDING_PAGE_HOURS });
          pages.push(mapFundingHistory(res));
          start = end;
        }
        const fromS = Math.floor(fromMs / 1000);
        const toS = Math.floor(toMs / 1000);
        return mergeFundingPoints(pages).filter((p) => p.t >= fromS - 3600 && p.t <= toS);
      }),
    orderbook: (symbol) => call('orderbook', async () => {
      const book = await client.api.orderbook().getOrderbook(symbol);
      if (book.symbol !== symbol) throw new Error('Unexpected market');
      return mapOrderbook(book);
    }),
    candles: (symbol, interval, fromMs, toMs) => call('candles', async () => {
      const api = client.api.candles();
      let page = await api.getCandlesV2(symbol, { timeframe: interval, from: fromMs, to: toMs, limit: 1000, includePartial: true });
      const bars = new Map<number, CandleBar>();
      const cursors = new Set<string>();
      for (;;) {
        if (page.symbol !== symbol || page.timeframe !== interval) throw new Error('Unexpected candle series');
        for (const bar of page.bars) {
          if (bar.time >= fromMs && bar.time < toMs && !bar.externalSource) bars.set(bar.time, mapCandle(bar));
        }
        if (!page.page.hasMore) break;
        const cursor = page.page.nextCursor;
        if (!cursor || cursors.has(cursor) || cursors.size >= 10) throw new Error('Invalid candle pagination');
        cursors.add(cursor);
        page = await api.getCandlesV2(symbol, { cursor });
      }
      return [...bars.entries()].sort(([a], [b]) => a - b).map(([, bar]) => bar);
    }),
    recentTrades: (symbol, limit) => call('recentTrades', async () => {
      const res = await client.api.trades().getMarketFills(symbol, { limit });
      return res.data.sort((a, b) => b.timestamp - a.timestamp).slice(0, limit).map((fill) => mapTrade(fill, symbol));
    }),
    traderState: (authority) =>
      call('traderState', async () => mapTraderState(await client.api.traders().getTraderStateSnapshot(authority, { traderPdaIndex: 0 }))),
  };
}
