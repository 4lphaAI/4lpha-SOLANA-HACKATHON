import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { carryEconomics } from "@/lib/copilot/calc/carry";
import type { CarryEconomicsOk } from "@/lib/copilot/calc/carry";
import { chooseVerdictState, buildVerdictBlock } from "@/lib/copilot/verdict";
import { runCarryEconomicsTool, CARRY_ECONOMICS_ACTIVITY } from "@/lib/copilot/calc/carryTool";
import type { Strategy } from "@/lib/types";

const fixturesDir = join(fileURLToPath(import.meta.url), "../../fixtures");

function loadFunding(name: string): Array<{ t: string; rate: string }> {
  const raw = JSON.parse(readFileSync(join(fixturesDir, name), "utf-8")) as {
    data: { points: Array<{ t: string; rate: string }> };
  };
  return raw.data.points;
}

function loadStrategies(): Strategy[] {
  const raw = JSON.parse(readFileSync(join(fixturesDir, "strategies.json"), "utf-8")) as {
    data: Strategy[];
  };
  return raw.data;
}

const SOL_1H = loadFunding("markets-SOL-funding-1h.json");        // 720 pts, rate "0.0000118"
const SOL_NEG = loadFunding("markets-SOL-funding-1h-negative.json"); // 720 pts, rate "-0.0000050"

const BASE_FEES = {
  venueTakerBps: 3.5,
  venueMakerBps: 0.5,
  swapBpsEstimate: 10 as number | null,
  builderBps: null as number | null,
};

// SOL 500 USDC Standard, 30-day hold
// net30d = 3_398_400 - 1_080_000 = 2_318_400 > 0
// breakEvenDays = 1_080_000 × 720 × 10 / (3_398_400 × 24) = 7_776_000_000 / 81_561_600 ≈ 9.5 days
// → worth_it_by_rule (net30d > 0 AND 9.5 < 30)
function solStdEcon(): CarryEconomicsOk {
  const r = carryEconomics({
    market: "SOL",
    amountMicro: "500000000",
    bufferBps: 2000,
    holdDays: 30,
    fundingHourly: SOL_1H,
    fees: BASE_FEES,
    rateNow: "0.0000118",
  });
  expect(r.ok).toBe(true);
  return r as CarryEconomicsOk;
}

// SOL 500 USDC Standard, negative funding
function solNegEcon(): CarryEconomicsOk {
  const r = carryEconomics({
    market: "SOL",
    amountMicro: "500000000",
    bufferBps: 2000,
    holdDays: 30,
    fundingHourly: SOL_NEG,
    fees: BASE_FEES,
    rateNow: "-0.0000050",
  });
  expect(r.ok).toBe(true);
  return r as CarryEconomicsOk;
}

// SOL 500 USDC with tiny amount (costs wipe out earnings fast), holdDays=1
// breakEvenDays = 9.5 days >= holdDays = 1 → not_now
function solTinyHoldEcon(): CarryEconomicsOk {
  const r = carryEconomics({
    market: "SOL",
    amountMicro: "500000000",
    bufferBps: 2000,
    holdDays: 1,
    fundingHourly: SOL_1H,
    fees: BASE_FEES,
    rateNow: "0.0000118",
  });
  expect(r.ok).toBe(true);
  return r as CarryEconomicsOk;
}

// ─── chooseVerdictState ───────────────────────────────────────────────────────

describe("chooseVerdictState – worth_it_by_rule", () => {
  it("returns worth_it_by_rule when net30d > 0 AND breakEvenDays < holdDays", () => {
    // net30d = 2_318_400 > 0; breakEvenDays = 9.5 < holdDays 30
    const state = chooseVerdictState(solStdEcon(), 30);
    expect(state).toBe("worth_it_by_rule");
  });
});

describe("chooseVerdictState – not_now (negative funding)", () => {
  it("returns not_now when average funding is negative", () => {
    // d30 earned = -1_440_000 < 0 → not_now regardless of holdDays
    const state = chooseVerdictState(solNegEcon(), 30);
    expect(state).toBe("not_now");
  });
});

describe("chooseVerdictState – not_now (holdDays too short)", () => {
  it("returns not_now when breakEvenDays >= holdDays", () => {
    // breakEvenDays = 9.5; holdDays = 1 → 9.5 >= 1 → not_now
    const state = chooseVerdictState(solTinyHoldEcon(), 1);
    expect(state).toBe("not_now");
  });
});

