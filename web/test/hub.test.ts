import { describe, expect, it } from "vitest";
import { barFromCandle, parseTopic, tickerFromStats } from "../lib/market/hub";
import { mergeBar } from "../lib/market/live";

describe("stream topics", () => {
  it("accepts only known topics", () => {
    expect(parseTopic("stats")).toBe("stats");
    expect(parseTopic("book:SOL")).toBe("book:SOL");
    expect(parseTopic("candle:BTC:1h")).toBe("candle:BTC:1h");
    expect(parseTopic("candle:BTC:1w")).toBeNull();
    expect(parseTopic("book:DOGE")).toBeNull();
    expect(parseTopic("book:SOL:x")).toBeNull();
    expect(parseTopic("traderState")).toBeNull();
    const known = new Set(["NEAR"]);
    expect(parseTopic("ticker:NEAR", known)).toBe("ticker:NEAR");
    expect(parseTopic("book:NEAR", known)).toBe("book:NEAR");
    expect(parseTopic("candle:NEAR:15m", known)).toBe("candle:NEAR:15m");
    expect(parseTopic("book:AAPL", known)).toBeNull();
    expect(parseTopic("ticker:NEAR:x", known)).toBeNull();
  });
});

describe("Phoenix WebSocket payloads", () => {
  it("maps marketStatsV2 to the REST ticker units", () => {
    const t = tickerFromStats({ symbol: "SOL", markPrice: 55, oraclePrice: 55.1, prevDayMarkPrice: 50, openInterest: 100, dayVolumeUsd: 1000, currentFundingRate: 0.00125, timestamp: 1700000000 });
    expect(t).toMatchObject({ symbol: "SOL", markPrice: 55, indexPrice: 55.1, openInterestUsd: 5500, fundingHourlyPct: 0.00125, timestampMs: 1700000000000 });
    expect(t?.change24hPct).toBeCloseTo(10);
    expect(tickerFromStats({ symbol: "BAD-1", markPrice: 1 })).toBeNull();
    expect(tickerFromStats({ symbol: "NEAR", markPrice: 1 })?.symbol).toBe("NEAR");
  });

  it("reads streamed candles as mark-price bars in seconds", () => {
    expect(barFromCandle({ time: 1796486460, open: 1, high: 2, low: 0.5, close: 1.5, markOpen: 10, markHigh: 12, markLow: 9, markClose: 11, volume: 4.5 }))
      .toEqual({ time: 1796486460, open: 10, high: 12, low: 9, close: 11, volume: 4.5 });
    expect(barFromCandle({ time: 1796486460000, open: 1, high: 2, low: 0.5, close: 1.5 })?.time).toBe(1796486460);
    expect(barFromCandle({ time: "x" })).toBeNull();
  });
});

describe("mergeBar", () => {
  const a = { time: 60, open: 1, high: 1, low: 1, close: 1, volume: 0 };
  const b = { time: 120, open: 1, high: 2, low: 1, close: 2, volume: 1 };
  it("updates the open bar, appends a new one and ignores old ones", () => {
    expect(mergeBar([a, b], { ...b, close: 3 }).at(-1)?.close).toBe(3);
    expect(mergeBar([a, b], { ...b, time: 180 })).toHaveLength(3);
    const same = [a, b];
    expect(mergeBar(same, { ...a, close: 9 })).toBe(same);
  });
});
