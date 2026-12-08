import { describe, expect, it } from "vitest";
import { bufferCheck, buildBufferBlock } from "@/lib/copilot/calc/bufferCheck";
import type { BufferCheckOk } from "@/lib/copilot/calc/bufferCheck";

// Helper to get the ok result or fail fast.
function ok(r: ReturnType<typeof bufferCheck>): BufferCheckOk {
  expect(r.ok).toBe(true);
  return r as BufferCheckOk;
}

// SOL: 20% discount (discountBps = 2000)
// collateral = 400 USDC = 400_000_000 micro
// discountedValue = 400_000_000 * 8000 / 10_000 = 320_000_000
// threshold = 320_000_000 / 2 = 160_000_000

describe("bufferCheck - zero debt (full headroom)", () => {
  it("returns safe status and full headroom with no debt", () => {
    // debt = 0 → distance = 160_000_000, ratio = 0 bps
    const r = ok(bufferCheck("400000000", 2000, "0"));
    expect(r.discountedValueMicro).toBe("320000000");
    expect(r.autoConversionThresholdMicro).toBe("160000000");
    expect(r.distanceToAutoConversionMicro).toBe("160000000");
    expect(r.debtRatioBps).toBe(0);
    expect(r.status).toBe("safe");
  });
});

describe("bufferCheck - safe zone (debt 20% of discounted)", () => {
  it("debt at 20% of discounted value is safe", () => {
    // debt = 320_000_000 * 20% = 64_000_000
    // distance = 160_000_000 - 64_000_000 = 96_000_000
    // debtRatioBps = 64_000_000 * 10_000 / 320_000_000 = 2000
    const r = ok(bufferCheck("400000000", 2000, "64000000"));
    expect(r.distanceToAutoConversionMicro).toBe("96000000");
    expect(r.debtRatioBps).toBe(2000);
    expect(r.status).toBe("safe");
  });
});

describe("bufferCheck - watch zone (debt 35% of discounted)", () => {
  it("debt at 35% of discounted value is watch", () => {
    // debt = 320_000_000 * 35% = 112_000_000
    // debtRatioBps = 112_000_000 * 10_000 / 320_000_000 = 3500
    const r = ok(bufferCheck("400000000", 2000, "112000000"));
    expect(r.debtRatioBps).toBe(3500);
    expect(r.status).toBe("watch");
  });
});

describe("bufferCheck - act zone (debt 47% of discounted)", () => {
  it("debt at 47% of discounted value is act", () => {
    // debt = 320_000_000 * 47% = 150_400_000
    // debtRatioBps = 150_400_000 * 10_000 / 320_000_000 = 4700
    const r = ok(bufferCheck("400000000", 2000, "150400000"));
    expect(r.debtRatioBps).toBe(4700);
    expect(r.status).toBe("act");
  });
});

describe("bufferCheck - exactly at threshold (50%)", () => {
  it("debt equal to threshold: distance is 0, status act", () => {
    // debt = threshold = 160_000_000
    // distance = 0, debtRatioBps = 5000
    const r = ok(bufferCheck("400000000", 2000, "160000000"));
    expect(r.distanceToAutoConversionMicro).toBe("0");
    expect(r.debtRatioBps).toBe(5000);
    expect(r.status).toBe("act");
  });
});

describe("bufferCheck - above threshold (threshold already crossed)", () => {
  it("debt above threshold returns negative distance", () => {
    // debt = 180_000_000 (> threshold 160_000_000)
    // distance = 160_000_000 - 180_000_000 = -20_000_000
    const r = ok(bufferCheck("400000000", 2000, "180000000"));
    expect(r.distanceToAutoConversionMicro).toBe("-20000000");
    expect(r.status).toBe("act");
  });
});

