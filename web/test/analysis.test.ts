import { describe, expect, it } from "vitest";
import { atrSeries, changeOver, fundingAverages, fundingPayer, HOUR_MS, levelFrom, multiTrend, toBars, volatility, volumeChange24h, windowLevel, type NumBar } from "@/lib/copilot/analysis";
import { adx, type Bar } from "@/lib/copilot/trend";
import { briefForModel, buildBrief } from "@/lib/copilot/brief";
import type { Market } from "@/lib/types";

const T0 = Date.UTC(2026, 10, 1);
const nb = (i: number, stepH: number, h: number, l: number, c: number, v: number | null = null): NumBar => ({ t: T0 + i * stepH * HOUR_MS, h, l, c, v });
const raw = (i: number, stepH: number, h: number, l: number, c: number, v?: number): Bar => ({
  t: new Date(T0 + i * stepH * HOUR_MS).toISOString(),
  o: String(c),
  h: String(h),
  l: String(l),
  c: String(c),
  ...(v === undefined ? {} : { v: String(v) }),
});

describe("ATR and ADX", () => {
  it("Wilder ATR on a hand-checked series", () => {
    // True ranges 2, 2, 4, 1. ATR(3): (2 + 2 + 4) / 3, then (8/3 * 2 + 1) / 3.
    const bars = [
      { h: 10, l: 8, c: 9 },
      { h: 11, l: 9, c: 10 },
      { h: 12, l: 10, c: 11 },
      { h: 14, l: 10, c: 13 },
      { h: 13, l: 12, c: 12.5 },
    ];
    const a = atrSeries(bars, 3);
    expect(a).toHaveLength(2);
    expect(a[0]).toBeCloseTo(8 / 3, 10);
    expect(a[1]).toBeCloseTo(19 / 9, 10);
    expect(atrSeries(bars.slice(0, 3), 3)).toEqual([]);
  });

  it("ADX is 100 on a steady one-way move and low on a back-and-forth market", () => {
    const up = Array.from({ length: 40 }, (_, i) => ({ h: i + 1, l: i, c: i + 0.5 }));
    expect(adx(up)).toBeCloseTo(100, 6);
    const chop = Array.from({ length: 60 }, (_, i) => (i % 2 ? { h: 11, l: 9, c: 10 } : { h: 10.5, l: 8.5, c: 9.5 }));
    expect(adx(chop)).toBeLessThan(20);
  });
});

describe("volatility state", () => {
  const flat = (n: number) => Array.from({ length: n }, (_, i) => nb(i, 4, 101, 99, 100));
  it("constant range is normal, with ATR as a share of price", () => {
    const v = volatility(flat(200));
    expect(v.atrPct).toBeCloseTo(0.02, 10);
    expect(v.avgAtrPct).toBeCloseTo(0.02, 10);
    expect(v.avgDays).toBe(30);
    expect(v.state).toBe("normal");
  });
  it("wider recent bars are expanding, narrower are compressing", () => {
    const wide = [...flat(190), ...Array.from({ length: 10 }, (_, i) => nb(190 + i, 4, 104, 96, 100))];
    expect(volatility(wide).state).toBe("expanding");
    const narrow = [...flat(190), ...Array.from({ length: 30 }, (_, i) => nb(190 + i, 4, 100.2, 99.8, 100))];
    expect(volatility(narrow).state).toBe("compressing");
  });
  it("short history gives the ATR now but an unknown state", () => {
    const v = volatility(flat(50));
    expect(v.atrPct).toBeCloseTo(0.02, 10);
    expect(v.state).toBe("unknown");
    expect(volatility([]).state).toBe("unknown");
  });
});

