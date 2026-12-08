// Server-side reader for CoinGecko on-chain pool candles (spot context for the chart).
// The key stays on the server: COINGECKO_API (paid, pro-api) or COINGECKO_DEMO_API (demo),
// read from the root .env (or the environment) by webEnv.
import type { Bar, Market, SpotSeries, Timeframe } from "./types";
import { weekly } from "./types";
import { cached } from "./cache";
import { coingeckoEndpoint } from "./coingecko-api";

/** One liquid Solana pool per market, for the collateral Phoenix holds (mints from
 *  GET /v1/collateral/assets). Prices are in USD with the collateral token as base. */
const POOLS: Record<Market, { address: string; name: string }> = {
  SOL: { address: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE", name: "Orca SOL/USDC" },
  BTC: { address: "HxA6SKW5qA4o12fjVgTpXdq2YnZ5Zv1s7SB4FFomsyLM", name: "Orca cbBTC/USDC" },
  ETH: { address: "HktfL7iwGKT5QHjywQkcDnZXScoh811k7akrMZJkCcEF", name: "Orca wETH/SOL" },
  HYPE: { address: "31KrYUDzgEQhEgr1JSNVfHAknWACcF97CtUaU8enKQsy", name: "Orca wHYPE/SOL" },
};

const FRAME: Record<Timeframe, { timeframe: "minute" | "hour" | "day"; aggregate: number }> = {
  "1m": { timeframe: "minute", aggregate: 1 },
  "5m": { timeframe: "minute", aggregate: 5 },
  "15m": { timeframe: "minute", aggregate: 15 },
  "1h": { timeframe: "hour", aggregate: 1 },
  "4h": { timeframe: "hour", aggregate: 4 },
  "1d": { timeframe: "day", aggregate: 1 },
  "1w": { timeframe: "day", aggregate: 1 },
};

export type SpotResult = { spot: SpotSeries } | { spot: null; missing: string };

export async function coingeckoSpot(symbol: Market, timeframe: Timeframe): Promise<SpotResult> {
  const pool = POOLS[symbol];
  const ep = coingeckoEndpoint();
  if (!ep) return { spot: null, missing: "Add COINGECKO_API to the root .env to show CoinGecko spot." };
  const f = FRAME[timeframe];
  const url =
    ep.base + "/onchain/networks/solana/pools/" + pool.address + "/ohlcv/" + f.timeframe +
    "?aggregate=" + f.aggregate + "&limit=" + (timeframe === "1w" ? 1000 : 300) + "&currency=usd&token=base";
  let body: { data?: { attributes?: { ohlcv_list?: unknown } } };
  try {
    body = await cached("coingecko:" + symbol + ":" + timeframe, 30000, 10 * 60 * 1000, async () => {
      const res = await fetch(url, {
        headers: { accept: "application/json", [ep.header]: ep.key },
        signal: AbortSignal.timeout(8000),
        cache: "no-store",
      });
      if (!res.ok) throw new Error("CoinGecko answered " + res.status + ".");
      return (await res.json()) as { data?: { attributes?: { ohlcv_list?: unknown } } };
    });
  } catch (err) {
    return { spot: null, missing: err instanceof Error && err.message.startsWith("CoinGecko") ? err.message : "CoinGecko is unavailable right now." };
  }
  const list = body.data?.attributes?.ohlcv_list;
  if (!Array.isArray(list)) return { spot: null, missing: "CoinGecko returned no candles." };
  const bars: Bar[] = [];
  for (const row of list) {
    if (!Array.isArray(row)) continue;
    const [t, o, h, l, c, v] = row.map(Number);
    if ([t, o, h, l, c].every((x) => typeof x === "number" && Number.isFinite(x))) {
      bars.push({ time: t as number, open: o as number, high: h as number, low: l as number, close: c as number, volume: Number.isFinite(v) ? (v as number) : 0 });
    }
  }
  bars.sort((a, b) => a.time - b.time);
  const out = timeframe === "1w" ? weekly(bars) : bars;
  return { spot: { source: "coingecko", poolAddress: pool.address, poolName: pool.name, bars: out } };
}
