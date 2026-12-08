import { beforeEach, describe, expect, it, vi } from "vitest";
import { setupIntent, trySetupPick } from "@/lib/copilot/setupChat";
import { candidatesFor, clearAnalyzeCacheForTest } from "@/lib/copilot/analyze";
import { bestMarketFor, PICK_MARKETS, positiveSetups, setupHref } from "@/lib/strategyPicks";
import { getSessionForTest, type PlaneReads } from "@/lib/copilot/engine";
import type { CopilotEvent } from "@/lib/types";
import type { LlmClient } from "@/lib/llm";

beforeEach(() => clearAnalyzeCacheForTest());

describe("setup requests in chat", () => {
  it("reads the agent and the market, current or old names", () => {
    expect(setupIntent("Set up Arbitrage on SOL")).toEqual({ strategy: "neutral-carry", market: "SOL" });
    expect(setupIntent("set up neutral carry on eth")).toEqual({ strategy: "neutral-carry", market: "ETH" });
    expect(setupIntent("Start Grid on HYPE")).toEqual({ strategy: "grid", market: "HYPE" });
    expect(setupIntent("I want to deposit and run Smart Switch on BTC")).toEqual({ strategy: "regime", market: "BTC" });
    expect(setupIntent("Set up an Arbitrage agent for me")).toEqual({ strategy: "neutral-carry", market: null });
    expect(setupIntent("Deploy Futures DCA on SOL")).toEqual({ strategy: "futures-dca", market: "SOL" });
    // The agent card's Set up button sends a select.
    expect(setupIntent("anything", { strategyId: "grid", market: "eth" })).toEqual({ strategy: "grid", market: "ETH" });
  });

  it("leaves questions and plain orders to the normal turn", () => {
    expect(setupIntent("How does Smart Switch choose what to run?")).toBeNull();
    expect(setupIntent("How does Arbitrage work?")).toBeNull();
    expect(setupIntent("Set up a SOL position for me")).toBeNull();
    expect(setupIntent("Is Grid worth it on SOL?")).toBeNull();
    expect(setupIntent("Set up Grid or Arbitrage on SOL")).toBeNull();
  });
});

describe("positive setups for all four agents", () => {
  it("Arbitrage and Smart Switch offer rows with a positive 2026 APR, Arbitrage its yearly history when none", () => {
    for (const m of PICK_MARKETS) for (const r of positiveSetups("regime", m)) expect(r.apr).toBeGreaterThan(0);
    for (const m of ["SOL", "ETH", "HYPE"]) for (const r of positiveSetups("neutral-carry", m)) expect(r.apr).toBeGreaterThan(0);
    // BTC's Arbitrage rows were all negative in the 2026 replay: the levels whose 2023 to 2026 average is positive.
    const btc = positiveSetups("neutral-carry", "BTC");
    expect(btc.length).toBeGreaterThan(0);
    for (const r of btc) {
      const v = Object.values(r.annualHistory);
      expect(v.reduce((a, b) => a + b, 0) / v.length).toBeGreaterThan(0);
    }
    expect(positiveSetups("neutral-carry", "SOL").length).toBeGreaterThan(0);
  });

  it("links to the agent's own settings page with the setup, never the hire popup", () => {
    const carry = positiveSetups("neutral-carry", "SOL")[0]!;
    expect(setupHref(carry)).toMatch(/^\/strategies\/neutral-carry\?strategy=neutral-carry&market=SOL&preset=[a-z-]+&leverage=1$/);
    const grid = positiveSetups("grid", "SOL")[0]!;
    expect(setupHref(grid)).toMatch(/^\/deploy\/grid\?strategy=grid&market=SOL/);
    expect(candidatesFor("regime", "HYPE")[0]!.href).toMatch(/^\/strategies\/regime-switch\?strategy=regime&market=HYPE/);
  });

  it("without a market, the best positive market for that agent", () => {
    const m = bestMarketFor("neutral-carry");
    expect(PICK_MARKETS).toContain(m);
    expect(m).not.toBe("BTC");
  });
});

