// Server-side reader for Phoenix's public perp API (no key). Read-only.
import type { Bar, BookLevel, FundingResponse, Market, OrderBook, Ticker, Timeframe, TradeMarket } from "./types";
import { MARKETS, weekly } from "./types";
import { cached } from "./cache";
import { assertPhoenixReady, notePhoenixRateLimit } from "./phoenix-cooldown";

const PHOENIX_API = "https://perp-api.phoenix.trade";
const TIMEOUT_MS = 8000;

// After a 429, no call to Phoenix until Retry-After has passed; meanwhile cached() serves the last good value.
function getJson(path: string, ttlSeconds: number, key: string = path): Promise<unknown> {
  return cached("phoenix:" + key, ttlSeconds * 1000, 10 * 60 * 1000, async () => {
    const name = path.split("?")[0];
    assertPhoenixReady(name);
    const res = await fetch(PHOENIX_API + path, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: "no-store",
    });
    if (res.status === 429) {
      notePhoenixRateLimit(res.headers.get("retry-after"));
      throw new Error("Phoenix answered 429 for " + name);
    }
    if (!res.ok) throw new Error("Phoenix answered " + res.status + " for " + name);
    const body: unknown = await res.json();
    // Phoenix may report a rate limit in the body.
    if (typeof body === "object" && body !== null && !Array.isArray(body) && "error" in body) {
      const error = String((body as { error: unknown }).error);
      if (error === "rate_limited") notePhoenixRateLimit(null);
      throw new Error("Phoenix error for " + name + ": " + error);
    }
    return body;
  });
}

