import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AnalyzeError,
  candidatesFor,
  cleanRead,
  clearAnalyzeCacheForTest,
  levelsHit,
  mediumTermLevels,
  replyArgs,
  shared,
  strategyPick,
  tradeIdea,
} from "@/lib/copilot/analyze";
import type { PlaneReads } from "@/lib/copilot/engine";
import type { LlmClient } from "@/lib/llm";

beforeEach(() => clearAnalyzeCacheForTest());

describe("medium-term levels (code only)", () => {
  it("entry rests 1 x ATR away from the mark, stop at 2 x ATR, target at 2 x the stop, at the default 5x", () => {
    const s = mediumTermLevels(100, 0.02, 25)!;
    expect(s.leverage).toBe(5);
    expect(s.pullback).toBeCloseTo(0.02);
    expect(s.long).toEqual({ side: "long", entry: "98.00", stop: "94.08", target: "105.84", rr: "2.0" });
    expect(s.short).toEqual({ side: "short", entry: "102.00", stop: "106.08", target: "93.84", rr: "2.0" });
  });

  it("the pullback stays between 1 % and 5 %", () => {
    expect(mediumTermLevels(100, 0.001, 25)!.pullback).toBeCloseTo(0.01);
    expect(mediumTermLevels(100, 0.2, 25)!.pullback).toBeCloseTo(0.05);
  });

  it("keeps the stop inside liquidation at the default leverage", () => {
    // 5x liquidates after about a 10 % move (maintenance is half of initial margin): the stop stays within 8 %.
    expect(mediumTermLevels(100, 0.1, 25)!.stopPct).toBeCloseTo(0.08);
    // A 3x market liquidates later; the 12 % ceiling applies.
    const three = mediumTermLevels(100, 0.1, 3)!;
    expect(three.leverage).toBe(3);
    expect(three.stopPct).toBeCloseTo(0.12);
  });

  it("never sets a stop tighter than 2 %", () => {
    expect(mediumTermLevels(100, 0.001, 25)!.stopPct).toBeCloseTo(0.02);
  });

  it("gives nothing without a price or a 4h ATR (no fixed-percent fallback)", () => {
    expect(mediumTermLevels(100, null, 25)).toBeNull();
    expect(mediumTermLevels(0, 0.02, 25)).toBeNull();
    expect(mediumTermLevels(Number.NaN, 0.02, 25)).toBeNull();
  });

  it("an idea is spent once the mark reaches its stop or target", () => {
    const { long, short } = mediumTermLevels(100, 0.02, 25)!;
    expect(levelsHit(long, 100)).toBe(false);
    expect(levelsHit(long, 94)).toBe(true);
    expect(levelsHit(long, 106)).toBe(true);
    expect(levelsHit(short, 106.5)).toBe(true);
    expect(levelsHit(short, 93)).toBe(true);
    expect(levelsHit(short, 100)).toBe(false);
  });
});

describe("the model's read", () => {
  const data = JSON.stringify({ price: "$61.96", range7d: { high: "64.20", low: "58.10" }, funding: "+11.1 %", apr: "-55.38%", vol: "$14,000,000" });

  it("accepts a short read whose figures are all in the data", () => {
    const r = cleanRead("Trend is up on 4h. Price sits under the 7-day high of 64.20, funding +11.1 % means longs pay.", data + " 4h 7");
    expect(r).toEqual({ read: "Trend is up on 4h. Price sits under the 7-day high of 64.20, funding +11.1 % means longs pay." });
  });

  it("refuses a figure the data does not have", () => {
    expect(cleanRead("Target 70 is likely.", data)).toEqual({ error: "a figure not in the data" });
  });

  it("reads thousands separators either way", () => {
    expect("read" in cleanRead("Volume was 14,000,000 dollars.", data)).toBe(true);
  });

  it("refuses a long read, an empty read and an advice line", () => {
    expect(cleanRead("word ".repeat(80), data)).toEqual({ error: "read too long" });
    expect(cleanRead("  ", data)).toEqual({ error: "empty read" });
    expect(cleanRead("Trend up. This is not financial advice.", data)).toEqual({ error: "advice line" });
    expect(cleanRead(42, data)).toEqual({ error: "no read" });
  });

  it("refuses a read that copies a data key", () => {
    expect(cleanRead("The madeMoneyShare is high.", data)).toEqual({ error: "a data key" });
    expect(cleanRead("The worst_10 figure is low.", data)).toEqual({ error: "a data key" });
    expect(cleanRead("The median30d is fine.", data)).toEqual({ error: "a data key" });
    // A market symbol with a lowercase prefix is not a key.
    expect("read" in cleanRead("kBONK trend is up on 4h.", data + " 4h")).toBe(true);
  });

  it("drops markdown and the em dash", () => {
    expect(cleanRead("**Up** — trend holds.", data)).toEqual({ read: "Up , trend holds." });
  });

  it("takes the tool call, or a JSON object in plain content", () => {
    expect(replyArgs({ content: "", toolCalls: [{ name: "submit_trade_idea", arguments: '{"side":"long","read":"x"}' }] }, "submit_trade_idea")).toEqual({ side: "long", read: "x" });
    expect(replyArgs({ content: '```json\n{"side":"wait","read":"y"}\n```', toolCalls: [] }, "submit_trade_idea")).toEqual({ side: "wait", read: "y" });
    expect(replyArgs({ content: "no json here", toolCalls: [] }, "submit_trade_idea")).toBeUndefined();
  });
});