function fakePlane(): PlaneReads {
  const H = 3_600_000;
  const bars = (n: number, step: number) =>
    Array.from({ length: n }, (_, i) => {
      const c = 100 * (1 + (i - n) * 0.0005);
      return { t: new Date(Date.UTC(2026, 10, 1) + i * step).toISOString(), o: String(c), h: String(c * 1.005), l: String(c * 0.995), c: String(c), v: "1000" };
    });
  return {
    sample: true,
    liveMarkets: true,
    universe: async () => ({
      source: "phoenix",
      asOf: "2026-12-07T00:00:00Z",
      markets: [
        { symbol: "SOL", name: "Solana", price: 100, change24hPct: 1, volume24hUsd: 1e7, openInterestUsd: 1e6, maxLeverage: 25, fundingHourlyPct: 0.001 },
        { symbol: "DOGE", name: "Dogecoin", price: 0.1, change24hPct: 1, volume24hUsd: 1e6, openInterestUsd: 1e5, maxLeverage: 10, fundingHourlyPct: 0.001 },
      ],
      collateral: [],
    }),
    markets: async () => [],
    strategies: async () => [],
    funding: async () => null,
    candles: async (symbol: string, tf: "1h" | "4h" | "1d" = "4h") => ({ symbol, interval: tf, bars: bars(120, tf === "1h" ? H : tf === "4h" ? 4 * H : 24 * H) }),
  } as unknown as PlaneReads;
}

describe("the setup card", () => {
  it("answers 'Set up Arbitrage on SOL' with one card: the pick, two alternatives and links", async () => {
    const chat = vi.fn(async () => ({ content: "", toolCalls: [{ id: "c1", name: "submit_setup_pick", arguments: JSON.stringify({ setup: "A", read: "Funding pays shorts on 4h, so the buffer level matters most." }) }] }));
    const events: CopilotEvent[] = [];
    const session = getSessionForTest(undefined);
    const handled = await trySetupPick(session, "Set up Arbitrage on SOL", undefined, { chat } as unknown as LlmClient, fakePlane(), (e) => events.push(e));
    expect(handled).toBe(true);
    const block = events.find((e) => e.type === "block") as Extract<CopilotEvent, { type: "block" }>;
    expect(block.blockType).toBe("setup");
    const data = block.data as { strategyName: string; market: string; pick: { href: string; backtest: Record<string, string> }; alternatives: unknown[]; read: string };
    expect(data.strategyName).toBe("Arbitrage");
    expect(data.market).toBe("SOL");
    expect(data.pick.href).toMatch(/^\/strategies\/neutral-carry\?/);
    expect(data.pick.backtest["Backtest APR"]).toMatch(/^\+/);
    expect(data.alternatives.length).toBeLessThanOrEqual(2);
    expect(data.read).toContain("buffer");
    // No step-by-step questions.
    expect(events.some((e) => e.type === "question")).toBe(false);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it("says agents run on the four markets when another market is named", async () => {
    const chat = vi.fn();
    const events: CopilotEvent[] = [];
    const handled = await trySetupPick(getSessionForTest(undefined), "Set up Grid on DOGE", undefined, { chat } as unknown as LlmClient, fakePlane(), (e) => events.push(e));
    expect(handled).toBe(true);
    const text = events.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text).join("");
    expect(text).toContain("BTC, ETH, SOL and HYPE only");
    expect(chat).not.toHaveBeenCalled();
  });

  it("says so when the market had no positive setup", async () => {
    const events: CopilotEvent[] = [];
    await trySetupPick(getSessionForTest(undefined), "Set up Smart Switch on ETH", undefined, { chat: vi.fn() } as unknown as LlmClient, fakePlane(), (e) => events.push(e));
    const text = events.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text).join("");
    expect(text).toContain("No Smart Switch setup on ETH had a positive 2026 backtest.");
  });

  it("is not a setup request: the normal turn runs", async () => {
    expect(await trySetupPick(getSessionForTest(undefined), "How does Grid work?", undefined, { chat: vi.fn() } as unknown as LlmClient, fakePlane(), () => {})).toBe(false);
  });
});
