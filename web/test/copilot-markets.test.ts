import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as tradeMarketsRoute } from "../app/api/market/markets/route";
import { phoenixCryptoSymbols } from "@/lib/market/phoenix";
import { clearMarketCache } from "@/lib/market/cache";
import {
  alternativesFor,
  createUniverseCache,
  fixtureUniverse,
  loadPhoenixUniverse,
  parseCollateral,
  scanSymbols,
  symbolsOf,
  TRADE_MARKET_COUNT,
  withUniverseMarkets,
  type MarketUniverse,
} from "@/lib/copilot/markets";
import { parseOrderText } from "@/lib/copilot/order/parse";
import { draftOrder, emptyOrderState } from "@/lib/copilot/order/handler";
import { carryBlocked, carryOnRegistry, runLoop, getSession, type PlaneReads } from "@/lib/copilot/engine";
import { fixtureGet } from "@/lib/fixturePlane";
import type { LlmClient } from "@/lib/llm";
import type { CopilotEvent, Strategy } from "@/lib/types";

afterEach(() => {
  clearMarketCache();
  vi.unstubAllGlobals();
});

const COLLATERAL = {
  assets: [
    { symbol: "USDC", decimals: 6 },
    { symbol: "SOL", decimals: 9, spot: { isActive: true, perpMarketSymbol: "SOL", minMarginDiscountBps: 2000, maxPerTraderBalance: "1000000000000", maxGlobalBalance: "50000000000000", currGlobalBalance: "7882818125581" } },
    { symbol: "cbBTC", decimals: 8, spot: { isActive: true, perpMarketSymbol: "BTC", minMarginDiscountBps: 2000, maxPerTraderBalance: "100000000" } },
    { symbol: "hSOL", decimals: 9, spot: { isActive: true, minMarginDiscountBps: 2000 } },
    { symbol: "wETH", decimals: 8, spot: { isActive: true, perpMarketSymbol: "ETH", minMarginDiscountBps: 2500 } },
    { symbol: "wHYPE", decimals: 9, spot: { isActive: false, perpMarketSymbol: "HYPE", minMarginDiscountBps: 3500 } },
  ],
};

/** 60 active crypto markets (volume falls with the index), one equity, one inactive. */
const SYMBOLS = ["BTC", "SOL", "ETH", "HYPE", "ZEC", "DOGE", "kBONK", "NEAR", ...Array.from({ length: 52 }, (_, i) => `C${i}X`)];
function stubPhoenix() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const u = String(url);
      let body: unknown;
      if (u.includes("/v1/view/exchange/markets")) {
        body = [
          ...SYMBOLS.map((symbol, i) => ({ symbol, marketStatus: "active", baseLotsDecimals: 2, leverageTiers: [{ maxLeverage: i < 3 ? 25 : 10 }], metadata: { name: symbol, assetClass: "crypto" } })),
          { symbol: "AAPL", marketStatus: "active", leverageTiers: [{ maxLeverage: 10 }], metadata: { assetClass: "equities" } },
          { symbol: "OLD", marketStatus: "closed", leverageTiers: [{ maxLeverage: 10 }], metadata: { assetClass: "crypto" } },
        ];
      } else if (u.includes("/v1/markets/stats/latest")) {
        body = { markets: [...SYMBOLS.map((symbol, i) => ({ symbol, mark_price: 10 + i, prev_day_mark_price: 10, day_volume_usd: 1_000_000 - i * 1000, open_interest: 5, current_funding_rate: 0.001 })), { symbol: "AAPL", mark_price: 300, day_volume_usd: 9e9 }] };
      } else if (u.includes("/v1/collateral/assets")) {
        body = COLLATERAL;
      } else throw new Error("unexpected " + u);
      return new Response(JSON.stringify(body));
    }),
  );
}

function universe(symbols: string[], collateral: Array<[string, string]> = [["SOL", "SOL"], ["cbBTC", "BTC"], ["wETH", "ETH"], ["wHYPE", "HYPE"]]): MarketUniverse {
  return {
    source: "phoenix",
    asOf: "2026-12-07T08:00:00Z",
    markets: symbols.map((symbol, i) => ({ symbol, name: symbol, price: 10 + i, change24hPct: 0, volume24hUsd: 1000 - i, openInterestUsd: 0, maxLeverage: 10, fundingHourlyPct: 0.001 })),
    collateral: collateral.map(([asset, perpSymbol]) => ({ asset, perpSymbol, marginDiscountBps: 2000 })),
  };
}

