// Demo agent rules that the end-to-end flows do not reach: the funding rule, ADX and the 3-candle confirmation, a Smart
// Switch start on a range, and chat orders on the demo account (docs/specs/demo-mode.md sections 5 and 6).
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { setDemoDeps } from "../lib/demo/deps";
import { decideFunding, windowsOf } from "../lib/demo/agents/funding";
import { adxAtr, classify, regimeStart, stepRegime, type RegimeSim } from "../lib/demo/agents/regime";
import { createSession } from "../lib/demo/store";
import { deposit, newAccount, type Quote, type Quotes, type Symbol } from "../lib/demo/exchange";
import type { DemoAgent } from "../lib/demo/agents/types";
import type { GridSim } from "../lib/demo/agents/grid";
import { demoChatClose, demoChatExecute, mirrorPaper } from "../lib/demo/copilot";
import { emptyOrderState } from "../lib/copilot/order/handler";
import type { Session } from "../lib/copilot/engine";

const HOUR = 3_600_000;
let mark = 100;
function quote(symbol: Symbol): Quote {
  return { symbol, mark, index: mark, fundingRate1h: 0.00001, maxLeverage: 25, takerBps: 3.5, lotDecimals: 2, asOfMs: Date.now(), bids: [{ price: mark * 0.9999, size: 1e6 }], asks: [{ price: mark * 1.0001, size: 1e6 }] };
}
const quotes = (): Quotes => ({ SOL: quote("SOL") });

/** 4 h bars: a flat, choppy range (ADX low) of n bars ending before now. */
function rangeBars(n: number, now: number) {
  const end = Math.floor(now / (4 * HOUR)) * 4 * HOUR - 4 * HOUR;
  return Array.from({ length: n }, (_, i) => {
    const t = (end - (n - 1 - i) * 4 * HOUR) / 1000;
    const c = 100 + (i % 2 ? 1 : -1) * 0.8;
    return { time: t, open: 100, high: c + 1.2, low: c - 1.2, close: c, volume: 1 };
  });
}
/** 4 h bars rising steadily (ADX high). */
function trendBars(n: number, now: number) {
  const end = Math.floor(now / (4 * HOUR)) * 4 * HOUR - 4 * HOUR;
  return Array.from({ length: n }, (_, i) => {
    const t = (end - (n - 1 - i) * 4 * HOUR) / 1000;
    const c = 50 + i * 1.5;
    return { time: t, open: c - 1, high: c + 0.5, low: c - 1.2, close: c, volume: 1 };
  });
}

beforeEach(() => {
  mark = 100;
  setDemoDeps({
    reader: { quotes: async () => quotes() },
    funding: async (_s, nowMs) => ({ points: Array.from({ length: 200 }, (_, i) => ({ time: Math.floor(nowMs / 1000) - i * 3600, aprPct: 2 })) }),
    candles4h: async () => rangeBars(120, Date.now()),
  });
});
afterAll(() => setDemoDeps(null));

describe("demo funding rule (live BACKTEST_RULES)", () => {
  const now = Date.UTC(2026, 11, 8, 12);
  const pts = (apr: number, hours = 200) => Array.from({ length: hours }, (_, i) => ({ time: now / 1000 - i * 3600, aprPct: apr }));
  it("enters above 5 % a year on the 7-day average, stays out below, and on missing data", () => {
    expect(decideFunding(windowsOf(pts(6), now), false, now, null, null, null).action).toBe("enter");
    expect(decideFunding(windowsOf(pts(4), now), false, now, null, null, null).action).toBe("stay_out");
    expect(decideFunding(windowsOf(pts(6, 50), now), false, now, null, null, null).reason).toBe("insufficient_data");
  });
  it("in a trade: panic below -30 % over 24 h, holds a negative 7-day average for the 168 h minimum, then exits", () => {
    expect(decideFunding(windowsOf(pts(-40), now), true, now, now - HOUR, now, null).action).toBe("exit_now");
    expect(decideFunding(windowsOf(pts(-1), now), true, now, now - 10 * HOUR, now, null)).toMatchObject({ action: "hold", reason: "min_hold" });
    expect(decideFunding(windowsOf(pts(-1), now), true, now, now - 200 * HOUR, now, null)).toMatchObject({ action: "exit", reason: "below_exit" });
  });
});

describe("demo Smart Switch indicators", () => {
  it("reads a choppy range as range and a steady rise as trend, with 3 confirming candles", () => {
    const now = Date.now();
    const r = adxAtr(rangeBars(120, now));
    expect(r.adx.at(-1)!).toBeLessThan(20);
    expect(classify(r.adx)).toBe("range");
    const t = adxAtr(trendBars(120, now));
    expect(t.adx.at(-1)!).toBeGreaterThan(25);
    expect(classify(t.adx)).toBe("trend");
    expect(classify([30, 30])).toBe("unknown");
  });

  it("starts the Grid leg at the next hour after the first check on a range", async () => {
    const s = createSession("192.0.2.10");
    deposit(s.account, 30, Date.now(), "demo");
    const own = newAccount(Date.now());
    deposit(own, 20, Date.now(), "demo");
    const agent: DemoAgent = {
      agentId: "ag_" + randomUUID(), agentKey: "Agent1111111111111111111111111111111111111", strategyId: "regime", market: "SOL", preset: "standard",
      normalized: { strategyId: "regime", market: "SOL", preset: "standard", params: { bufferBps: 2000 }, amountMicro: "20000000" },
      state: "running", heldReason: null, createdAt: Date.now(), startedAt: Date.now(), stoppedAt: null, amountUsdc: 20, account: own,
      equityUsdc: 20, valuationAt: null, finalEquity: false, activity: [], withdrawn: false, revoked: false, sim: {}, request: "none",
    };
    s.agents.push(agent);
    regimeStart(agent, Date.now());
    const t0 = Math.floor(Date.now() / HOUR) * HOUR + 10 * 60_000;
    await stepRegime(s, agent, quotes(), t0);
    expect((agent.sim.regime as RegimeSim).reason).toBe("First check done. Next check within the hour.");
    await stepRegime(s, agent, quotes(), t0 + HOUR);
    const sim = agent.sim.regime as RegimeSim;
    expect(sim.mode).toBe("grid");
    const grid = agent.sim.grid as GridSim;
    expect(grid.lower).toBeLessThan(100);
    expect(grid.upper).toBeGreaterThan(100);
    expect(agent.activity.some((a) => a.text.startsWith("Grid started:"))).toBe(true);
  });
});