describe("chooseVerdictState – unknown (no data)", () => {
  it("returns unknown when fundingHourly is empty", () => {
    const r = carryEconomics({
      market: "SOL",
      amountMicro: "500000000",
      bufferBps: 2000,
      holdDays: 30,
      fundingHourly: [],
      fees: BASE_FEES,
      rateNow: null,
    });
    expect(r.ok).toBe(true);
    const state = chooseVerdictState(r as CarryEconomicsOk, 30);
    expect(state).toBe("unknown");
  });
});

// ─── buildVerdictBlock shape ──────────────────────────────────────────────────

describe("buildVerdictBlock – shape completeness", () => {
  it("all required fields are present and non-empty", () => {
    const block = buildVerdictBlock(solStdEcon(), 30, "standard");
    expect(typeof block.state).toBe("string");
    expect(block.state.length).toBeGreaterThan(0);
    expect(typeof block.market).toBe("string");
    expect(typeof block.asOf).toBe("string");
    expect(new Date(block.asOf).getTime()).toBeGreaterThan(0);
    expect(block.holdDays).toBe(30);
    expect(block.preset).toBe("standard");
    expect(Array.isArray(block.table)).toBe(true);
    expect(block.table.length).toBeGreaterThan(0);
    expect(Array.isArray(block.costs)).toBe(true);
    expect(block.costs.length).toBeGreaterThan(0);
    expect(Array.isArray(block.risks)).toBe(true);
    expect(block.risks.length).toBeGreaterThan(0);
    expect(typeof block.changeCondition).toBe("string");
    expect(block.changeCondition.length).toBeGreaterThan(0);
    expect(typeof block.nextStep).toBe("string");
    expect(block.nextStep.length).toBeGreaterThan(0);
  });

  it("table rows all have non-empty label and value strings", () => {
    const block = buildVerdictBlock(solStdEcon(), 30, "standard");
    for (const row of block.table) {
      expect(typeof row.label).toBe("string");
      expect(row.label.length).toBeGreaterThan(0);
      expect(typeof row.value).toBe("string");
      expect(row.value.length).toBeGreaterThan(0);
    }
  });

  it("net30d row has tone profit when positive", () => {
    const block = buildVerdictBlock(solStdEcon(), 30, "standard");
    // net30d = 2_318_400 > 0 → profit
    const netRow = block.table.find((r) => r.label.startsWith("Net after"));
    expect(netRow).toBeDefined();
    expect(netRow?.tone).toBe("profit");
  });

  it("net30d row has tone loss when funding is negative", () => {
    const block = buildVerdictBlock(solNegEcon(), 30, "standard");
    const netRow = block.table.find((r) => r.label.startsWith("Net after"));
    expect(netRow).toBeDefined();
    expect(netRow?.tone).toBe("loss");
  });

  it("costs total row matches carryEconomics total", () => {
    const econ = solStdEcon();
    const block = buildVerdictBlock(econ, 30, "standard");
    const totalRow = block.costs.find((r) => r.label.startsWith("Total"));
    expect(totalRow).toBeDefined();
    // 1_080_000 micro = 1.08 USDC
    expect(totalRow?.value).toContain("1.08");
  });

  it("bufferCoversRise appears in risks as a percentage string", () => {
    const block = buildVerdictBlock(solStdEcon(), 30, "standard");
    // bufferBps=2000 → bufferCoversRise = 0.2500 → +25.0%
    const riseRow = block.risks.find((r) => r.label.includes("Buffer covers"));
    expect(riseRow).toBeDefined();
    expect(riseRow?.value).toBe("+25.0%");
  });

  it("changeCondition for worth_it_by_rule mentions break-even rate", () => {
    const block = buildVerdictBlock(solStdEcon(), 30, "standard");
    expect(block.state).toBe("worth_it_by_rule");
    expect(block.changeCondition).toMatch(/break-even/i);
  });

  it("changeCondition for not_now mentions positive funding", () => {
    const block = buildVerdictBlock(solNegEcon(), 30, "standard");
    expect(block.state).toBe("not_now");
    expect(block.changeCondition).toMatch(/positive/i);
  });
});

