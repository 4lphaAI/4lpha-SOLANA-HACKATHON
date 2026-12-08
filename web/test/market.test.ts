import { afterEach, describe, expect, it, vi } from "vitest";
import { isTradeSymbol, phoenixCandles, phoenixOrderBook, phoenixTickers, phoenixTradeMarkets } from "../lib/market/phoenix";
import { coingeckoHealth } from "../lib/market/coingecko-api";
import { coingeckoSpot } from "../lib/market/coingecko";
import { fmtPct, untilNextHour } from "../lib/market/live";
import { cached, clearMarketCache } from "../lib/market/cache";
import { weekly } from "../lib/market/types";

function mockFetch(body: unknown, status = 200) {
  const fn = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

afterEach(() => {
  clearMarketCache();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Phoenix reader", () => {
  it("reads mark candles in seconds, sorted, without duplicates or broken rows", async () => {
    const fn = mockFetch({ bars: [
      { time: 7200000, open: 1, high: 2, low: 0.5, close: 1.5, markOpen: 10, markHigh: 12, markLow: 9, markClose: 11, volume: 5 },
      { time: 3600000, open: 1, high: 2, low: 0.5, close: 1.5, markOpen: 8, markHigh: 9, markLow: 7, markClose: 8.5, volume: null },
      { time: 3600000, markOpen: 8, markHigh: 9, markLow: 7, markClose: 8.5 },
      { time: 10800000, markOpen: "x" },
    ] });
    const bars = await phoenixCandles("SOL", "1h");
    const url = new URL(String((fn.mock.calls[0] as unknown[])[0]));
    expect(url.origin + url.pathname).toBe("https://perp-api.phoenix.trade/v1/candles_v2/SOL");
    expect(url.searchParams.get("timeframe")).toBe("1h");
    expect(Number(url.searchParams.get("to")) - Number(url.searchParams.get("from"))).toBe(300 * 3600000);
    expect(bars).toEqual([
      { time: 3600, open: 8, high: 9, low: 7, close: 8.5, volume: 0 },
      { time: 7200, open: 10, high: 12, low: 9, close: 11, volume: 5 },
    ]);
  });

  it("keeps only the four markets and derives change, open interest in USD and hourly funding", async () => {
    mockFetch({
      markets: [
        { symbol: "AAPL", mark_price: 300 },
        { symbol: "SOL", mark_price: 55, oracle_price: 55.1, prev_day_mark_price: 50, open_interest: 100, day_volume_usd: 1000, current_funding_rate: 0.00127, timestamp_ms: "1700000000000" },
      ],
    });
    const [sol, ...rest] = await phoenixTickers();
    expect(rest).toEqual([]);
    expect(sol?.symbol).toBe("SOL");
    expect(sol?.change24hPct).toBeCloseTo(10);
    expect(sol?.openInterestUsd).toBe(5500);
    expect(sol?.fundingHourlyPct).toBe(0.00127);
    expect(sol?.timestampMs).toBe(1700000000000);
  });

  it("sorts the book and caps its depth", async () => {
    mockFetch({ bids: [[9, 1], [10, 2], [8, 3]], asks: [[12, 1], [11, 2]], mid: 10.5 });
    const book = await phoenixOrderBook("SOL", 2);
    expect(book.bids).toEqual([{ price: 10, size: 2 }, { price: 9, size: 1 }]);
    expect(book.asks).toEqual([{ price: 11, size: 2 }, { price: 12, size: 1 }]);
    expect(book.mid).toBe(10.5);
  });

  it("throws on an upstream error so the route can answer 502", async () => {
    mockFetch({}, 503);
    await expect(phoenixTickers()).rejects.toThrow("503");
  });
});

describe("Trade markets", () => {
  it("lists active crypto markets by 24h volume with Phoenix logos and leverage", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const body = String(url).includes("/v1/view/exchange/markets")
        ? [
            { symbol: "SOL", marketStatus: "active", baseLotsDecimals: 2, leverageTiers: [{ maxLeverage: 25 }], metadata: { name: "Solana", assetClass: "crypto", logoUri: "https://phoenixcdn.trade/logos/SOL/a.svg" } },
            { symbol: "NEAR", marketStatus: "active", baseLotsDecimals: 0, leverageTiers: [{ maxLeverage: 10 }], metadata: { name: "NEAR Protocol", assetClass: "crypto", logoUri: "https://evil.example/x.svg" } },
            { symbol: "AAPL", marketStatus: "active", leverageTiers: [{ maxLeverage: 10 }], metadata: { name: "Apple", assetClass: "equities" } },
          ]
        : { markets: [
            { symbol: "SOL", mark_price: 50, prev_day_mark_price: 40, day_volume_usd: 100, open_interest: 2, market_cap: 1e9, current_funding_rate: 0.001 },
            { symbol: "NEAR", mark_price: 2, prev_day_mark_price: 2, day_volume_usd: 500, open_interest: 10, market_cap: null, current_funding_rate: -0.001 },
            { symbol: "AAPL", mark_price: 300, day_volume_usd: 9999 },
          ] };
      return new Response(JSON.stringify(body));
    }));
    const list = await phoenixTradeMarkets(20);
    expect(list.map((m) => m.symbol)).toEqual(["NEAR", "SOL"]);
    expect(list[1]).toMatchObject({ name: "Solana", maxLeverage: 25, lotDecimals: 2, logo: "https://phoenixcdn.trade/logos/SOL/a.svg", openInterestUsd: 100, change24hPct: 25 });
    expect(list[0]?.logo).toBeNull();
    expect(await isTradeSymbol("NEAR")).toBe(true);
    expect(await isTradeSymbol("AAPL")).toBe(false);
    expect((await phoenixTradeMarkets(1)).map((m) => m.symbol)).toEqual(["NEAR"]);
  });
});