describe("reference levels and changes", () => {
  // 1h bars 0..47: high i + 1, low i, close i + 0.5.
  const h1 = Array.from({ length: 48 }, (_, i) => nb(i, 1, i + 1, i, i + 0.5, i < 24 ? 10 : 15));
  it("window high and low with the price's distance to each", () => {
    const l = windowLevel(h1, 24 * HOUR_MS, 47.5)!;
    expect(l.high).toBe(48);
    expect(l.low).toBe(24);
    expect(l.fromHigh).toBeCloseTo(47.5 / 48 - 1, 12);
    expect(l.fromLow).toBeCloseTo(47.5 / 24 - 1, 12);
  });
  it("refuses a window the bars do not cover, and falls back to a coarser series", () => {
    expect(windowLevel(h1, 7 * 24 * HOUR_MS, 47.5)).toBeNull();
    const h4 = Array.from({ length: 60 }, (_, i) => nb(i - 12, 4, 100 + i, 50 + i, 75 + i));
    const l = levelFrom([h1, h4], 7 * 24 * HOUR_MS, 120)!;
    expect(l.high).toBe(159);
    expect(l.low).toBe(50 + 18);
  });
  it("change over a window and 1h volume vs the prior 24 hours", () => {
    expect(changeOver(h1, 24 * HOUR_MS)).toBeCloseTo(47.5 / 23.5 - 1, 12);
    expect(volumeChange24h(h1)).toBeCloseTo(0.5, 12);
    expect(volumeChange24h(h1.map((b) => ({ ...b, v: null })))).toBeNull();
    expect(volumeChange24h(h1.slice(10))).toBeNull();
  });
  it("parses plane bars and drops broken ones", () => {
    expect(toBars([raw(1, 1, 2, 1, 1.5, 7), { t: "x", o: "1", h: "1", l: "1", c: "1" }, raw(0, 1, 2, 1, 1.5)])).toEqual([nb(0, 1, 2, 1, 1.5), nb(1, 1, 2, 1, 1.5, 7)]);
  });
});

describe("funding by period", () => {
  it("averages 24h, 3d and 7d of hourly points as yearly fractions", () => {
    const pts = Array.from({ length: 168 }, (_, i) => ({ rate: i >= 144 ? "0.0001" : "0" }));
    const a = fundingAverages(pts, "1h");
    expect(a.avg24h).toBeCloseTo(0.876, 10);
    expect(a.avg3d).toBeCloseTo((24 * 0.0001 / 72) * 8760, 10);
    expect(a.avg7d).toBeCloseTo((24 * 0.0001 / 168) * 8760, 10);
  });
  it("needs most of each window, and reads daily points by day", () => {
    const short = fundingAverages(Array.from({ length: 100 }, () => ({ rate: "0.00001" })), "1h");
    expect(short.avg7d).toBeNull();
    expect(short.avg3d).toBeCloseTo(0.0876, 10);
    const daily = fundingAverages(Array.from({ length: 7 }, () => ({ rate: "0.00001" })), "1d");
    expect(daily).toEqual({ avg24h: null, avg3d: expect.closeTo(0.0876, 10), avg7d: expect.closeTo(0.0876, 10) });
  });
  it("names who pays", () => {
    expect(fundingPayer(0.1)).toBe("longs pay shorts");
    expect(fundingPayer(-0.1)).toBe("shorts pay longs");
    expect(fundingPayer(0)).toBe("no payment");
    expect(fundingPayer(null)).toBeNull();
  });
});

