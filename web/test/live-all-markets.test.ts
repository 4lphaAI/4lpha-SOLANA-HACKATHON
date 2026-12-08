// Amended ruling 12 (docs/specs/full-access-all-markets.md): live chat orders on every active Phoenix
// market, leverage up to the market's own maximum, the other caps unchanged. Offline; fetch is mocked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeOrder, getSession, type PlaneReads } from "@/lib/copilot/engine";
import { draftOrder, emptyOrderState } from "@/lib/copilot/order/handler";
import { liveCapErrors, liveOrdersEnabled } from "@/lib/copilot/order/live";
import { LIVE_CAPS, liveCapsSentence } from "@/lib/copilot/order/live-caps";
import { fixtureUniverse, withUniverseMarkets, type MarketUniverse } from "@/lib/copilot/markets";
import type { ComputedOrder } from "@/lib/copilot/order/compute";
import { fixtureGet } from "@/lib/fixturePlane";
import type { Strategy } from "@/lib/types";

const strategies = fixtureGet<Strategy[]>("/v1/strategies");
const planeList = fixtureGet("/v1/markets");

/** A live Phoenix list: the four plus DOGE (no spot collateral) and ZEC. */
const live: MarketUniverse = {
  source: "phoenix",
  asOf: "2026-12-07T09:00:00Z",
  markets: [
    { symbol: "BTC", name: "BTC", price: 51935, change24hPct: 0, volume24hUsd: 9e6, openInterestUsd: 1e6, maxLeverage: 40, fundingHourlyPct: 0.001 },
    { symbol: "SOL", name: "SOL", price: 71.06, change24hPct: 0, volume24hUsd: 8e6, openInterestUsd: 1e6, maxLeverage: 25, fundingHourlyPct: 0.001 },
    { symbol: "DOGE", name: "DOGE", price: 0.12, change24hPct: 0, volume24hUsd: 1e6, openInterestUsd: 1e5, maxLeverage: 10, fundingHourlyPct: 0.001 },
    { symbol: "ZEC", name: "ZEC", price: 40, change24hPct: 0, volume24hUsd: 5e5, openInterestUsd: 1e5, maxLeverage: 5, fundingHourlyPct: 0.001 },
  ],
  collateral: [{ asset: "SOL", perpSymbol: "SOL", marginDiscountBps: 2000 }],
};
const markets = withUniverseMarkets(planeList, live);
const draft = (text: string, id = "ord_live_all_0001", universe: MarketUniverse = live) =>
  draftOrder({ state: emptyOrderState(), orderId: id, userText: text, markets, strategies, sample: false, now: 1, execution: "live", universe });

