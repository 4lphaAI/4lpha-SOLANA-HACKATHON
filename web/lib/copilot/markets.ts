// The copilot's market list: the Trade screen's markets (the 50 most traded active crypto markets on
// Phoenix, from the same reader, lib/market/phoenix.ts), plus Phoenix's spot collateral registry (which
// markets can hold an Arbitrage). Read live, cached on the server; a failed refresh keeps the last good
// list; with no good list yet, the fixture markets (offline tests, development without network).
// Operator, 2026-12-07: Trade covers these 50; 4lpha's agents run on AGENT_MARKETS only.
import { cached } from "../market/cache";
import { phoenixTickersFor, phoenixTradeMarkets } from "../market/phoenix";
import { fixtureGet } from "../fixturePlane";
import type { Market } from "../types";

/** The Trade screen lists this many markets (app/api/market/markets/route.ts). */
export const TRADE_MARKET_COUNT = 50;
/** The only markets 4lpha's agents (Arbitrage, Grid, Smart Switch, Futures DCA) run on. */
export const AGENT_MARKETS = ["BTC", "ETH", "SOL", "HYPE"];
/** Default rows of the market scan: the most traded markets. */
export const SCAN_TOP = 8;

export type MarketRow = {
  symbol: string;
  name: string;
  price: number;
  change24hPct: number;
  volume24hUsd: number;
  openInterestUsd: number;
  maxLeverage: number;
  fundingHourlyPct: number;
  /** Phoenix's index (oracle) price, when the stats endpoint gave one. */
  indexPrice?: number;
};

/** A spot asset Phoenix accepts as collateral, and the perp market it hedges. */
export type CollateralAsset = {
  asset: string;
  perpSymbol: string;
  marginDiscountBps: number;
  /** Per-trader cap and room left under the global cap, in the asset's units (unknown for fixtures). */
  perTraderCap?: string;
  globalRoom?: string;
};

export type MarketUniverse = {
  /** phoenix: read live (or the last good live read); plane: the plane's own market list; fixture: offline sample. */
  source: "phoenix" | "plane" | "fixture";
  asOf: string;
  /** Active crypto markets, most traded first. */
  markets: MarketRow[];
  /** Phoenix's spot collateral registry (USDC excluded). */
  collateral: CollateralAsset[];
};

const COLLATERAL_URL = "https://perp-api.phoenix.trade/v1/collateral/assets";

function num(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : NaN;
}

/** Reads the registry payload: active spot assets that name a perp market. */
export function parseCollateral(body: unknown): CollateralAsset[] {
  const assets = body && typeof body === "object" && Array.isArray((body as { assets?: unknown }).assets) ? (body as { assets: unknown[] }).assets : [];
  const out: CollateralAsset[] = [];
  for (const a of assets) {
    const r = (a ?? {}) as Record<string, unknown>;
    const spot = (r.spot ?? null) as Record<string, unknown> | null;
    if (!spot || spot.isActive !== true || typeof spot.perpMarketSymbol !== "string" || typeof r.symbol !== "string") continue;
    const bps = num(spot.minMarginDiscountBps);
    const dec = num(r.decimals);
    const units = (raw: unknown) => {
      const n = num(raw);
      return Number.isFinite(n) && Number.isFinite(dec) ? String(Math.floor(n / 10 ** dec)) : undefined;
    };
    const room = num(spot.maxGlobalBalance) - num(spot.currGlobalBalance);
    out.push({
      asset: r.symbol,
      perpSymbol: spot.perpMarketSymbol,
      marginDiscountBps: Number.isFinite(bps) ? bps : 0,
      perTraderCap: units(spot.maxPerTraderBalance),
      globalRoom: Number.isFinite(room) ? units(Math.max(0, room)) : undefined,
    });
  }
  return out;
}

