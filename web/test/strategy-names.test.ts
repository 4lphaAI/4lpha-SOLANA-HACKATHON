import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { agentCard, currentNames, strategyDisplayName } from "@/lib/copilot/cards";
import { SYSTEM_PROMPT } from "@/lib/copilot/prompt";
import { AGENT_MARKETS } from "@/lib/copilot/markets";
import type { Strategy } from "@/lib/types";

// Operator, 2026-12-07: Arbitrage and Smart Switch are the names; Neutral Carry and Regime Switch are old names.
describe("strategy names", () => {
  it("shows the current name by id, whatever the plane sends", () => {
    expect(strategyDisplayName("neutral-carry", "Neutral Carry")).toBe("Arbitrage");
    expect(strategyDisplayName("regime", "Regime Switch")).toBe("Smart Switch");
    expect(strategyDisplayName("regime-switch")).toBe("Smart Switch");
    expect(strategyDisplayName("futures-dca")).toBe("Futures DCA");
    expect(strategyDisplayName("something-new", "Regime Switch v2")).toBe("Smart Switch v2");
    expect(currentNames("Runs Grid in ranges and Neutral Carry in trends, like Regime Switch.")).toBe("Runs Grid in ranges and Arbitrage in trends, like Smart Switch.");
  });

  it("an agent card built from an old-named plane strategy shows the new names", () => {
    const s = JSON.parse(readFileSync("fixtures/strategies.json", "utf8")) as { data?: Strategy[] } | Strategy[];
    const list = Array.isArray(s) ? s : s.data ?? [];
    const carry = { ...list.find((x) => x.id === "neutral-carry")!, name: "Neutral Carry", tagline: "Neutral Carry earns funding." };
    const card = agentCard(carry, "SOL");
    expect(card.name).toBe("Arbitrage");
    expect(card.tagline).toBe("Arbitrage earns funding.");
  });

  it("the copilot's fixtures no longer carry the old names", () => {
    for (const f of ["fixtures/strategies.json", "fixtures/strategies-regime-backtest.json"]) {
      const text = readFileSync(f, "utf8");
      expect(text).not.toMatch(/Neutral Carry|Regime Switch/);
    }
  });
});

describe("the system prompt knows 4lpha", () => {
  it("names the four agents, maps the old names and the markets", () => {
    for (const name of ["Arbitrage", "Grid", "Smart Switch", "Futures DCA"]) expect(SYSTEM_PROMPT).toContain(name);
    expect(SYSTEM_PROMPT).toContain("Neutral Carry / neutral-carry = Arbitrage");
    expect(SYSTEM_PROMPT).toContain("Regime Switch / regime = Smart Switch");
    expect(SYSTEM_PROMPT).toContain("agents = BTC, ETH, SOL, HYPE only");
    expect(SYSTEM_PROMPT).toContain("top 50 Phoenix markets");
    expect(AGENT_MARKETS).toEqual(["BTC", "ETH", "SOL", "HYPE"]);
  });

  it("uses the old names only in that mapping line", () => {
    const lines = SYSTEM_PROMPT.split("\n").filter((l) => /Neutral Carry|Regime Switch/.test(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^- Old names/);
  });
});