describe("one market source for the copilot and the Trade screen", () => {
  it("the copilot list is exactly the Trade screen list, from the same reader", async () => {
    stubPhoenix();
    const route = (await (await tradeMarketsRoute()).json()) as { data: { markets: Array<{ symbol: string }> } };
    const u = await loadPhoenixUniverse();
    // Operator, 2026-12-07: the copilot covers the Trade screen's 50 markets, not every active one.
    expect(symbolsOf(u)).toEqual(route.data.markets.map((m) => m.symbol));
    expect(symbolsOf(u)).toHaveLength(TRADE_MARKET_COUNT);
    const active = await phoenixCryptoSymbols();
    for (const s of symbolsOf(u)) expect(active.has(s)).toBe(true);
    expect(symbolsOf(u)).not.toContain("AAPL");
    expect(u.collateral.map((c) => [c.asset, c.perpSymbol])).toEqual([["SOL", "SOL"], ["cbBTC", "BTC"], ["wETH", "ETH"]]);
  });

  it("reads the collateral registry: active spot assets with a perp market, caps in asset units", () => {
    const c = parseCollateral(COLLATERAL);
    expect(c.map((x) => x.asset)).toEqual(["SOL", "cbBTC", "wETH"]);
    expect(c[0]).toMatchObject({ perTraderCap: "1000", globalRoom: "42117" });
    expect(c[1]).toMatchObject({ perTraderCap: "1" });
    expect(parseCollateral({ nope: 1 })).toEqual([]);
  });

  it("caches, keeps the last good list on a failed refresh, and uses fixtures before any good read", async () => {
    let fail = true;
    const good = universe(["SOL", "ZEC"]);
    const cache = createUniverseCache(async () => {
      if (fail) throw new Error("down");
      return good;
    }, fixtureUniverse, 1000);
    expect((await cache.get(0)).source).toBe("fixture");
    expect(symbolsOf(cache.peek())).toEqual(symbolsOf(fixtureUniverse()));
    fail = false;
    expect(await cache.get(0)).toBe(good);
    fail = true;
    expect(await cache.get(5000)).toBe(good);
    expect(cache.peek()).toBe(good);
  });

  it("never mixes fixture prices into a live market list", () => {
    const planeList = fixtureGet("/v1/markets");
    expect(withUniverseMarkets(planeList, fixtureUniverse())).toEqual(planeList);
    const merged = withUniverseMarkets(planeList, universe(["SOL", "ZEC"]));
    expect(merged.map((m) => m.symbol)).toEqual(["SOL", "BTC", "ETH", "HYPE", "ZEC"]);
    expect(merged.at(-1)).toMatchObject({ symbol: "ZEC", markPrice: "11", maxLeverage: 10, collateral: { accepted: false } });
  });
});

describe("market scan and alternatives", () => {
  it("scans the top 8 by volume plus the markets the user named", () => {
    const u = universe(SYMBOLS);
    expect(scanSymbols(u)).toEqual(SYMBOLS.slice(0, 8));
    expect(scanSymbols(u, ["C40X", "NOPE", "SOL"])).toEqual(["C40X", "SOL", "BTC", "ETH", "HYPE", "ZEC", "DOGE", "kBONK", "NEAR"]);
  });

  it("names close spellings first, then the most traded", () => {
    const u = universe(SYMBOLS);
    expect(alternativesFor(u, "DOGEE")[0]).toBe("DOGE");
    expect(alternativesFor(u, "QWZX")).toEqual(["BTC", "SOL", "ETH", "HYPE"]);
  });
});

describe("chat orders on every active market", () => {
  const symbols = SYMBOLS;
  it("reads any listed market, its name, and kBONK from 'bonk'", () => {
    expect(parseOrderText("long $50 ZEC 3x", symbols).fields.symbol).toBe("ZEC");
    expect(parseOrderText("short $20 dogecoin", symbols).fields.symbol).toBe("DOGE");
    expect(parseOrderText("long $20 bonk", symbols).fields.symbol).toBe("kBONK");
    expect(parseOrderText("long 2 zec", symbols).fields.size).toEqual({ value: "2", unit: "base" });
  });

  it("does not read everyday words as tickers", () => {
    const p = parseOrderText("long $50 SOL near 150", symbols);
    expect(p.fields.symbol).toBe("SOL");
    expect(parseOrderText("long $50 NEAR", symbols).fields.symbol).toBe("NEAR");
    // "1000 bonk" is not a kBONK size: the number stays unread, so the card asks instead of guessing.
    expect(parseOrderText("long 1000 bonk", symbols).fields.size).toBeUndefined();
  });

  it("names a market Phoenix does not list, with alternatives from the live list", () => {
    expect(parseOrderText("long $50 QWZX", symbols).unsupportedSymbol).toBe("QWZX");
    expect(parseOrderText("long $50 of $QWZX", symbols).unsupportedSymbol).toBe("QWZX");
    const strategies = fixtureGet<Strategy[]>("/v1/strategies");
    const u = universe(symbols);
    const d = draftOrder({ state: emptyOrderState(), orderId: "ord_33333333", userText: "long $50 QWZX", markets: withUniverseMarkets(fixtureGet("/v1/markets"), u), strategies, sample: false, now: 1, universe: u });
    expect(d.status).toBe("invalid");
    expect(d.errors[0]?.message).toBe("QWZX is not an active market on Phoenix.");
    expect(d.errors[0]?.hint).toContain("BTC, SOL, ETH, HYPE");
    expect(JSON.stringify(d)).not.toContain("Markets: SOL, BTC, ETH, HYPE");
  });

  it("drafts an order on a market outside the old four", () => {
    const strategies = fixtureGet<Strategy[]>("/v1/strategies");
    const u = universe(symbols);
    const d = draftOrder({ state: emptyOrderState(), orderId: "ord_44444444", userText: "long $50 ZEC 3x", markets: withUniverseMarkets(fixtureGet("/v1/markets"), u), strategies, sample: false, now: 1, universe: u });
    expect(d.status).toBe("draft");
    expect(d.order?.symbol).toBe("ZEC");
  });
});

