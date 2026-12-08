import { describe, expect, it } from "vitest";
import strategiesFx from "@/fixtures/strategies.json";
import { carrySignalCard, nextStepsCard } from "@/lib/copilot/cards";
import type { Strategy } from "@/lib/types";

const s = (strategiesFx as { data: Strategy[] }).data.find((x) => x.id === "neutral-carry")!;
const series = (rate: string, n: number, symbol = "SOL") => ({ symbol, points: Array.from({ length: n }, (_, i) => ({ t: `2026-11-${10 + i}`, rate })) });

describe("carry signal", () => {
  it("met when 7-day average is above 5 % a year", () => {
    const c = carrySignalCard(series("0.00001", 7), "SOL", s); // 8.76 % a year
    expect(c.state).toBe("met");
    expect(c.actions[0]?.primary).toBe(true);
    expect(c.actions[0]?.send?.select).toEqual({ strategyId: "neutral-carry", market: "SOL" });
  });
  it("not met below the threshold", () => {
    expect(carrySignalCard(series("0.000001", 7), "SOL", s).state).toBe("not_met");
  });
  it("unknown with too little data or another symbol's series", () => {
    expect(carrySignalCard(series("0.00001", 3), "SOL", s).state).toBe("unknown");
    expect(carrySignalCard(series("0.00001", 7, "SOL"), "BTC", s).state).toBe("unknown");
  });
});

describe("next steps", () => {
  it("dedupes, caps at 3, one primary", () => {
    const c = nextStepsCard(["set_up", "deposit_and_run", "set_up", "history", "signal"], s, "SOL");
    expect(c.actions).toHaveLength(3);
    expect(c.actions.filter((a) => a.primary)).toHaveLength(1);
  });
});

import { trendCard } from "@/lib/copilot/cards";
import { readTrend, type Bar } from "@/lib/copilot/trend";

const mk = (f: (i: number) => number, n = 120, symbol = "SOL") => ({
  symbol,
  bars: Array.from({ length: n }, (_, i): Bar => {
    const c = f(i), o = f(Math.max(0, i - 1));
    return { t: String(i), o: String(o), h: String(Math.max(o, c) * 1.003), l: String(Math.min(o, c) * 0.997), c: String(c) };
  }),
});

describe("trend", () => {
  it("up, down, range and unknown", () => {
    expect(readTrend(mk((i) => 100 * 1.01 ** i).bars).trend).toBe("up");
    expect(readTrend(mk((i) => 100 * 0.99 ** i).bars).trend).toBe("down");
    expect(readTrend(mk((i) => 100 + 3 * Math.sin(i / 2)).bars).trend).toBe("range");
    expect(readTrend(mk((i) => 100 + i, 20).bars).trend).toBe("unknown");
  });
  it("card links out to Phoenix and never to another market's data", () => {
    const up = trendCard(mk((i) => 100 * 1.01 ** i), "SOL", s);
    expect(up.actions[0]).toMatchObject({ href: "https://phoenix.trade/", primary: true });
    expect(up.actions.filter((a) => a.primary)).toHaveLength(1);
    expect(trendCard(mk((i) => 100 * 1.01 ** i), "BTC", s).state).toBe("unknown");
  });
});

import { fixtureGet } from "@/lib/fixturePlane";
import { runLoop, getSession, type PlaneReads } from "@/lib/copilot/engine";
import type { LlmClient } from "@/lib/llm";
import type { CopilotEvent } from "@/lib/types";

describe("no invented data", () => {
  it("fixtures never answer BTC with SOL data", () => {
    expect(() => fixtureGet("/v1/markets/BTC/funding?source=phoenix")).toThrow();
    expect(() => fixtureGet("/v1/markets/BTC/candles?interval=4h")).toThrow();
  });
  it("sample mode tags tool results and cards", async () => {
    let n = 0;
    const client: LlmClient = {
      chat: async () =>
        n++ === 0
          ? { content: "", toolCalls: [{ id: "c1", name: "carry_signal", arguments: '{"symbol":"SOL"}' }] }
          : { content: "ok", toolCalls: [] },
    } as unknown as LlmClient;
    const plane = {
      sample: true,
      strategies: async () => [s],
      funding: async () => ({ symbol: "SOL", points: [] }),
    } as unknown as PlaneReads;
    const events: CopilotEvent[] = [];
    const session = getSession(undefined);
    session.messages.push({ role: "user", content: "signal?" });
    await runLoop(session, client, plane, (e) => events.push(e));
    const card = events.find((e) => e.type === "signal_card");
    expect(card && card.type === "signal_card" && card.card.notes[0]).toMatch(/Sample data/);
    const tool = session.messages.find((m) => m.role === "tool");
    expect(String(tool?.content)).toContain('"dataSource":"sample"');
  });
});

describe("carry signal on hourly funding", () => {
  const s = { id: "neutral-carry", name: "Neutral Carry", markets: ["SOL"], defaultMarket: "SOL" } as unknown as import("@/lib/types").Strategy;
  const hourly = (rate: string, n: number) => ({ symbol: "SOL", interval: "1h", points: Array.from({ length: n }, (_, i) => ({ t: String(i), rate })) });
  it("averages the last 168 hours, not the last 7 points", () => {
    const pts = hourly("0.000001", 168);
    pts.points.splice(-7, 7, ...Array.from({ length: 7 }, (_, i) => ({ t: `x${i}`, rate: "0.001" })));
    const c = carrySignalCard(pts, "SOL", s);
    expect(c.rows.find((r) => r.label === "Days of data")?.value).toBe("7 of 7");
    expect(c.rows.find((r) => r.label === "Source")?.value).toBe("Phoenix funding, hourly");
    // 7 hot hours out of 168 move the average, but it is not the hot rate itself.
    expect(c.rows[0]?.value).not.toBe("876.0 % a year");
  });
  it("needs six days of hourly data", () => {
    expect(carrySignalCard(hourly("0.00001", 100), "SOL", s).state).toBe("unknown");
    expect(carrySignalCard(hourly("0.00001", 150), "SOL", s).state).toBe("met");
  });
});