describe("CoinGecko spot", () => {
  it("shares a real ping and replaces a previous success when the next check fails", async () => {
    vi.stubEnv("COINGECKO_API", "test-key");
    vi.useFakeTimers();
    try {
      const fetch = mockFetch({ gecko_says: "OK" });
      const first = await coingeckoHealth();
      expect(first).toMatchObject({ configured: true, ok: true, checkedAt: Date.now() });
      expect(await coingeckoHealth()).toEqual(first);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith("https://pro-api.coingecko.com/api/v3/ping", expect.objectContaining({
        headers: { accept: "application/json", "x-cg-pro-api-key": "test-key" },
      }));
      vi.advanceTimersByTime(300001);
      mockFetch({}, 429);
      expect(await coingeckoHealth()).toMatchObject({ configured: true, ok: false });
    } finally { vi.useRealTimers(); }
  });
  it("says what is missing without a key and never calls the network", async () => {
    vi.stubEnv("COINGECKO_API", "");
    vi.stubEnv("COINGECKO_DEMO_API", "");
    vi.stubEnv("WEB_ROOT_ENV_FILE", "./no-such-root.env");
    const fn = mockFetch({});
    const r = await coingeckoSpot("SOL", "1h");
    expect(await coingeckoHealth()).toMatchObject({ configured: false, ok: false });
    expect(r.spot).toBeNull();
    expect(fn).not.toHaveBeenCalled();
  });

  it("reads the HYPE collateral pool too", async () => {
    vi.stubEnv("COINGECKO_API", "test-key");
    const fn = mockFetch({ data: { attributes: { ohlcv_list: [[3600, 1, 2, 0.5, 1.5, 8]] } } });
    const r = await coingeckoSpot("HYPE", "1h");
    expect(String((fn.mock.calls[0] as unknown[])[0])).toContain("/pools/31KrYUDzgEQhEgr1JSNVfHAknWACcF97CtUaU8enKQsy/ohlcv/hour");
    expect(r.spot?.poolName).toBe("Orca wHYPE/SOL");
  });

  it("reads pool candles with the pro key in a header, not the URL", async () => {
    vi.stubEnv("COINGECKO_API", "test-key");
    const fn = mockFetch({ data: { attributes: { ohlcv_list: [[7200, 2, 3, 1, 2.5, 9], [3600, 1, 2, 0.5, 1.5, 8]] } } });
    const r = await coingeckoSpot("SOL", "4h");
    const [url, init] = fn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("pro-api.coingecko.com/api/v3/onchain/networks/solana/pools/Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE/ohlcv/hour?aggregate=4");
    expect(url).not.toContain("test-key");
    expect((init.headers as Record<string, string>)["x-cg-pro-api-key"]).toBe("test-key");
    expect(r.spot?.bars.map((b) => b.time)).toEqual([3600, 7200]);
  });
});

describe("server cache", () => {
  it("shares one upstream call per key and serves the last good value when a refresh fails", async () => {
    let calls = 0;
    const load = async () => {
      calls += 1;
      if (calls === 2) throw new Error("rate_limited");
      return calls;
    };
    const [a, b] = await Promise.all([cached("k", 0, 60000, load), cached("k", 0, 60000, load)]);
    expect([a, b, calls]).toEqual([1, 1, 1]);
    expect(await cached("k", 0, 60000, load)).toBe(1);
    expect(await cached("k", 0, 60000, load)).toBe(3);
  });

  it("throws when Phoenix reports an error in the body", async () => {
    mockFetch({ error: "rate_limited" });
    await expect(phoenixTickers()).rejects.toThrow("rate_limited");
  });
});

describe("weekly bars", () => {
  it("groups days into Monday-start weeks", () => {
    const day = 86400;
    const mon = 4 * day; // 1970-01-05 was a Monday
    const w = weekly([
      { time: mon, open: 1, high: 2, low: 1, close: 2, volume: 1 },
      { time: mon + 6 * day, open: 2, high: 5, low: 0.5, close: 3, volume: 2 },
      { time: mon + 7 * day, open: 3, high: 4, low: 3, close: 4, volume: 1 },
    ]);
    expect(w).toEqual([
      { time: mon, open: 1, high: 5, low: 0.5, close: 3, volume: 3 },
      { time: mon + 7 * day, open: 3, high: 4, low: 3, close: 4, volume: 1 },
    ]);
  });
});

describe("display helpers", () => {
  it("formats funding and the countdown to the hourly settlement", () => {
    expect(fmtPct(0.00127, 4)).toBe("+0.0013%");
    expect(fmtPct(-1.5)).toBe("-1.50%");
    expect(untilNextHour(3600000 * 5 + 60000 * 32 + 41000)).toBe("00:27:19");
  });
});

describe("web keys from the root .env", () => {
  it("keeps only the allowlisted names and strips quotes and comments", async () => {
    const { parseWebKeys } = await import("../lib/serverEnv");
    const text = [
      "# comment",
      "PRIVY_APP_SECRET=never-load-me",
      "COINGECKO_API=\"cg-key\"",
      "export WEB_SOLANA_RPC_URL=https://rpc.example/?api-key=x # trailing",
      "COINGECKO_DEMO_API=",
      "FEE_PAYER_SECRET=[1,2,3]",
    ].join("\r\n");
    expect(parseWebKeys(text)).toEqual({ COINGECKO_API: "cg-key", WEB_SOLANA_RPC_URL: "https://rpc.example/?api-key=x" });
  });
});