describe("Neutral Carry follows Phoenix's collateral registry", () => {
  const strategies = fixtureGet<Strategy[]>("/v1/strategies");
  const carry = strategies.find((s) => s.id === "neutral-carry")!;

  it("refuses a coin outside the registry with the Phoenix reason and what works instead", () => {
    const u = universe(SYMBOLS);
    const r = carryBlocked("ZEC", carry, u, strategies)!;
    expect(r).toMatchObject({ carryAvailable: false, market: "ZEC", alternatives: { normalOrder: true } });
    expect(String((r as { reason: string }).reason)).toContain("SOL, cbBTC, wETH, wHYPE");
    expect(String((r as { note: string }).note)).toMatch(/Do not switch the user's mode/);
    expect(carryBlocked("SOL", carry, u, strategies)).toBeNull();
    expect(carryBlocked("QWZX", carry, u, strategies)).toMatchObject({ error: "QWZX is not an active market on Phoenix." });
  });

  it("drops a carry market whose asset left the registry", () => {
    const u = universe(SYMBOLS, [["SOL", "SOL"], ["cbBTC", "BTC"]]);
    expect(carryOnRegistry(carry, u)?.markets).toEqual(["SOL", "BTC"]);
    expect(carryBlocked("ETH", carry, u, strategies)).toMatchObject({ carryAvailable: false });
  });
});

describe("copilot tools read the live list", () => {
  function run(calls: Array<{ name: string; arguments: string }>, plane: PlaneReads) {
    let n = 0;
    const client = {
      chat: async () => (n < calls.length ? { content: "", toolCalls: [{ id: `c${n}`, ...calls[n++]! }] } : { content: "ok", toolCalls: [] }),
    } as unknown as LlmClient;
    const events: CopilotEvent[] = [];
    const session = getSession(undefined);
    session.messages.push({ role: "user", content: "what can I trade" });
    return runLoop(session, client, plane, (e) => events.push(e)).then(() => ({ session, events }));
  }
  const planeWith = (u: MarketUniverse): PlaneReads =>
    ({
      sample: false,
      liveMarkets: true,
      universe: async () => u,
      markets: async () => fixtureGet("/v1/markets"),
      strategies: async () => fixtureGet<Strategy[]>("/v1/strategies"),
      funding: async () => null,
      candles: async () => null,
    }) as unknown as PlaneReads;

  it("list_markets returns every active market with leverage and collateral", async () => {
    const { session } = await run([{ name: "list_markets", arguments: "{}" }], planeWith(universe(SYMBOLS)));
    const tool = String(session.messages.find((m) => m.role === "tool")?.content);
    expect(tool).toContain('"count":60');
    expect(tool).toContain('{"symbol":"BTC","price":10,"volume24hUsd":1000,"maxLeverage":10,"agentMarket":true,"spotCollateral":"cbBTC"}');
    expect(tool).toContain('"symbol":"ZEC","price":14,"volume24hUsd":996,"maxLeverage":10,"agentMarket":false,"spotCollateral":null}');
    // The four agents run on BTC, ETH, SOL and HYPE only.
    expect(tool).toContain("run only where agentMarket is true (BTC, ETH, SOL, HYPE)");
  });

  it("market_scan shows the top 8 plus a named market", async () => {
    const { events } = await run([{ name: "market_scan", arguments: '{"symbols":["C30X"]}' }], planeWith(universe(SYMBOLS)));
    const scan = events.find((e) => e.type === "block" && e.blockType === "scan");
    const rows = (scan as { data: { rows: Array<{ symbol: string }> } }).data.rows.map((r) => r.symbol);
    expect(rows).toEqual(["C30X", ...SYMBOLS.slice(0, 8)]);
  });

  it("market_brief on a market Phoenix does not list says so with alternatives", async () => {
    const { session, events } = await run([{ name: "market_brief", arguments: '{"symbol":"QWZX"}' }], planeWith(universe(SYMBOLS)));
    expect(events.some((e) => e.type === "block" && e.blockType === "brief")).toBe(false);
    expect(String(session.messages.find((m) => m.role === "tool")?.content)).toContain("QWZX is not an active market on Phoenix.");
  });
});
