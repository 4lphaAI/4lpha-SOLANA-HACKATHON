import { describe, expect, it } from "vitest";
import strategies from "../fixtures/strategies.json";
import { buildQuestion, presetsForMarket } from "../lib/copilot/questions";
import type { Strategy } from "../lib/types";

const carry = (strategies as unknown as { data: Strategy[] }).data.find((s) => s.id === "neutral-carry")!;
const ids = (market: string | undefined) => presetsForMarket(carry, market).map((p) => p.id);

describe("presetsForMarket (ruling 8)", () => {
  it("SOL, BTC and ETH get the three general levels only", () => {
    for (const m of ["SOL", "BTC", "ETH"]) expect(ids(m).sort()).toEqual(["conservative", "efficient", "standard"]);
  });

  it("HYPE gets only Conservative 35 % and Standard 25 %", () => {
    expect(ids("HYPE").sort()).toEqual(["conservative-hype", "standard-hype"]);
  });

  it("with no market yet, the HYPE-only levels are hidden", () => {
    expect(ids(undefined)).not.toContain("conservative-hype");
    expect(ids(undefined)).not.toContain("standard-hype");
  });

  it("the preset question uses the chosen market", () => {
    const q = buildQuestion("preset", [carry], carry.id, "q_1", "HYPE");
    expect(q?.options.map((o) => o.id).sort()).toEqual(["conservative-hype", "standard-hype"]);
    const sol = buildQuestion("preset", [carry], carry.id, "q_2", "SOL");
    expect(sol?.options.map((o) => o.id)).not.toContain("standard-hype");
  });
});