describe("bufferCheck - HYPE 35% discount", () => {
  it("discountedValue uses HYPE discount (3500 bps)", () => {
    // collateral = 1_000_000_000 (1000 USDC)
    // discountedValue = 1_000_000_000 * 6500 / 10_000 = 650_000_000
    // threshold = 650_000_000 / 2 = 325_000_000
    const r = ok(bufferCheck("1000000000", 3500, "0"));
    expect(r.discountedValueMicro).toBe("650000000");
    expect(r.autoConversionThresholdMicro).toBe("325000000");
    expect(r.status).toBe("safe");
  });
});

describe("bufferCheck - BTC 20% discount (same as SOL)", () => {
  it("threshold math correct for BTC collateral", () => {
    // collateral = 2_000_000_000 (2000 USDC)
    // discountedValue = 2_000_000_000 * 8000 / 10_000 = 1_600_000_000
    // threshold = 800_000_000
    const r = ok(bufferCheck("2000000000", 2000, "400000000"));
    expect(r.discountedValueMicro).toBe("1600000000");
    expect(r.autoConversionThresholdMicro).toBe("800000000");
    // debtRatioBps = 400_000_000 * 10_000 / 1_600_000_000 = 2500
    expect(r.debtRatioBps).toBe(2500);
    expect(r.status).toBe("safe");
  });
});

describe("bufferCheck - zero collateral", () => {
  it("zero collateral with zero debt: safe (0/0 edge case)", () => {
    // discountedValue = 0, threshold = 0, debt = 0
    // debtRatioBps = 0 (special case: 0/0 = 0)
    const r = ok(bufferCheck("0", 2000, "0"));
    expect(r.discountedValueMicro).toBe("0");
    expect(r.autoConversionThresholdMicro).toBe("0");
    expect(r.distanceToAutoConversionMicro).toBe("0");
    expect(r.debtRatioBps).toBe(0);
    expect(r.status).toBe("safe");
  });

  it("zero collateral with nonzero debt: debtRatioBps capped at 10_000, act", () => {
    const r = ok(bufferCheck("0", 2000, "10000000"));
    expect(r.debtRatioBps).toBe(10_000);
    expect(r.status).toBe("act");
  });
});

describe("bufferCheck - invalid inputs", () => {
  it("invalid discountBps returns ok:false", () => {
    const r = bufferCheck("400000000", -1, "0");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBeTruthy();
  });

  it("discountBps >= 10_000 returns ok:false", () => {
    const r = bufferCheck("400000000", 10_000, "0");
    expect(r.ok).toBe(false);
  });
});

describe("buildBufferBlock - normal case", () => {
  it("formats all fields from a safe result", () => {
    // collateral=400 USDC, discount=20%, debt=64 USDC
    // discountedValue=320 USDC, threshold=160 USDC, distance=96 USDC
    const r = ok(bufferCheck("400000000", 2000, "64000000"));
    const block = buildBufferBlock(r, "2026-12-05T00:00:00.000Z");
    expect(block.asOf).toBe("2026-12-05T00:00:00.000Z");
    expect(block.collateralFormatted).toBe("400 USDC");
    expect(block.discountPct).toBe("20%");
    expect(block.discountedValueFormatted).toBe("320 USDC");
    expect(block.debtFormatted).toBe("64 USDC");
    expect(block.thresholdFormatted).toBe("160 USDC");
    expect(block.distanceFormatted).toContain("headroom");
    expect(block.debtPct).toBe("20.0%");
    expect(block.status).toBe("safe");
  });

  it("distanceFormatted says 'over threshold' when debt exceeds threshold", () => {
    const r = ok(bufferCheck("400000000", 2000, "180000000"));
    const block = buildBufferBlock(r);
    expect(block.distanceFormatted).toContain("over threshold");
  });

  it("asOf defaults to an ISO string when not supplied", () => {
    const r = ok(bufferCheck("400000000", 2000, "0"));
    const block = buildBufferBlock(r);
    expect(() => new Date(block.asOf).toISOString()).not.toThrow();
  });
});