describe("multi-timeframe brief", () => {
  const rising = (stepH: number, n: number, sym = "SOL", interval = "4h") => ({ symbol: sym, interval, bars: Array.from({ length: n }, (_, i) => raw(i - n, stepH, 50 + i * 0.2 + 0.3, 50 + i * 0.2 - 0.3, 50 + i * 0.2, 100)) });
  const market: Market = {
    symbol: "SOL",
    markPrice: "70",
    fundingRate1h: "0.00001",
    fundingApr: "0.0876",
    dayVolumeUsd: "5000000",
    openInterestUsd: "",
    maxLeverage: 25,
    collateral: { accepted: true, symbol: "SOL", marginDiscountBps: 2000, perTraderCap: "1000", globalRoom: "1" },
    asOf: "2026-11-01T00:00:00Z",
  };
  const funding = { symbol: "SOL", interval: "1h", points: Array.from({ length: 168 }, () => ({ t: "x", rate: "0.00001" })) };
  const btc = { symbol: "BTC", interval: "4h", bars: Array.from({ length: 60 }, (_, i) => raw(i - 60, 4, 101, 99, 100)) };

  it("adds trend on 1h, 4h and 1d, levels, funding by period, basis and the move against BTC", () => {
    const b = buildBrief({ symbol: "SOL", markets: [market], candles: rising(4, 200), candles1h: rising(1, 200, "SOL", "1h"), candles1d: rising(24, 80, "SOL", "1d"), btcCandles: btc, indexPrice: 69.93, funding, live: true });
    const a = b.analysis!;
    expect(a.trends.map((t) => [t.timeframe, t.trend])).toEqual([["1h", "up"], ["4h", "up"], ["1d", "up"]]);
    expect(a.levels.map((l) => l.window)).toEqual(["24h", "7d", "30d"]);
    expect(a.funding).toMatchObject({ now: "8.8 %", avg24h: "8.8 %", avg3d: "8.8 %", avg7d: "8.8 %", whoPaysNow: "longs pay shorts", whoPays7d: "longs pay shorts" });
    expect(a.basis).toBe("+0.100 %");
    expect(a.openInterest).toBeUndefined();
    expect(a.volumeChange24hVsPrior).toBe("+0.0 %");
    expect(a.vsBtc7d?.btc).toBe("+0.0 %");
    expect(b.rows.find((r) => r.label === "Trend 1h · 4h · 1d")?.value).toBe("up · up · up");
    expect(b.rows.find((r) => r.label === "Funding direction now")?.value).toBe("longs pay shorts");
    const forModel = briefForModel(b);
    expect(forModel.analysis).toBe(a);
    expect(String(forModel.note)).toMatch(/scenarios/);
  });

  it("ignores a series for another interval or market (fixtures answer every interval with 4h)", () => {
    const b = buildBrief({ symbol: "SOL", markets: [market], candles: rising(4, 200), candles1h: rising(4, 200), candles1d: rising(4, 200, "BTC", "1d"), btcCandles: null, funding: null, live: false });
    expect(b.analysis!.trends.map((t) => t.trend)).toEqual(["unknown", "up", "unknown"]);
    expect(b.analysis!.funding.avg7d).toBe("unknown");
    expect(b.analysis!.basis).toBeUndefined();
    expect(b.analysis!.vsBtc7d).toBeUndefined();
  });

  it("the scan's brief (4h only) carries no analysis", () => {
    expect(buildBrief({ symbol: "SOL", markets: [market], candles: rising(4, 200), funding: null, live: true }).analysis).toBeUndefined();
    expect(multiTrend({}).every((t) => t.trend === "unknown")).toBe(true);
  });
});

describe("market_brief tool result", () => {
  it("carries the analysis and the ways to act, and asks each timeframe from the plane", async () => {
    const { runLoop, getSession } = await import("@/lib/copilot/engine");
    const { fixtureGet } = await import("@/lib/fixturePlane");
    const asked: string[] = [];
    let n = 0;
    const client = { chat: async () => (n++ === 0 ? { content: "", toolCalls: [{ id: "c1", name: "market_brief", arguments: '{"symbol":"SOL"}' }] } : { content: "ok", toolCalls: [] }) };
    const series = (sym: string, tf: string, stepH: number) => ({ symbol: sym, interval: tf, bars: Array.from({ length: 200 }, (_, i) => raw(i - 200, stepH, 50 + i * 0.2 + 0.3, 50 + i * 0.2 - 0.3, 50 + i * 0.2)) });
    const plane = {
      sample: false,
      liveMarkets: true,
      markets: async () => fixtureGet("/v1/markets"),
      strategies: async () => fixtureGet("/v1/strategies"),
      funding: async () => null,
      candles: async (sym: string, tf: "1h" | "4h" | "1d" = "4h") => {
        asked.push(`${sym}:${tf}`);
        return series(sym, tf, tf === "1h" ? 1 : tf === "4h" ? 4 : 24);
      },
    };
    const session = getSession(undefined);
    session.messages.push({ role: "user", content: "analyze SOL" });
    await runLoop(session, client as never, plane as never, () => {});
    expect(asked.sort()).toEqual(["BTC:4h", "SOL:1d", "SOL:1h", "SOL:4h"]);
    const tool = String(session.messages.find((m) => m.role === "tool")?.content);
    expect(tool).toContain('"trends":[{"timeframe":"1h","trend":"up"');
    expect(tool).toContain('"waysToActWith4lpha":{"normalOrder":true,"grid":true,"arbitrage":true,"agentMarket":true,"spotCollateral":"SOL"');
  });
});