function num(value: unknown): number {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : NaN;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

const LIMIT: Record<Timeframe, number> = { "1m": 300, "5m": 300, "15m": 300, "1h": 300, "4h": 300, "1d": 300, "1w": 700 };

const STEP_MS: Record<Exclude<Timeframe, "1w">, number> = { "1m": 60000, "5m": 300000, "15m": 900000, "1h": 3600000, "4h": 14400000, "1d": 86400000 };

/** Mark-price candles, oldest first. */
export async function phoenixCandles(symbol: string, timeframe: Timeframe): Promise<Bar[]> {
  if (timeframe === "1w") return weekly(await phoenixCandlesRaw(symbol, "1d", LIMIT["1w"]));
  return phoenixCandlesRaw(symbol, timeframe, LIMIT[timeframe]);
}

async function phoenixCandlesRaw(symbol: string, timeframe: Exclude<Timeframe, "1w">, limit: number): Promise<Bar[]> {
  // candles_v2 takes an exact window and includes the bar that is still open.
  // The window end is rounded up to the next minute so polling clients share one cache key.
  const step = STEP_MS[timeframe];
  const to = Math.ceil((Date.now() + 1) / 60000) * 60000;
  const body = record(await getJson(
    "/v1/candles_v2/" + symbol + "?timeframe=" + timeframe + "&from=" + (to - limit * step) + "&to=" + to + "&limit=" + limit,
    timeframe === "1m" ? 5 : timeframe === "1d" ? 30 : 15,
    // Keyed without the window so the last good bars survive a 429 across a minute boundary.
    "/v1/candles_v2/" + symbol + ":" + timeframe + ":" + limit,
  ));
  const raw = body.bars;
  if (!Array.isArray(raw)) throw new Error("Phoenix candles: unexpected payload");
  const bars: Bar[] = [];
  for (const item of raw) {
    const r = record(item);
    const bar: Bar = {
      time: Math.floor(num(r.time) / 1000),
      open: num(r.markOpen ?? r.open),
      high: num(r.markHigh ?? r.high),
      low: num(r.markLow ?? r.low),
      close: num(r.markClose ?? r.close),
      volume: num(r.volume),
    };
    if ([bar.time, bar.open, bar.high, bar.low, bar.close].every(Number.isFinite)) {
      bars.push({ ...bar, volume: Number.isFinite(bar.volume) ? bar.volume : 0 });
    }
  }
  bars.sort((a, b) => a.time - b.time);
  return bars.filter((b, i) => i === 0 || b.time !== bars[i - 1]?.time);
}

async function statsList(): Promise<unknown[]> {
  const raw = record(await getJson("/v1/markets/stats/latest", 5));
  return Array.isArray(raw.markets) ? raw.markets : [];
}

/** Latest stats for the four markets 4lpha's agents trade. */
export async function phoenixTickers(): Promise<Ticker[]> {
  return phoenixTickersFor(MARKETS);
}

/** Latest stats for the given symbols, in that order (unknown symbols are skipped). */
export async function phoenixTickersFor(symbols: readonly string[]): Promise<Ticker[]> {
  const list = await statsList();
  const out: Ticker[] = [];
  for (const symbol of symbols) {
    const r = record(list.find((m) => record(m).symbol === symbol));
    const mark = num(r.mark_price);
    const prev = num(r.prev_day_mark_price);
    if (!Number.isFinite(mark)) continue;
    out.push({
      symbol,
      markPrice: mark,
      indexPrice: num(r.oracle_price),
      prevDayMarkPrice: prev,
      change24hPct: Number.isFinite(prev) && prev > 0 ? ((mark - prev) / prev) * 100 : 0,
      volume24hUsd: num(r.day_volume_usd),
      openInterestUsd: num(r.open_interest) * mark,
      fundingHourlyPct: num(r.current_funding_rate),
      timestampMs: num(r.timestamp_ms),
    });
  }
  return out;
}

function levels(value: unknown, depth: number): BookLevel[] {
  if (!Array.isArray(value)) return [];
  const out: BookLevel[] = [];
  for (const row of value) {
    if (!Array.isArray(row)) continue;
    const price = num(row[0]);
    const size = num(row[1]);
    if (Number.isFinite(price) && Number.isFinite(size)) out.push({ price, size });
    if (out.length >= depth) break;
  }
  return out;
}

/** Top of the order book: bids high to low, asks low to high. */
export async function phoenixOrderBook(symbol: string, depth: number): Promise<OrderBook> {
  const r = record(await getJson("/v1/view/orderbook/" + symbol, 2));
  const mid = num(r.mid);
  return {
    symbol,
    bids: levels(r.bids, depth).sort((a, b) => b.price - a.price),
    asks: levels(r.asks, depth).sort((a, b) => a.price - b.price),
    mid: Number.isFinite(mid) ? mid : null,
  };
}

const HOURS_PER_YEAR = 8760;

/** Hourly funding over the last 30 days, annualised, with 3, 7 and 30 day averages. */
export async function phoenixFunding(symbol: Market, nowMs: number): Promise<FundingResponse> {
  const end = Math.floor(nowMs / 300000) * 300000;
  const start = end - 30 * 86400000;
  const raw = record(await getJson("/v1/funding/" + symbol + "/rates?startTime=" + start + "&endTime=" + end + "&limit=1000", 300,
    // Keyed without the window so the last good rates survive a 429 when the window moves.
    "/v1/funding/" + symbol + "/rates:30d"));
  const rates = Array.isArray(raw.rates) ? raw.rates : [];
  const points = rates
    .map((r) => {
      const x = record(r);
      return { time: num(x.timestamp), aprPct: num(x.fundingRatePercentage) * HOURS_PER_YEAR };
    })
    .filter((x) => Number.isFinite(x.time) && Number.isFinite(x.aprPct))
    .sort((a, b) => a.time - b.time);
  const avg = (days: number) => {
    const from = nowMs / 1000 - days * 86400;
    const xs = points.filter((x) => x.time >= from);
    return xs.length ? xs.reduce((sum, x) => sum + x.aprPct, 0) / xs.length : null;
  };
  return { symbol, source: "phoenix", points, apr3d: avg(3), apr7d: avg(7), apr30d: avg(30) };
}

interface MarketMeta {
  readonly maxOrderFeeBps: number | null;
  readonly takerFeeBps: number | null;
  readonly symbol: string;
  readonly name: string;
  readonly logo: string | null;
  readonly assetClass: string;
  readonly active: boolean;
  readonly maxLeverage: number;
  readonly lotDecimals: number;
  /** Phoenix tickSize: micro-USDC per base lot (the price step is this x 10^lotDecimals / 1e6 USD). */
  readonly tickSize?: number | null;
}

/** Phoenix market metadata (name, logo, asset class, leverage), cached for 10 minutes. */
export async function phoenixMarketMeta(): Promise<MarketMeta[]> {
  const raw = await getJson("/v1/view/exchange/markets", 600);
  if (!Array.isArray(raw)) throw new Error("Phoenix markets: unexpected payload");
  return raw.map((item) => {
    const r = record(item);
    const md = record(r.metadata);
    const tiers = Array.isArray(r.leverageTiers) ? r.leverageTiers : [];
    const logo = typeof md.logoUri === "string" && md.logoUri.startsWith("https://phoenixcdn.trade/") ? md.logoUri : null;
    return {
      symbol: String(r.symbol ?? ""),
      name: typeof md.name === "string" ? md.name : String(r.symbol ?? ""),
      logo,
      takerFeeBps: r.takerFee != null && Number.isFinite(num(r.takerFee)) ? num(r.takerFee) * 10000 : null,
      maxOrderFeeBps: r.takerFee != null && r.makerFee != null && Number.isFinite(num(r.takerFee)) && Number.isFinite(num(r.makerFee))
        ? Math.ceil(Math.max(0,num(r.takerFee),num(r.makerFee))*1_000_000)/100 : null,
      assetClass: String(md.assetClass ?? ""),
      active: r.marketStatus === "active",
      maxLeverage: num(record(tiers[0]).maxLeverage),
      lotDecimals: num(r.baseLotsDecimals),
      tickSize: Number.isSafeInteger(num(r.tickSize)) && num(r.tickSize) > 0 ? num(r.tickSize) : null,
    };
  });
}

/** Active crypto symbols on Phoenix: the markets the Trade screen may open. */
export async function phoenixCryptoSymbols(): Promise<Set<string>> {
  const meta = await phoenixMarketMeta();
  return new Set(meta.filter((m) => m.active && m.assetClass === "crypto").map((m) => m.symbol));
}

export async function isTradeSymbol(symbol: string): Promise<boolean> {
  return (await phoenixCryptoSymbols()).has(symbol);
}

/** The Trade picker: the most traded active crypto markets by 24h USD volume. */
export async function phoenixTradeMarkets(limit: number): Promise<TradeMarket[]> {
  const [meta, list] = await Promise.all([phoenixMarketMeta(), statsList()]);
  const stats = new Map(list.map((m) => [String(record(m).symbol), record(m)]));
  const out: TradeMarket[] = [];
  for (const m of meta) {
    if (!m.active || m.assetClass !== "crypto") continue;
    const s = stats.get(m.symbol);
    if (!s) continue;
    const price = num(s.mark_price), prev = num(s.prev_day_mark_price), cap = num(s.market_cap);
    if (!Number.isFinite(price)) continue;
    out.push({
      symbol: m.symbol,
      name: m.name,
      logo: m.logo,
      maxLeverage: m.maxLeverage,
      takerFeeBps: m.takerFeeBps,
      maxOrderFeeBps: m.maxOrderFeeBps,
      lotDecimals: Number.isFinite(m.lotDecimals) ? m.lotDecimals : 2,
      tickSize: Number.isFinite(m.lotDecimals) ? m.tickSize : null,
      price,
      change24hPct: Number.isFinite(prev) && prev > 0 ? ((price - prev) / prev) * 100 : 0,
      volume24hUsd: num(s.day_volume_usd),
      openInterestUsd: num(s.open_interest) * price,
      marketCapUsd: Number.isFinite(cap) ? cap : null,
      fundingHourlyPct: num(s.current_funding_rate),
    });
  }
  return out.sort((a, b) => (b.volume24hUsd || 0) - (a.volume24hUsd || 0)).slice(0, limit);
}