export async function phoenixCollateralAssets(): Promise<CollateralAsset[]> {
  return cached("phoenix:/v1/collateral/assets", 10 * 60_000, 60 * 60_000, async () => {
    const res = await fetch(COLLATERAL_URL, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000), cache: "no-store" });
    if (!res.ok) throw new Error("Phoenix answered " + res.status + " for the collateral registry");
    return parseCollateral(await res.json());
  });
}

/** Live: the Trade screen's markets (same reader, same count), plus the collateral registry. */
export async function loadPhoenixUniverse(): Promise<MarketUniverse> {
  const [list, collateral] = await Promise.all([phoenixTradeMarkets(TRADE_MARKET_COUNT), phoenixCollateralAssets()]);
  if (list.length === 0) throw new Error("Phoenix listed no markets");
  // Same stats call (cached), read for the index price only.
  const index = new Map((await phoenixTickersFor(list.map((m) => m.symbol)).catch(() => [])).map((t) => [t.symbol, t.indexPrice]));
  return {
    source: "phoenix",
    asOf: new Date().toISOString(),
    markets: list.map((m) => ({
      symbol: m.symbol,
      name: m.name,
      price: m.price,
      change24hPct: m.change24hPct,
      volume24hUsd: m.volume24hUsd,
      openInterestUsd: m.openInterestUsd,
      maxLeverage: m.maxLeverage,
      fundingHourlyPct: m.fundingHourlyPct,
      ...(Number.isFinite(index.get(m.symbol)) && index.get(m.symbol)! > 0 ? { indexPrice: index.get(m.symbol)! } : {}),
    })),
    collateral,
  };
}

/** A universe from plane-shape markets (fixtures, or a plane that has no live list). */
export function universeFromPlaneMarkets(list: unknown, source: "plane" | "fixture" = "fixture"): MarketUniverse {
  const markets = (Array.isArray(list) ? (list as Market[]) : []).filter((m) => m && typeof m.symbol === "string");
  return {
    source,
    asOf: markets[0]?.asOf ?? new Date(0).toISOString(),
    markets: markets
      .map((m) => ({
        symbol: m.symbol,
        name: m.symbol,
        price: num(m.markPrice),
        change24hPct: 0,
        volume24hUsd: num(m.dayVolumeUsd) || 0,
        openInterestUsd: num(m.openInterestUsd) || 0,
        maxLeverage: m.maxLeverage,
        fundingHourlyPct: num(m.fundingRate1h) * 100,
      }))
      .sort((a, b) => b.volume24hUsd - a.volume24hUsd),
    collateral: markets
      .filter((m) => m.collateral?.accepted)
      .map((m) => ({ asset: m.collateral.symbol, perpSymbol: m.symbol, marginDiscountBps: m.collateral.marginDiscountBps, perTraderCap: m.collateral.perTraderCap, globalRoom: m.collateral.globalRoom })),
  };
}

export function fixtureUniverse(): MarketUniverse {
  return universeFromPlaneMarkets(fixtureGet<Market[]>("/v1/markets"));
}

/** Cache with a refresh interval; a failed refresh keeps the last good list, else the fallback. */
export function createUniverseCache(load: () => Promise<MarketUniverse>, fallback: () => MarketUniverse, ttlMs = 5 * 60_000) {
  let good: { at: number; value: MarketUniverse } | null = null;
  let pending: Promise<MarketUniverse> | null = null;
  return {
    async get(now = Date.now()): Promise<MarketUniverse> {
      if (good && now - good.at < ttlMs) return good.value;
      pending ??= load()
        .then((value) => {
          good = { at: Date.now(), value };
          return value;
        })
        .catch(() => good?.value ?? fallback())
        .finally(() => {
          pending = null;
        });
      return pending;
    },
    /** The last good list without waiting (the fallback before the first good read). */
    peek(): MarketUniverse {
      return good?.value ?? fallback();
    },
  };
}

const g = globalThis as typeof globalThis & { __copilotUniverse?: ReturnType<typeof createUniverseCache> };
const shared = (g.__copilotUniverse ??= createUniverseCache(loadPhoenixUniverse, fixtureUniverse));

