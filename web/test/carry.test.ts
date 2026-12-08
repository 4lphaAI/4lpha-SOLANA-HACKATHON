import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { carryEconomics } from "@/lib/copilot/calc/carry";
import type { CarryEconomicsOk } from "@/lib/copilot/calc/carry";

const fixturesDir = join(fileURLToPath(import.meta.url), "../../fixtures");

function loadFixture(name: string): Array<{ t: string; rate: string }> {
  const raw = JSON.parse(readFileSync(join(fixturesDir, name), "utf-8")) as {
    data: { points: Array<{ t: string; rate: string }> };
  };
  return raw.data.points;
}

const SOL_1H = loadFixture("markets-SOL-funding-1h.json");        // 720 pts, rate "0.0000118"
const SOL_GAPS = loadFixture("markets-SOL-funding-1h-gaps.json");  // 120 pts, every 6th hour
const SOL_NEG = loadFixture("markets-SOL-funding-1h-negative.json"); // 720 pts, rate "-0.0000050"

const BASE_FEES = {
  venueTakerBps: 3.5,
  venueMakerBps: 0.5,
  swapBpsEstimate: 10 as number | null,
  builderBps: null as number | null,
};

// SOL Standard: amount=500 USDC, bufferBps=2000 (20%), holdDays=30
const SOL_STD = {
  market: "SOL",
  amountMicro: "500000000",  // 500 USDC × 1_000_000
  bufferBps: 2000,
  holdDays: 30,
  fundingHourly: SOL_1H,
  fees: BASE_FEES,
  rateNow: "0.0000118",
};

function okResult(r: ReturnType<typeof carryEconomics>): CarryEconomicsOk {
  expect(r.ok).toBe(true);
  return r as CarryEconomicsOk;
}

describe("carryEconomics – SOL 500 USDC Standard, capital split", () => {
  it("splits amount into buffer and working capital", () => {
    // bufferBps=2000 → buffer = 500_000_000 × 2000 / 10_000 = 100_000_000
    // workingCapital = 500_000_000 − 100_000_000 = 400_000_000
    const r = okResult(carryEconomics(SOL_STD));
    expect(r.amountMicro).toBe("500000000");
    expect(r.bufferMicro).toBe("100000000");
    expect(r.workingCapitalMicro).toBe("400000000");
    expect(r.shortNotionalMicro).toBe("400000000");
    expect(r.bufferBps).toBe(2000);
  });
});

describe("carryEconomics – SOL 500 USDC Standard, funding windows", () => {
  it("computes settled funding for 24 h / 7 d / 30 d (BigInt, no floats)", () => {
    // shortNotional=400_000_000, rate="0.0000118"
    // parseRate: frac="0000118" (7 chars), denom=10^7=10_000_000, numer=118
    // earnedPerHour = 400_000_000 × 118 / 10_000_000 = 47_200_000_000 / 10_000_000 = 4720 micro
    // h24: 24 × 4720 = 113_280
    // d7:  168 × 4720 = 792_960  (168 = 7×24)
    // d30: 720 × 4720 = 3_398_400 (720 = 30×24)
    const r = okResult(carryEconomics(SOL_STD));
    expect(r.windows.h24.earnedMicro.value).toBe("113280");
    expect(r.windows.d7.earnedMicro.value).toBe("792960");
    expect(r.windows.d30.earnedMicro.value).toBe("3398400");
    expect(r.windows.h24.hoursPresent).toBe(24);
    expect(r.windows.d30.hoursPresent).toBe(720);
  });

  it("counts positive-rate hours correctly", () => {
    // All 720 rates are "0.0000118" > 0 → all windows fully positive
    const r = okResult(carryEconomics(SOL_STD));
    expect(r.windows.h24.hoursPositive.value).toBe(24);
    expect(r.windows.d7.hoursPositive.value).toBe(168);
    expect(r.windows.d30.hoursPositive.value).toBe(720);
  });
});