describe("live caps on every active market", () => {
  it("LIVE_CAPS has no market list and no flat leverage; the sentence says so", () => {
    expect(Object.keys(LIVE_CAPS).sort()).toEqual(["dailyLossPct", "defaultStopPct", "maxMarginUsdc", "ordersPerDay"]);
    expect(liveCapsSentence()).toContain("every active Phoenix market");
    expect(liveCapsSentence()).toContain("that market's own maximum leverage");
    expect(liveCapsSentence()).not.toMatch(/SOL, BTC|5x/);
  });

  it("a non-collateral active market (DOGE) passes the web checks, with the default stop added", () => {
    const d = draft("long $20 DOGE 3x");
    expect(d.status).toBe("draft");
    expect(d.execution).toBe("live");
    expect(d.order?.symbol).toBe("DOGE");
    expect(d.stopDefaulted).toBe(true);
    expect(d.order?.stopPrice).not.toBeNull();
  });

  it("an unknown symbol is refused", () => {
    const d = draft("long $20 QWZX 3x sl 5%");
    expect(d.status).toBe("invalid");
    expect(d.errors[0]?.code).toBe("unsupported_market");
  });

  it("leverage above the market's own maximum is refused, at its maximum it passes", () => {
    const over = draft("long $10 DOGE 11x sl 2%");
    expect(over.status).toBe("invalid");
    expect(over.errors[0]).toMatchObject({ code: "leverage_too_high", field: "leverage", nearestValid: "10" });
    expect(draft("long $10 ZEC 6x sl 2%").errors[0]).toMatchObject({ field: "leverage", nearestValid: "5" });
    expect(draft("long $10 BTC 40x sl 1%").status).toBe("draft");
  });

  it("margin above 100 USDC is refused", () => {
    const d = draft("long $101 DOGE 2x sl 5%");
    expect(d.status).toBe("invalid");
    expect(d.errors.find((e) => e.field === "size")?.nearestValid).toBe("100");
  });

  it("the default stop past liquidation at high leverage is refused, never sent", () => {
    const d = draft("long $10 BTC 30x");
    expect(d.status).toBe("invalid");
    expect(d.errors[0]?.code).toBe("stop_beyond_liquidation");
  });

  it("with only the offline sample list, no live order", () => {
    const d = draft("long $20 SOL 3x sl 5%", "ord_live_all_0002", fixtureUniverse());
    expect(d.status).toBe("invalid");
    expect(d.errors[0]?.message).toBe("The Phoenix market list is unavailable right now. Nothing was placed.");
  });

  it("liveCapErrors checks the order against the list it is given", () => {
    const order = { symbol: "DOGE", leverage: "10", marginUsdc: "50", stopPrice: "0.11" } as ComputedOrder;
    expect(liveCapErrors(order, live)).toEqual([]);
    expect(liveCapErrors({ ...order, leverage: "12" }, live)[0]?.nearestValid).toBe("10");
    expect(liveCapErrors({ ...order, symbol: "OLD" }, live)[0]?.message).toBe("OLD is not an active market on Phoenix.");
    expect(liveCapErrors({ ...order, marginUsdc: "100.01" }, live)[0]?.field).toBe("size");
    expect(liveCapErrors({ ...order, stopPrice: null }, live)[0]?.field).toBe("stopLoss");
  });
});

describe("live send on a new market", () => {
  beforeEach(() => {
    vi.stubEnv("SIGMA_LIVE_ORDERS", "1");
    vi.stubEnv("PLANE_URL", "https://plane.example");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  const plane = { sample: false, universe: async () => live, markets: async () => planeList, strategies: async () => strategies } as unknown as PlaneReads;

  it("the plane's old allowlist refusal is shown verbatim and not retried", async () => {
    const fetchMock = vi.fn(async () => Response.json({ error: { code: "cap_exceeded", message: "DOGE is not open to live chat orders." } }, { status: 409 }));
    vi.stubGlobal("fetch", fetchMock);
    const s = getSession("live-all-refused-0001");
    draftOrder({ state: s.orderState, orderId: "ord_live_all_0003", userText: "long $20 DOGE 3x", markets, strategies, sample: false, now: Date.now(), execution: "live", universe: live });
    const d = await executeOrder(s, "ord_live_all_0003", plane, { cookie: "other=1; __Host-4lpha-session=abc" });
    expect(d?.status).toBe("rejected");
    expect(d?.errors[0]?.message).toBe("DOGE is not open to live chat orders.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as { fields: { symbol: string; stopLoss?: { value: string } } };
    expect(body.fields.symbol).toBe("DOGE");
    expect(body.fields.stopLoss?.value).toBe("10");
  });

  it("fail closed: off by default and with only one of the two settings", () => {
    vi.unstubAllEnvs();
    vi.stubEnv("SIGMA_LIVE_ORDERS", "");
    vi.stubEnv("PLANE_URL", "");
    expect(liveOrdersEnabled()).toBe(false);
    vi.stubEnv("SIGMA_LIVE_ORDERS", "1");
    expect(liveOrdersEnabled()).toBe(false);
    vi.stubEnv("SIGMA_LIVE_ORDERS", "");
    vi.stubEnv("PLANE_URL", "https://plane.example");
    expect(liveOrdersEnabled()).toBe(false);
  });
});
