// Live prices for the demo exchange: one shared snapshot for every demo session, read through the same cached Phoenix
// public API client the Trade screen uses (lib/market/phoenix.ts, 5 s ticker cache, 2 s order book cache, 429
// cooldown). Demo sessions never multiply calls to Phoenix: a tick reads the cache.
import { phoenixMarketMeta, phoenixOrderBook, phoenixTickersFor } from "../market/phoenix";
import { MARKETS, type Quote, type Quotes, type Symbol } from "./exchange";

const BOOK_DEPTH = 40;

export interface MarketReader {
  quotes(symbols: readonly Symbol[], withBooks: readonly Symbol[]): Promise<Quotes>;
}

/** Phoenix public data, cached. A market whose price is missing is left out (orders on it are refused). */
export const phoenixReader: MarketReader = {
  async quotes(symbols, withBooks) {
    const [tickers, meta] = await Promise.all([phoenixTickersFor(symbols.length ? symbols : MARKETS), phoenixMarketMeta().catch(() => [])]);
    const books = await Promise.all(withBooks.map((s) => phoenixOrderBook(s, BOOK_DEPTH).catch(() => null)));
    const out: Quotes = {};
    for (const t of tickers) {
      const sym = t.symbol as Symbol;
      const m = meta.find((x) => x.symbol === sym);
      const book = books.find((b) => b?.symbol === sym) ?? null;
      if (!(t.markPrice > 0)) continue;
      const q: Quote = {
        symbol: sym,
        mark: t.markPrice,
        index: Number.isFinite(t.indexPrice) && t.indexPrice > 0 ? t.indexPrice : t.markPrice,
        fundingRate1h: Number.isFinite(t.fundingHourlyPct) ? t.fundingHourlyPct / 100 : 0,
        maxLeverage: m && Number.isFinite(m.maxLeverage) && m.maxLeverage >= 1 ? m.maxLeverage : DEFAULT_MAX_LEVERAGE[sym],
        takerBps: m?.takerFeeBps != null && Number.isFinite(m.takerFeeBps) ? m.takerFeeBps : 5,
        lotDecimals: m && Number.isFinite(m.lotDecimals) ? m.lotDecimals : DEFAULT_LOT_DECIMALS[sym],
        ...(book ? { bids: book.bids, asks: book.asks } : {}),
        asOfMs: Number.isFinite(t.timestampMs) ? t.timestampMs : Date.now(),
      };
      out[sym] = q;
    }
    return out;
  },
};

/** Fallbacks when the market list is briefly unavailable (CLAUDE.md "Things that bite"). */
export const DEFAULT_MAX_LEVERAGE: Record<Symbol, number> = { SOL: 25, BTC: 40, ETH: 25, HYPE: 10 };
export const DEFAULT_LOT_DECIMALS: Record<Symbol, number> = { SOL: 2, BTC: 4, ETH: 3, HYPE: 1 };