// ─── CARRY_ECONOMICS_ACTIVITY ─────────────────────────────────────────────────

describe("CARRY_ECONOMICS_ACTIVITY metadata", () => {
  it("has the required ToolActivity shape", () => {
    expect(CARRY_ECONOMICS_ACTIVITY.action).toBe("analyze");
    expect(CARRY_ECONOMICS_ACTIVITY.visibility).toBe("primary");
    expect(Array.isArray(CARRY_ECONOMICS_ACTIVITY.domains)).toBe(true);
    expect(typeof CARRY_ECONOMICS_ACTIVITY.label.running).toBe("string");
    expect(typeof CARRY_ECONOMICS_ACTIVITY.label.done).toBe("string");
  });
});

// ─── runCarryEconomicsTool ────────────────────────────────────────────────────

const STRATEGIES = loadStrategies();
const BASE_CTX = {
  strategies: STRATEGIES,
  fundingPoints: SOL_1H,
  rateNow: "0.0000118",
  sessionMarket: "SOL",
  sessionAmountMicro: "500000000",
  sessionPreset: "standard",
};

describe("runCarryEconomicsTool – success path", () => {
  it("returns a verdictBlock and non-null output for valid SOL request", () => {
    const result = runCarryEconomicsTool({}, BASE_CTX);
    expect(result.verdictBlock).not.toBeNull();
    expect(typeof result.output).toBe("string");
    const parsed = JSON.parse(result.output) as Record<string, unknown>;
    expect(parsed.state).toBe("worth_it_by_rule");
    expect(parsed.market).toBe("SOL");
  });

  it("sources contains a phoenix entry", () => {
    const result = runCarryEconomicsTool({}, BASE_CTX);
    expect(result.sources.length).toBeGreaterThan(0);
    expect(result.sources[0]?.provider).toBe("phoenix");
  });

  it("note in output instructs model not to repeat figures", () => {
    const result = runCarryEconomicsTool({}, BASE_CTX);
    const parsed = JSON.parse(result.output) as Record<string, unknown>;
    expect(typeof parsed.note).toBe("string");
    expect(String(parsed.note)).toMatch(/No figures outside the card/i);
  });

  it("explicit args override session context", () => {
    const result = runCarryEconomicsTool(
      { market: "HYPE", preset: "conservative", holdDays: 14 },
      { ...BASE_CTX, sessionMarket: "SOL" },
    );
    expect(result.verdictBlock?.market).toBe("HYPE");
    expect(result.verdictBlock?.preset).toBe("conservative");
    expect(result.verdictBlock?.holdDays).toBe(14);
  });
});

describe("runCarryEconomicsTool – error cases", () => {
  it("returns error (no verdictBlock) for unknown market", () => {
    const result = runCarryEconomicsTool(
      { market: "DOGE" },
      { ...BASE_CTX, sessionMarket: undefined },
    );
    expect(result.verdictBlock).toBeNull();
    const parsed = JSON.parse(result.output) as Record<string, unknown>;
    expect(typeof parsed.error).toBe("string");
    expect(String(parsed.error)).toMatch(/DOGE/);
  });

  it("returns error when no amount provided", () => {
    const result = runCarryEconomicsTool(
      {},
      { ...BASE_CTX, sessionAmountMicro: undefined },
    );
    expect(result.verdictBlock).toBeNull();
    const parsed = JSON.parse(result.output) as Record<string, unknown>;
    expect(String(parsed.error)).toMatch(/ask_user/i);
  });

  it("returns error when amount is below strategy minimum", () => {
    // strategy min = 50 USDC = 50_000_000 micro; 10 USDC = 10_000_000
    const result = runCarryEconomicsTool(
      { amount: "10" },
      { ...BASE_CTX, sessionAmountMicro: undefined },
    );
    expect(result.verdictBlock).toBeNull();
    const parsed = JSON.parse(result.output) as Record<string, unknown>;
    expect(typeof parsed.error).toBe("string");
  });
});

describe("runCarryEconomicsTool – not_now on negative funding", () => {
  it("returns not_now state when funding data is negative", () => {
    const result = runCarryEconomicsTool(
      {},
      { ...BASE_CTX, fundingPoints: SOL_NEG, rateNow: "-0.0000050" },
    );
    expect(result.verdictBlock?.state).toBe("not_now");
  });
});
