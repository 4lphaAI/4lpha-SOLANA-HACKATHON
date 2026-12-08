// Maps live Phoenix data (lib/market/phoenix.ts) to the plane API shapes (docs/API.md).
// Used by plane.ts when PLANE_URL is not set, so the copilot gets real prices and
// real funding rates instead of the fixture examples.
import { phoenixCandles, phoenixCryptoSymbols, phoenixFunding } from "./market/phoenix";
import type { Market as MarketSymbol } from "./market/types";
import type { Market } from "./types";
import { liveUniverse, planeMarket } from "./copilot/markets";

const HOURS_PER_YEAR = 8760;

function fmt(n: number, decimals: number): string {
  return n.toFixed(decimals).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}

/**
 * Plane-shape Market[] for every active crypto market on Phoenix (the Trade screen's list), with live
 * mark prices, funding, per-market max leverage and the collateral registry.
 */
export async function liveMarkets(): Promise<Market[]> {
  const u = await liveUniverse();
  if (u.source !== "phoenix") throw new Error("Phoenix market list unavailable.");
  return u.markets.map((m) => {
    const p = planeMarket(m, u);
    const rate1h = m.fundingHourlyPct / 100;
    return { ...p, markPrice: fmt(m.price, 4), fundingRate1h: fmt(rate1h, 10), fundingApr: fmt(rate1h * HOURS_PER_YEAR, 6) };
  });
}

async function activeSymbol(symbol: string): Promise<string> {
  const sym = symbol.trim();
  if (/^[A-Za-z0-9]{1,16}$/.test(sym)) {
    const all = await phoenixCryptoSymbols();
    const hit = all.has(sym) ? sym : [...all].find((x) => x.toUpperCase() === sym.toUpperCase());
    if (hit) return hit;
  }
  throw Object.assign(new Error("Unknown market."), { code: "not_found" });
}

/** Plane-shape funding history for any active Phoenix market (always source="phoenix"). */
export async function liveFunding(symbol: string): Promise<unknown> {
  const sym = await activeSymbol(symbol);
  const f = await phoenixFunding(sym as MarketSymbol, Date.now());
  return {
    symbol: f.symbol,
    source: "phoenix",
    interval: "1h",
    points: f.points.map((p) => ({
      t: new Date(p.time * 1000).toISOString(),
      rate: fmt(p.aprPct / (HOURS_PER_YEAR * 100), 10),
    })),
    ...(f.apr3d !== null ? { apr3d: fmt(f.apr3d / 100, 6) } : {}),
    ...(f.apr7d !== null ? { apr7d: fmt(f.apr7d / 100, 6) } : {}),
    ...(f.apr30d !== null ? { apr30d: fmt(f.apr30d / 100, 6) } : {}),
  };
}

/** Plane-shape candles for one market ({t,o,h,l,c,v} string bars, oldest first). */
export async function liveCandles(symbol: string, interval: "1h" | "4h" | "1d" = "4h"): Promise<unknown> {
  const sym = await activeSymbol(symbol);
  const bars = await phoenixCandles(sym, interval);
  return {
    symbol: sym,
    interval,
    source: "phoenix",
    bars: bars.map((b) => ({
      t: new Date(b.time * 1000).toISOString(),
      o: String(b.open),
      h: String(b.high),
      l: String(b.low),
      c: String(b.close),
      v: String(b.volume),
    })),
  };
}