describe("carryEconomics – SOL 500 USDC Standard, costs", () => {
  it("computes round-trip taker and swap costs with no builder", () => {
    // shortNotional=400_000_000, taker=3.5 bps, swap=10 bps, builderBps=null
    // bpsToMicro(n, bps) = n × round(bps×10) / 100_000
    // perp: 400_000_000 × 35 / 100_000 = 140_000; ×2 round-trip = 280_000
    // swap: 400_000_000 × 100 / 100_000 = 400_000; ×2 = 800_000
    // total = 280_000 + 800_000 = 1_080_000; builder = null
    const r = okResult(carryEconomics(SOL_STD));
    expect(r.costs.perpRoundTripMicro).toBe("280000");
    expect(r.costs.swapRoundTripMicro).toBe("800000");
    expect(r.costs.builderMicro).toBe(null);
    expect(r.costs.totalMicro).toBe("1080000");
  });
});

describe("carryEconomics – SOL 500 USDC Standard, net after costs", () => {
  it("net h24 is negative (costs exceed one-day income), net d30 is positive", () => {
    // h24: 113_280 − 1_080_000 = −966_720
    // d7:  792_960 − 1_080_000 = −287_040
    // d30: 3_398_400 − 1_080_000 = 2_318_400
    const r = okResult(carryEconomics(SOL_STD));
    expect(r.netAfterCosts.h24.value).toBe("-966720");
    expect(r.netAfterCosts.d7.value).toBe("-287040");
    expect(r.netAfterCosts.d30.value).toBe("2318400");
  });
});

describe("carryEconomics – SOL 500 USDC Standard, break-even", () => {
  it("computes ratePerHourNeeded and breakEvenDays (pure BigInt)", () => {
    // ratePerHourNeeded = totalCost / (shortNotional × holdHours), 10 dp via BigInt
    // = 1_080_000 × 10^10 / (400_000_000 × 720)
    // = 10_800_000_000_000_000 / 288_000_000_000 = 37_500 (scaled by 10^10)
    // → "0.0000037500"
    //
    // breakEvenDays: totalCost × hoursPresent30 × 10 / (earned30 × 24)
    // = 1_080_000 × 720 × 10 / (3_398_400 × 24)
    // = 7_776_000_000 / 81_561_600 = 95 (integer) → "9.5"
    const r = okResult(carryEconomics(SOL_STD));
    expect(r.breakEven.ratePerHourNeeded.value).toBe("0.0000037500");
    expect(r.breakEven.breakEvenDays.value).toBe("9.5");
  });
});

describe("carryEconomics – SOL 500 USDC Standard, bufferCoversRise", () => {
  it("bufferCoversRise = bufferBps / (10_000 − bufferBps) formatted to 4 dp", () => {
    // 2000 / (10_000 − 2000) = 2000 / 8000 = 0.25 → "0.2500"
    const r = okResult(carryEconomics(SOL_STD));
    expect(r.bufferCoversRise).toBe("0.2500");
  });
});

describe("carryEconomics – HYPE 500 USDC Conservative", () => {
  it("uses different buffer and shortNotional", () => {
    // bufferBps=3000 (30%) → buffer = 500_000_000 × 3000 / 10_000 = 150_000_000
    // workingCapital = 350_000_000; bufferCoversRise = 3000/7000 ≈ 0.4286
    const r = okResult(
      carryEconomics({ ...SOL_STD, market: "HYPE", bufferBps: 3000 }),
    );
    expect(r.bufferMicro).toBe("150000000");
    expect(r.workingCapitalMicro).toBe("350000000");
    expect(r.shortNotionalMicro).toBe("350000000");
    expect(r.bufferCoversRise).toBe("0.4286");
  });
});

describe("carryEconomics – gaps fixture", () => {
  it("reports correct hoursPresent per window for a sparse dataset", () => {
    // gaps fixture: 120 points at hours 0,6,12,...,714 from 2026-11-05T00:00:00Z
    // latestMs = 2026-12-04T18:00:00Z (hour 714)
    //
    // h24 window: startMs = latestMs − 24h → strictly between hour 690 and hour 714
    //   present hours: 696, 702, 708, 714  → 4 points
    //
    // d7 window: startMs = latestMs − 168h → hour 546 excluded; range 547..714
    //   present: hours 552,558,...,714 → (714−552)/6 + 1 = 28 points
    //
    // d30 window: startMs = latestMs − 720h → hour −6; all 120 points qualify
    const r = okResult(carryEconomics({ ...SOL_STD, fundingHourly: SOL_GAPS }));
    expect(r.windows.h24.hoursPresent).toBe(4);
    expect(r.windows.h24.hoursExpected).toBe(24);
    expect(r.windows.d7.hoursPresent).toBe(28);
    expect(r.windows.d7.hoursExpected).toBe(168);
    expect(r.windows.d30.hoursPresent).toBe(120);
    expect(r.windows.d30.hoursExpected).toBe(720);
  });
});