describe("demo chat orders (one balance for the ticket and the chat)", () => {
  function chatSession(): Session {
    return { id: randomUUID(), messages: [], answers: {}, orderState: emptyOrderState() } as unknown as Session;
  }

  it("places a chat draft on the demo account once, and closes it", async () => {
    const s = createSession("192.0.2.11");
    s.account.registered = true;
    deposit(s.account, 300, Date.now(), "demo");
    const session = chatSession();
    await mirrorPaper(s, session);
    // A demo starts with 1,000 virtual USDC in the account; 300 more were deposited here.
    expect(session.orderState.paper.cashUsdc).toBe("1300");
    const orderId = "ord_" + randomUUID();
    session.orderState.orders[orderId] = { fields: { symbol: "SOL", side: "long", size: { value: "50", unit: "usd_margin" }, leverage: "2", stopLoss: { value: "10", unit: "pct" } }, text: "long $50 SOL at 2x, stop loss 10%", createdAt: Date.now() } as never;
    const r = await demoChatExecute(s, session, orderId);
    expect(r?.status).toBe("filled");
    expect(s.account.positions[0]!.size).toBeCloseTo(1, 2);
    expect(s.account.triggers.find((t) => t.kind === "stop_loss")!.price).toBeCloseTo(90, 0);
    expect((await demoChatExecute(s, session, orderId))?.status).toBe("rejected");
    const closed = await demoChatClose(s, "pos_demo-SOL");
    expect(closed.ok).toBe(true);
    expect(s.account.positions).toHaveLength(0);
  });

  it("places a chat order beside a running agent (the agent trades in its own account)", async () => {
    const s = createSession("192.0.2.12");
    s.account.registered = true;
    deposit(s.account, 300, Date.now(), "demo");
    const own = newAccount(Date.now());
    s.agents.push({ agentId: "ag_" + randomUUID(), state: "running", account: own } as DemoAgent);
    const session = chatSession();
    const orderId = "ord_" + randomUUID();
    session.orderState.orders[orderId] = { fields: { symbol: "SOL", side: "long", size: { value: "50", unit: "usd_margin" } }, text: "long $50 SOL", createdAt: Date.now() } as never;
    const r = await demoChatExecute(s, session, orderId);
    expect(r?.status).toBe("filled");
    expect(s.account.positions).toHaveLength(1);
    expect(own.positions).toHaveLength(0);
  });
});

describe("demo Futures DCA after a long fill history (audit regression)", () => {
  it("still sees its take profit when the account fill list is at its cap", async () => {
    const { dcaStart, stepDca } = await import("../lib/demo/agents/dca");
    const s = createSession("192.0.2.13");
    s.account.registered = true;
    const own = newAccount(Date.now());
    deposit(own, 200, Date.now(), "demo");
    // 450 old fills fill the agent account's capped list (ids grow, the list keeps the last 400).
    for (let i = 0; i < 450; i++) own.fills.push({ id: String(own.nextId++), orderId: "x", symbol: "BTC", side: "buy", price: 1, size: 1, feeUsdc: 0, role: "taker", realizedUsdc: 0, at: 0, source: "manual", reason: "order" });
    own.fills.splice(0, own.fills.length - 400);
    const agent: DemoAgent = {
      agentId: "ag_" + randomUUID(), agentKey: "Agent1111111111111111111111111111111111111", strategyId: "futures-dca", market: "SOL", preset: "balanced",
      normalized: { strategyId: "futures-dca", market: "SOL", side: "long", shape: "balanced", params: { leverage: 2, stepBps: 100, stepScalePct: 100, adds: 8, baseWeight: 30, addWeight: 15, takeProfitBps: 120, stopLossBps: 1200 }, amountMicro: "200000000" },
      state: "running", heldReason: null, createdAt: Date.now(), startedAt: Date.now(), stoppedAt: null, amountUsdc: 200, account: own,
      equityUsdc: 200, valuationAt: null, finalEquity: false, activity: [], withdrawn: false, revoked: false, sim: {}, request: "none",
    };
    s.agents.push(agent);
    dcaStart(agent, Date.now());
    const { tick } = await import("../lib/demo/exchange");
    const t0 = Date.now();
    await stepDca(s, agent, quotes(), t0);
    expect(own.positions).toHaveLength(1);
    expect(s.account.positions).toHaveLength(0);
    mark = 101.5;
    tick(own, quotes(), t0 + 3000);
    await stepDca(s, agent, quotes(), t0 + 3000);
    const sim = agent.sim.dca as { roundNo: number; roundsSettled: number };
    expect(sim.roundsSettled).toBe(1);
    expect(sim.roundNo).toBe(2);
  });
});
