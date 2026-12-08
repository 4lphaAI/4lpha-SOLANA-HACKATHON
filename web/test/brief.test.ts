import { describe, expect, it } from "vitest";
import { briefForModel, buildBrief, funding7dApr } from "@/lib/copilot/brief";
import { agentHistory, agentCard } from "@/lib/copilot/cards";
import { quotaEvent } from "@/lib/copilot/llm-guard";
import { resolvePlaybook } from "@/lib/copilot/playbooks/index";
import { outputViolation } from "@/lib/copilot/security";
import { SYSTEM_PROMPT } from "@/lib/copilot/prompt";
import type { Market, Strategy } from "@/lib/types";

// Mock series: 80 bars of 4h candles falling from 100 by 0.5 a bar, then the last bar up.
const bars = Array.from({ length: 80 }, (_, i) => {
  const c = 100 - i * 0.5;
  return { t: new Date(Date.UTC(2026, 10, 1) + i * 4 * 3600_000).toISOString(), o: String(c + 0.3), h: String(c + 0.8), l: String(c - 0.8), c: String(c) };
});
const candles = { symbol: "SOL", interval: "4h", bars };
const market: Market = {
  symbol: "SOL",
  markPrice: "60.5",
  fundingRate1h: "0.0000114155",
  fundingApr: "0.1",
  dayVolumeUsd: "6400000",
  openInterestUsd: "1500000",
  maxLeverage: 25,
  collateral: { accepted: true, symbol: "SOL", marginDiscountBps: 2000, perTraderCap: "1000", globalRoom: "1" },
  asOf: "2026-12-06T15:00:00.000Z",
};
const hourly = (rate: string, n: number) => ({ symbol: "SOL", interval: "1h", points: Array.from({ length: n }, (_, i) => ({ t: String(i), rate })) });
const carry = { id: "neutral-carry", markets: ["SOL", "BTC", "ETH", "HYPE"] } as unknown as Strategy;

describe("market brief", () => {
  it("builds price, changes, chart points and rows from plane data", () => {
    const b = buildBrief({ symbol: "SOL", markets: [market], candles, funding: hourly("0.00001", 168), carry, live: true });
    expect(b.price).toBe("60.50");
    expect(b.chart.points).toHaveLength(42);
    expect(b.chart.points.at(-1)).toBe(60.5);
    // 6 bars of 4h back: close 63.5 -> 60.5
    expect(b.change24h?.value).toBe("-4.7 %");
    expect(b.change24h?.tone).toBe("loss");
    expect(b.trend.state).toBe("down");
    expect(b.carry.state).toBe("met");
    expect(b.rows.find((r) => r.label === "Funding now, a year")?.value).toBe("10.0 %");
    expect(b.rows.find((r) => r.label === "Volume 24h")?.value).toBe("$6.4M");
    expect(b.actions[0]?.send?.select).toEqual({ strategyId: "neutral-carry", market: "SOL" });
  });

  it("reads 7-day funding from hourly points and refuses short history", () => {
    expect(funding7dApr(hourly("0.00001", 168), "SOL").apr).toBeCloseTo(0.0876, 4);
    expect(funding7dApr(hourly("0.00001", 100), "SOL").apr).toBeNull();
    expect(funding7dApr({ symbol: "BTC", interval: "1h", points: [] }, "SOL").apr).toBeNull();
    // Daily points: 7 of them are 7 days.
    expect(funding7dApr({ symbol: "SOL", points: Array.from({ length: 7 }, () => ({ t: "d", rate: "0.00001" })) }, "SOL").apr).toBeCloseTo(0.0876, 4);
  });

  it("missing data stays unknown and the carry state is unknown", () => {
    const b = buildBrief({ symbol: "SOL", markets: null, candles: null, funding: null, carry, live: true });
    expect(b.price).toBeNull();
    expect(b.change7d).toBeNull();
    expect(b.carry.state).toBe("unknown");
    expect(b.trend.state).toBe("unknown");
    expect(b.rows.every((r) => r.value === "unknown" || r.label.startsWith("Trend"))).toBe(true);
  });

  it("tells the model the source and never asks for a forecast", () => {
    const m = briefForModel(buildBrief({ symbol: "SOL", markets: [market], candles, funding: null, carry, live: false }));
    expect(m.dataSource).toBe("sample");
    expect(String(m.note)).toMatch(/Never predict a price/);
  });
});

describe("agent card history", () => {
  const bt = { markets: [{ symbol: "SOL", from: "2023-05-12", to: "2026-12-03", fundingSource: "hyperliquid", byYear: { "2023": "0.096", "2024": "0.276", "2026": "0.013" }, apr: "0.113", maxDrawdown: "0.019" }] };
  it("labels the latest year as to date and keeps the proxy source", () => {
    const h = agentHistory(bt, "neutral-carry")!.SOL!;
    expect(h.stats.map((s) => s.value)).toEqual(["+11.3 %", "1.9 %", "+1.3 %"]);
    expect(h.byYear.at(-1)?.label).toBe("2026*");
    expect(h.note).toMatch(/Hyperliquid funding as proxy/);
  });
  it("has no history for Grid", () => {
    expect(agentHistory(bt, "grid")).toBeUndefined();
  });
  it("rides on the agent card only when given", () => {
    const s = { id: "neutral-carry", name: "Neutral Carry", tagline: "t", markets: ["SOL"], defaultMarket: "SOL", minAmountMicro: "1", maxAmountMicro: "2", fees: { venueMakerBps: 0, venueTakerBps: 0, builderBps: null }, presets: [], permissions: [] } as unknown as Strategy;
    expect(agentCard(s, "SOL").history).toBeUndefined();
    expect(agentCard(s, "SOL", agentHistory(bt, "neutral-carry")).history?.SOL).toBeDefined();
  });
});

describe("free-message counter", () => {
  it("reports what is left of the guest quota, never below zero", () => {
    expect(quotaEvent({ turns: 1 }, true)).toEqual({ type: "quota", limit: 3, remaining: 2, enforced: true, signedIn: false });
    expect(quotaEvent({ turns: 9 }, false)).toMatchObject({ remaining: 0, enforced: false });
  });
});

describe("market questions", () => {
  it("route to the market view, unless they are about an agent", () => {
    expect(resolvePlaybook("Should I long ETH?").name).toBe("market_view");
    expect(resolvePlaybook("Phân tích thị trường SOL giúp tôi").name).toBe("market_view");
    expect(resolvePlaybook("Is a 500 USDC Neutral Carry on SOL worth it now?").name).toBe("carry_worth_it");
    expect(resolvePlaybook("How does the carry short the perp?").name).not.toBe("market_view");
  });

  it("a typical analysis answer is not mistaken for a prompt leak", () => {
    const answer =
      "**SOL is in a strong 4h downtrend while funding pays shorts.**\n\n| | Long | Short | Delta-neutral carry |\n|---|---|---|---|\n| With the 4h trend | No | Yes | Not needed |\n\n**Why**\nADX 46.6 with EMA 20 below EMA 50 reads as a strong downtrend. What it means for a long, a short and a delta-neutral carry differs.\n\n**Risks**\n- Funding can turn negative.\n\n**Next step**\nCheck the Neutral Carry history on SOL.";
    expect(outputViolation(answer, SYSTEM_PROMPT)).toBeUndefined();
  });
});
