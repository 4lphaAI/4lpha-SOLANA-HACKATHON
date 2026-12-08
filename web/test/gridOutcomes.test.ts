import { describe, expect, it } from "vitest";
import { gridOutcomes } from "@/lib/copilot/calc/gridOutcomes";
import type { GridDistribution, GridOutcomesData } from "@/lib/copilot/calc/gridOutcomes";

function available(r: ReturnType<typeof gridOutcomes>): GridOutcomesData {
  expect(r.available).toBe(true);
  return r as GridOutcomesData;
}

const SAMPLE_DIST: GridDistribution = {
  windows: 100,
  winRatePct: 62,
  medianReturnBps: 150,     // 1.5% of deposited amount
  worst10PctReturnBps: -80, // -0.8%
  worstReturnBps: -300,     // -3%
};

describe("gridOutcomes - unavailable cases", () => {
  it("returns { available: false } when distribution is undefined", () => {
    const r = gridOutcomes("narrow", "500000000");
    expect(r.available).toBe(false);
  });

  it("returns { available: false } when distribution is null", () => {
    const r = gridOutcomes("narrow", "500000000", null);
    expect(r.available).toBe(false);
  });
});

describe("gridOutcomes - scaling math", () => {
  it("scales median correctly: amount * medianBps / 10_000", () => {
    // amount = 500_000_000, medianReturnBps = 150
    // medianMicro = 500_000_000 * 150 / 10_000 = 7_500_000 (7.5 USDC)
    const r = available(gridOutcomes("narrow", "500000000", SAMPLE_DIST));
    expect(r.medianMicro).toBe("7500000");
    expect(r.winRatePct).toBe(62);
  });

  it("doubling the amount doubles all scaled outputs", () => {
    const r1 = available(gridOutcomes("narrow", "500000000", SAMPLE_DIST));
    const r2 = available(gridOutcomes("narrow", "1000000000", SAMPLE_DIST));
    expect(BigInt(r2.medianMicro)).toBe(BigInt(r1.medianMicro) * 2n);
    expect(BigInt(r2.worst10PctMicro)).toBe(BigInt(r1.worst10PctMicro) * 2n);
    expect(BigInt(r2.worstMicro)).toBe(BigInt(r1.worstMicro) * 2n);
  });

  it("negative bps produce negative micro strings (a loss)", () => {
    // worst10PctReturnBps = -80, amount = 500_000_000
    // worst10PctMicro = 500_000_000 * (-80) / 10_000 = -4_000_000
    // worstMicro = 500_000_000 * (-300) / 10_000 = -15_000_000
    const r = available(gridOutcomes("narrow", "500000000", SAMPLE_DIST));
    expect(r.worst10PctMicro).toBe("-4000000");
    expect(r.worstMicro).toBe("-15000000");
  });

  it("passes rangePreset and amountMicro through unchanged", () => {
    const r = available(gridOutcomes("wide", "200000000", SAMPLE_DIST));
    expect(r.rangePreset).toBe("wide");
    expect(r.amountMicro).toBe("200000000");
  });
});