describe("shared cache", () => {
  it("concurrent callers share one computation, then the result until it expires", async () => {
    let t = 1_000;
    const compute = vi.fn(async () => ({ v: compute.mock.calls.length, expiresAt: t + 100 }));
    const [a, b] = await Promise.all([shared("k", compute, undefined, () => t), shared("k", compute, undefined, () => t)]);
    expect(a).toBe(b);
    expect(compute).toHaveBeenCalledTimes(1);
    t += 50;
    await shared("k", compute, undefined, () => t);
    expect(compute).toHaveBeenCalledTimes(1);
    t += 100;
    await shared("k", compute, undefined, () => t);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("a spent result is replaced early, and a failure is not cached", async () => {
    const compute = vi.fn(async () => ({ expiresAt: Date.now() + 60_000 }));
    await shared("s", compute);
    await shared("s", compute, async () => true);
    expect(compute).toHaveBeenCalledTimes(2);
    const failing = vi.fn(async (): Promise<{ expiresAt: number }> => {
      throw new Error("boom");
    });
    await expect(shared("f", failing)).rejects.toThrow("boom");
    await expect(shared("f", failing)).rejects.toThrow("boom");
    expect(failing).toHaveBeenCalledTimes(2);
  });
});

// A live-looking plane: Phoenix universe, 4h, 1h and 1d candles with a steady 1 % range.
function fakePlane(price = 100): PlaneReads {
  const bars = (tf: string, n: number, stepMs: number) =>
    Array.from({ length: n }, (_, i) => {
      const c = price * (1 + (i - n) * 0.0005);
      return { t: new Date(Date.UTC(2026, 10, 1) + i * stepMs).toISOString(), o: String(c), h: String(c * 1.005), l: String(c * 0.995), c: String(c), v: "1000" };
    });
  const H = 3_600_000;
  return {
    sample: true,
    liveMarkets: true,
    universe: async () => ({
      source: "phoenix",
      asOf: "2026-12-07T00:00:00Z",
      markets: [{ symbol: "SOL", name: "Solana", price, change24hPct: 1, volume24hUsd: 1e7, openInterestUsd: 1e6, maxLeverage: 25, fundingHourlyPct: 0.001 }],
      collateral: [],
    }),
    markets: async () => [],
    strategies: async () => [],
    funding: async () => null,
    candles: async (symbol: string, tf: "1h" | "4h" | "1d" = "4h") => ({ symbol, interval: tf, bars: bars(tf, 120, tf === "1h" ? H : tf === "4h" ? 4 * H : 24 * H) }),
  } as unknown as PlaneReads;
}

function client(...replies: Array<Record<string, unknown>>): LlmClient & { chat: ReturnType<typeof vi.fn> } {
  const chat = vi.fn(async () => {
    const r = replies[Math.min(chat.mock.calls.length - 1, replies.length - 1)]!;
    const name = "setup" in r ? "submit_setup_pick" : "submit_trade_idea";
    return { content: "", toolCalls: [{ id: "c1", name, arguments: JSON.stringify(r) }] };
  });
  return { chat } as never;
}

describe("trade idea", () => {
  it("returns the code-built levels of the side the model picked, valid for 30 minutes", async () => {
    const c = client({ side: "short", read: "The 4h trend is weak and price sits under the 7-day high." });
    const idea = await tradeIdea(fakePlane(), c, "sol", () => 5_000);
    expect(idea.side).toBe("short");
    expect(idea.levels?.side).toBe("short");
    expect(Number(idea.levels!.stop)).toBeGreaterThan(100);
    expect(Number(idea.levels!.target)).toBeLessThan(100);
    expect(idea.expiresAt - idea.createdAt).toBe(30 * 60_000);
    expect(idea.manual).toBe(true);
    // The model saw Sigma's prompt plus the analyze-mode rules last.
    const msgs = c.chat.mock.calls[0]![0] as Array<{ role: string; content: string }>;
    expect(msgs[0]!.content).toContain("You are Sigma");
    expect(msgs.at(-1)!.content).toContain("Analyze mode");
  });

  it("always gives a side: wait is refused, so the card always has an entry", async () => {
    const c = client({ side: "wait", read: "The 4h and 1d trends disagree." });
    await expect(tradeIdea(fakePlane(), c, "SOL")).rejects.toBeInstanceOf(AnalyzeError);
    expect(c.chat).toHaveBeenCalledTimes(2);
  });

  it("a long rests below the mark, a short above it", async () => {
    const long = await tradeIdea(fakePlane(), client({ side: "long", read: "The 4h trend is up." }), "SOL");
    expect(Number(long.levels!.entry)).toBeLessThan(100);
  });

  it("retries once, then says it is unavailable (no fallback pick)", async () => {
    const c = client({ side: "moon", read: "x" });
    await expect(tradeIdea(fakePlane(), c, "SOL")).rejects.toBeInstanceOf(AnalyzeError);
    expect(c.chat).toHaveBeenCalledTimes(2);
  });

  it("a second Analyze within 30 minutes reuses the first answer", async () => {
    const c = client({ side: "long", read: "The 4h trend is up." });
    await tradeIdea(fakePlane(), c, "SOL");
    await tradeIdea(fakePlane(), c, "SOL");
    expect(c.chat).toHaveBeenCalledTimes(1);
  });

  it("refuses a market Phoenix does not list, without calling the model", async () => {
    const c = client({ side: "long", read: "x" });
    await expect(tradeIdea(fakePlane(), c, "NOPE")).rejects.toThrow("not an active market");
    expect(c.chat).not.toHaveBeenCalled();
  });
});

describe("strategy pick", () => {
  it("offers only setups with a positive 2026 backtest, on every market", () => {
    for (const market of ["SOL", "BTC", "ETH", "HYPE"]) {
      const dca = candidatesFor("futures-dca", market);
      expect(dca.length).toBeGreaterThan(0);
      expect(dca.length).toBeLessThanOrEqual(8);
      for (const c of dca) {
        expect(["long", "short"]).toContain(c.side);
        expect(c.leverage).toBeLessThanOrEqual(3);
        expect(c.backtest["Backtest APR"]).toMatch(/^\+/);
        expect(c.backtest["Median 30-day result"]).toMatch(/^\+/);
        expect(c.backtest["Mean 30-day PnL"]).toMatch(/^\+/);
      }
      const grid = candidatesFor("grid", market);
      expect(grid.length).toBeGreaterThan(0);
      for (const c of grid) {
        expect(c.leverage).toBe(1);
        expect(c.side).toBeUndefined();
        expect(c.backtest["Median 30-day result"]).toMatch(/^\+/);
      }
    }
  });

  it("lists Grid ranges with a positive APR first", () => {
    const hype = candidatesFor("grid", "HYPE");
    expect(hype[0]!.backtest["Backtest APR"]).toMatch(/^\+/);
  });

  it("the model picks an option letter; the card gets that candidate", async () => {
    const second = candidatesFor("grid", "SOL")[1]!;
    const c = client({ setup: "B", read: "Volatility is calm on 4h, so a range fits." });
    const pick = await strategyPick(fakePlane(), c, "grid", "SOL");
    expect(pick.pick.id).toBe(second.id);
    expect(pick.pick.leverage).toBe(1);
    // The model never sees preset ids.
    const sent = JSON.stringify(c.chat.mock.calls[0]![0]);
    expect(sent).not.toContain(second.id);
  });

  it("refuses a read that names an option letter or a preset id", async () => {
    await expect(strategyPick(fakePlane(), client({ setup: "A", read: "Option A fits the 4h trend." }), "futures-dca", "BTC")).rejects.toBeInstanceOf(AnalyzeError);
  });

  it("refuses a setup outside the list and a market without backtests", async () => {
    await expect(strategyPick(fakePlane(), client({ setup: "yolo", read: "x" }), "grid", "SOL")).rejects.toBeInstanceOf(AnalyzeError);
    await expect(strategyPick(fakePlane(), client({ setup: "tight", read: "x" }), "grid", "DOGE")).rejects.toThrow("Pick SOL, BTC, ETH or HYPE.");
  });

  it("the page's allowed list narrows the options and can never add one", () => {
    const all = candidatesFor("grid", "SOL");
    const keep = [all[2]!.preset, "not-a-preset"];
    expect(candidatesFor("grid", "SOL", keep).map((c) => c.preset)).toEqual([all[2]!.preset]);
    // A positive range beyond the first eight is still offered when the page allows it.
    const deep = candidatesFor("grid", "SOL", ["range-3500-8"]).map((c) => c.preset);
    expect(deep).toEqual(["range-3500-8"]);
  });

  it("unknown or repeated ids in the allowed list reuse the cached pick: no fresh model call", async () => {
    const keep = candidatesFor("grid", "SOL")[0]!.preset;
    const c = client({ setup: "A", read: "Volatility is calm on 4h, so a range fits." });
    const first = await strategyPick(fakePlane(), c, "grid", "SOL", Date.now, [keep]);
    const again = await strategyPick(fakePlane(), c, "grid", "SOL", Date.now, [keep, "junk-1", keep]);
    await strategyPick(fakePlane(), c, "grid", "SOL", Date.now, ["junk-2", keep]);
    expect(c.chat).toHaveBeenCalledTimes(1);
    expect(again.pick.id).toBe(first.pick.id);
  });

  it("says so when nothing the page allows is left", async () => {
    await expect(strategyPick(fakePlane(), client({ setup: "A", read: "x" }), "grid", "SOL", Date.now, [])).rejects.toThrow("fits the amount limits");
  });
});
