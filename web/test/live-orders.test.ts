import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeOrder, getSession } from "@/lib/copilot/engine";
import { draftOrder } from "@/lib/copilot/order/handler";
import { liveOrdersEnabled, placeLiveOrder } from "@/lib/copilot/order/live";
import { fixtureGet } from "@/lib/fixturePlane";
import type { Strategy } from "@/lib/types";

const strategies = fixtureGet<Strategy[]>("/v1/strategies");
const markets = fixtureGet("/v1/markets");
const plane = { sample: true, markets: async () => markets, strategies: async () => strategies } as unknown as Parameters<typeof executeOrder>[2];
const SIG = "5KTqQMEt9J6RaCXUpAzqnMJdnQjhiEzACHexsSMbTZNyKzpBRGmSxhvHemLg4WpBgYmz8ARHWS4nn8FiAfMNWzau";

function liveSession(id: string, orderId: string) {
  const s = getSession(id);
  draftOrder({ state: s.orderState, orderId, userText: "Long $50 SOL x3", markets, strategies, sample: true, now: Date.now(), execution: "live" });
  return s;
}

describe("live chat orders (ruling 12)", () => {
  beforeEach(() => {
    vi.stubEnv("SIGMA_LIVE_ORDERS", "1");
    vi.stubEnv("PLANE_URL", "https://plane.example");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("off unless both the switch and PLANE_URL are set (fail closed)", () => {
    expect(liveOrdersEnabled()).toBe(true);
    vi.stubEnv("SIGMA_LIVE_ORDERS", "");
    expect(liveOrdersEnabled()).toBe(false);
    vi.stubEnv("SIGMA_LIVE_ORDERS", "1");
    vi.stubEnv("PLANE_URL", "");
    expect(liveOrdersEnabled()).toBe(false);
  });

  it("no cookie: refused before any request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const r = await placeLiveOrder({ orderId: "ord_live0001", fields: {}, userText: "x", cookie: null });
    expect(r.kind).toBe("refused");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("filled: one request with the cookie and the order id as idempotency key, Solscan signature kept", async () => {
    const fetchMock = vi.fn(async () => Response.json({ data: { status: "filled", signature: SIG, fillPrice: "71.1" } }));
    vi.stubGlobal("fetch", fetchMock);
    const s = liveSession("live-test-filled-0001", "ord_live0002");
    const d = await executeOrder(s, "ord_live0002", plane, { cookie: "other=1; __Host-4lpha-session=abc" });
    expect(d?.status).toBe("filled");
    expect(d?.signature).toBe(SIG);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://plane.example/v1/sigma/orders");
    expect((init.headers as Record<string, string>).cookie).toBe("__Host-4lpha-session=abc");
    expect((init.headers as Record<string, string>)["idempotency-key"]).toBe("ord_live0002");
    const body = JSON.parse(String(init.body)) as { fields: { stopLoss?: { value: string } } };
    expect(body.fields.stopLoss?.value).toBe("10");
  });

  it("timeout: status unknown and the same draft is never sent again", async () => {
    const fetchMock = vi.fn(async () => {
      throw new DOMException("timeout", "TimeoutError");
    });
    vi.stubGlobal("fetch", fetchMock);
    const s = liveSession("live-test-timeout-0001", "ord_live0003");
    const first = await executeOrder(s, "ord_live0003", plane, { cookie: "other=1; __Host-4lpha-session=abc" });
    expect(first?.status).toBe("unknown");
    const second = await executeOrder(s, "ord_live0003", plane, { cookie: "other=1; __Host-4lpha-session=abc" });
    expect(second?.status).toBe("unknown");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refused by the plane: nothing placed, the draft may be tried again", async () => {
    const fetchMock = vi.fn(async () => Response.json({ error: { code: "cap_reached", message: "Daily order cap reached." } }, { status: 409 }));
    vi.stubGlobal("fetch", fetchMock);
    const s = liveSession("live-test-refused-0001", "ord_live0004");
    const d = await executeOrder(s, "ord_live0004", plane, { cookie: "other=1; __Host-4lpha-session=abc" });
    expect(d?.status).toBe("rejected");
    expect(d?.errors[0]?.message).toBe("Daily order cap reached.");
    expect(s.orderState.orders["ord_live0004"]?.sentAt).toBeUndefined();
  });

  it("switch turned off after drafting: the live draft is refused, not placed on paper", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const s = liveSession("live-test-off-0001", "ord_live0005");
    vi.stubEnv("SIGMA_LIVE_ORDERS", "0");
    const d = await executeOrder(s, "ord_live0005", plane, { cookie: "other=1; __Host-4lpha-session=abc" });
    expect(d?.status).toBe("rejected");
    expect(d?.execution).toBe("live");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("live drafts never take the side or the market from the model (ruling 11)", () => {
  const draft = (userText: string, proposed: unknown, execution: "live" | "paper", pageMarket?: string) =>
    draftOrder({ state: getSession(`s-guess-${Math.random()}`).orderState, orderId: "ord_guess0001", userText, proposed, markets, strategies, sample: true, now: Date.now(), execution, pageMarket });

  it("refuses a live draft whose side only the model gave; the paper draft keeps the model's mapping", () => {
    const live = draft("$50 SOL x3", { side: "long" }, "live");
    expect(live.status).toBe("invalid");
    expect(live.errors.map((e) => e.code)).toContain("missing_side");
    const paper = draft("$50 SOL x3", { side: "long" }, "paper");
    expect(paper.status).toBe("draft");
    expect(paper.order?.side).toBe("long");
  });

  it("refuses a live draft whose market only the model gave, unless it is the page the user is on", () => {
    const live = draft("long $50 at 3x leverage", { symbol: "SOL" }, "live");
    expect(live.status).toBe("invalid");
    expect(live.errors.map((e) => e.code)).toContain("missing_symbol");
    expect(draft("long $50 at 3x leverage", { symbol: "SOL" }, "live", "BTC").status).toBe("invalid");
    const onPage = draft("long $50 at 3x leverage", { symbol: "SOL" }, "live", "sol");
    expect(onPage.status).toBe("draft");
    expect(onPage.order?.symbol).toBe("SOL");
  });

  it("a live draft with the side and the market in the user's words is unchanged", () => {
    const d = draft("Long $50 SOL x3", { side: "long", symbol: "SOL" }, "live");
    expect(d.status).toBe("draft");
    expect(d.order?.side).toBe("long");
  });

  it("refuses a live draft from a question that names a side; the paper draft still shows the card", () => {
    for (const text of ["should I long $50 SOL x3?", "Long $50 SOL x3?", "what if I long $50 SOL x3"]) {
      const live = draft(text, { side: "long", symbol: "SOL" }, "live");
      expect([text, live.status]).toEqual([text, "invalid"]);
      expect(live.errors.map((e) => e.code)).toContain("not_an_order");
    }
    expect(draft("should I long $50 SOL x3?", { side: "long", symbol: "SOL" }, "paper").status).toBe("draft");
  });
});