/** The live market list (cached). */
export function liveUniverse(): Promise<MarketUniverse> {
  return shared.get();
}

/** Symbols of the last good list, for code that cannot wait (the order parser's default). */
export function knownSymbols(): string[] {
  return shared.peek().markets.map((m) => m.symbol);
}

export function symbolsOf(u: MarketUniverse): string[] {
  return u.markets.map((m) => m.symbol);
}

export function findMarket(u: MarketUniverse, symbol: string): MarketRow | undefined {
  return u.markets.find((m) => m.symbol === symbol) ?? u.markets.find((m) => m.symbol.toUpperCase() === symbol.toUpperCase());
}

/** The most traded markets plus the ones the user named, no duplicates, in that order. */
export function scanSymbols(u: MarketUniverse, named: string[] = [], top = SCAN_TOP): string[] {
  const known = new Set(symbolsOf(u));
  return [...new Set([...named.filter((s) => known.has(s)), ...symbolsOf(u).slice(0, top)])];
}

/** The collateral asset behind a perp market, when Phoenix accepts that asset as spot collateral. */
export function collateralFor(u: MarketUniverse, symbol: string): CollateralAsset | undefined {
  return u.collateral.find((c) => c.perpSymbol === symbol);
}

function distance(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]!;
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = d[j]!;
      d[j] = Math.min(d[j]! + 1, d[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return d[b.length]!;
}

/** Close spellings first (edit distance up to 2, or a shared prefix), then the most traded markets. */
export function alternativesFor(u: MarketUniverse, symbol: string, n = 4): string[] {
  const s = symbol.toUpperCase();
  const close = u.markets
    .map((m) => ({ symbol: m.symbol, d: distance(s, m.symbol.toUpperCase()), prefix: m.symbol.toUpperCase().startsWith(s.slice(0, 3)) }))
    .filter((x) => x.d <= 2 || x.prefix)
    .sort((a, b) => a.d - b.d)
    .map((x) => x.symbol);
  return [...new Set([...close, ...symbolsOf(u)])].slice(0, n);
}

/** One active market in the plane's market shape. */
export function planeMarket(m: MarketRow, u: MarketUniverse): Market {
  const c = collateralFor(u, m.symbol);
  const rate = Number.isFinite(m.fundingHourlyPct) ? m.fundingHourlyPct / 100 : 0;
  return {
    symbol: m.symbol,
    markPrice: String(m.price),
    fundingRate1h: String(rate),
    fundingApr: String(rate * 8760),
    dayVolumeUsd: Number.isFinite(m.volume24hUsd) ? m.volume24hUsd.toFixed(0) : "0",
    openInterestUsd: Number.isFinite(m.openInterestUsd) ? m.openInterestUsd.toFixed(0) : "0",
    maxLeverage: m.maxLeverage,
    collateral: { accepted: !!c, symbol: c?.asset ?? m.symbol, marginDiscountBps: c?.marginDiscountBps ?? 0, perTraderCap: c?.perTraderCap ?? "0", globalRoom: c?.globalRoom ?? "0" },
    asOf: u.asOf,
  };
}

/**
 * Plane-shape market entries for symbols the plane list lacks, so orders work on every active market.
 * Only from a live list: fixture prices are never added next to live ones.
 */
export function withUniverseMarkets(planeList: unknown, u: MarketUniverse): Market[] {
  const list = Array.isArray(planeList) ? (planeList as Market[]).filter((m) => m && typeof m.symbol === "string") : [];
  if (u.source !== "phoenix") return list;
  const have = new Set(list.map((m) => m.symbol));
  const extra = u.markets
    .filter((m) => !have.has(m.symbol) && Number.isFinite(m.price) && m.price > 0 && Number.isFinite(m.maxLeverage) && m.maxLeverage > 0)
    .map((m) => planeMarket(m, u));
  return [...list, ...extra];
}