describe("carryEconomics – missing data gives null with reason, never 0", () => {
  it("empty fundingHourly → all windows null with reason", () => {
    const r = okResult(carryEconomics({ ...SOL_STD, fundingHourly: [] }));
    for (const w of [r.windows.h24, r.windows.d7, r.windows.d30]) {
      expect(w.earnedMicro.value).toBe(null);
      expect(w.hoursPositive.value).toBe(null);
      // reason must be a non-empty string, never the number "0"
      const wr = w.earnedMicro as { value: null; reason: string };
      expect(typeof wr.reason).toBe("string");
      expect(wr.reason.length).toBeGreaterThan(0);
      expect(wr.reason).not.toBe("0");
    }
    // netAfterCosts follows the same null
    expect(r.netAfterCosts.h24.value).toBe(null);
    expect(r.netAfterCosts.d30.value).toBe(null);
    // breakEvenDays also null since d30 is null
    expect(r.breakEven.breakEvenDays.value).toBe(null);
  });
});

describe("carryEconomics – negative funding", () => {
  it("breakEvenDays is null when 30d average is negative", () => {
    // All 720 rates = "-0.0000050"
    // earnedPerHour = 400_000_000 × (−50) / 10_000_000 = −2000 micro
    // d30 total = 720 × (−2000) = −1_440_000 ≤ 0
    // → breakEvenDays must be null, reason "average_rate_not_positive"
    const r = okResult(carryEconomics({ ...SOL_STD, fundingHourly: SOL_NEG }));
    expect(r.windows.d30.earnedMicro.value).toBe("-1440000");
    expect(r.windows.h24.hoursPositive.value).toBe(0);
    expect(r.breakEven.breakEvenDays.value).toBe(null);
    const bd = r.breakEven.breakEvenDays as { value: null; reason: string };
    expect(bd.reason).toBe("average_rate_not_positive");
  });
});

describe("carryEconomics – rejection cases", () => {
  it("amountMicro = 0 → ok:false", () => {
    const r = carryEconomics({ ...SOL_STD, amountMicro: "0" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBeTruthy();
  });

  it("amountMicro below minAmountMicro → ok:false, reason amount_below_minimum", () => {
    // strategy minimum is 50 USDC = 50_000_000 micro; we pass 10 USDC = 10_000_000
    const r = carryEconomics({
      ...SOL_STD,
      amountMicro: "10000000",
      minAmountMicro: "50000000",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("amount_below_minimum");
  });
});

describe("carryEconomics – fee edge cases", () => {
  it("swapBpsEstimate=null → swapRoundTripMicro is null, totalMicro is perp only", () => {
    // perpRoundTrip = 280_000; total = 280_000 (no swap)
    const r = okResult(
      carryEconomics({ ...SOL_STD, fees: { ...BASE_FEES, swapBpsEstimate: null } }),
    );
    expect(r.costs.swapRoundTripMicro).toBe(null);
    expect(r.costs.totalMicro).toBe("280000");
  });

  it("builderBps=5 → builderMicro included in total", () => {
    // bpsToMicro(400_000_000, 5): Math.round(5×10)=50; 400_000_000×50/100_000 = 200_000; ×2 = 400_000
    // total = 280_000 + 800_000 + 400_000 = 1_480_000
    const r = okResult(
      carryEconomics({ ...SOL_STD, fees: { ...BASE_FEES, builderBps: 5 } }),
    );
    expect(r.costs.builderMicro).toBe("400000");
    expect(r.costs.totalMicro).toBe("1480000");
  });
});
