// Arbitrage's Ask AI on the Grid and Futures DCA pattern (operator, 2026-12-07): it offers only the safety levels whose
// saved 2026 replay came out positive, Analyze asks the server for the model's pick, "AI pick" marks only that pick,
// Details start closed, and "Use this setup" fills the Manual form at the 10 USDC minimum. BTC had no positive level.
import { afterEach, describe, expect, it, vi } from "vitest";
import CarryDetailScreen from "../components/design/CarryDetail.jsx";
import { positiveSetups } from "../lib/strategyPicks";

afterEach(() => { vi.unstubAllGlobals(); });

function screenAt(state = {}) {
  const screen = new CarryDetailScreen({ availableUsdc: 30 });
  screen.setState = (patch) => { Object.assign(screen.state, typeof patch === "function" ? patch(screen.state) : patch); };
  Object.assign(screen.state, { mode: "ai", ...state });
  return screen;
}

describe("Arbitrage Ask AI", () => {
  it("shows the best positive level on SOL with two others, Details closed and no AI pick yet", () => {
    const screen = screenAt();
    const v = screen.renderVals();
    const best = positiveSetups("neutral-carry", "SOL")[0];
    expect(v.isAi).toBe(true);
    expect(v.ai.title).toBe(best.label);
    expect(v.ai.apr).toMatch(/^\+/);
    expect(v.ai.isPick).toBe(false);
    expect(v.showDetails).toBe(false);
    expect(v.more).toHaveLength(2);
    expect(v.aiEmpty).toBe("");
    expect(v.analyzeLabel).toBe("Analyze SOL");
    expect(v.aiIntro).toBe("Analyze reads trend, volatility and funding on SOL-PERP and picks from the setups below.");
    expect(v.ai.rows.map((r) => r.label)).toEqual(["USDC buffer", "Buffer covers a rise of", "Phoenix 7d funding", "Leverage"]);
    // Another level from the row below.
    v.more[0].pick();
    expect(screen.renderVals().ai.title).toBe(v.more[0].title);
  });

  it("BTC (no positive 2026 level) still offers levels from their yearly history, so Analyze stays open", () => {
    const v = screenAt({ market: "BTC" }).renderVals();
    expect(v.ai).not.toBeNull();
    expect(v.aiEmpty).toBe("");
  });

  it("takes the model's pick from Analyze and fills the Manual form with it", async () => {
    const calls = [];
    vi.stubGlobal("fetch", async (url, init) => {
      calls.push([url, JSON.parse(init.body)]);
      return { ok: true, json: async () => ({ data: { pick: { id: "standard@1", preset: "standard" }, read: "Funding pays shorts on 4h.", expiresInMs: 30 * 60_000 } }) };
    });
    const screen = screenAt({ market: "ETH" });
    await screen.renderVals().analyze();
    expect(calls).toEqual([["/api/copilot/analyze", { kind: "strategy", strategy: "neutral-carry", market: "ETH" }]]);
    let v = screen.renderVals();
    expect([v.ai.title, v.ai.isPick, v.aiRead]).toEqual(["Standard · 20% buffer", true, "Funding pays shorts on 4h."]);
    expect(v.showDetails).toBe(false);
    v.useAi();
    v = screen.renderVals();
    expect([screen.state.mode, v.ticket.level, v.ticket.amount, v.m.id]).toEqual(["manual", "standard", "10", "ETH"]);
  });

  it("refuses a pick the page does not offer", async () => {
    vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => ({ data: { pick: { id: "standard@1" }, read: "x", expiresInMs: 1000 } }) }));
    const screen = screenAt({ market: "HYPE" });
    await screen.renderVals().analyze();
    expect(screen.state.aiError).toBe("The analysis is unavailable right now. Try again in a minute.");
    expect(screen.renderVals().ai.isPick).toBe(false);
  });

  it("opens a Marketplace link in Ask AI on its own level", () => {
    const screen = screenAt({ mode: "manual" });
    screen.openSetup({ strategy: "neutral-carry", market: "HYPE", preset: "conservative-hype", leverage: 1 }, "ai");
    const v = screen.renderVals();
    expect([screen.state.mode, v.m.id, v.ai.title]).toEqual(["ai", "HYPE", "Conservative · 35% buffer"]);
  });
});
