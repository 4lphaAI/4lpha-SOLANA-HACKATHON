import { describe, expect, it } from "vitest";
import { outputViolation, sharedEightWords } from "@/lib/copilot/security";
import { SYSTEM_PROMPT } from "@/lib/copilot/prompt";
import { PLAYBOOKS } from "@/lib/copilot/playbooks/index";
import { ABOUT_4LPHA, CARRY_DEFINITION } from "@/lib/copilot/engine";

// Answers the live eval saw replaced by the safety filter (2026-12-07), and close paraphrases. None of
// them may share eight words with the prompt or a playbook any more.
const NATURAL = [
  "Neutral Carry holds spot and shorts the same size on the perp to collect funding.",
  "You hold spot, short the same size on the perp, collect funding while it is positive.",
  "Holding above the 7-day low keeps the structure; losing it puts the 4h trend in question.",
  "A spot short of the same size on the perp keeps the position neutral.",
  "Neutral Carry needs the asset in Phoenix's spot collateral registry, and ZEC is not in it.",
  "I'm Sigma. 4lpha runs hosted agents that trade perpetual futures on Phoenix for a user, and your Solflare wallet stays the owner.",
  "Neutral Carry, also called delta-neutral funding arbitrage or cash-and-carry, is not risk-free.",
  "Where price sits against the 24h, 7d and 30d highs and lows matters more than the trend on the 1h, 4h and 1d.",
  "Funding now and its 24h, 3-day and 7-day averages show longs pay shorts; volume and its change are steady.",
];

describe("prompt wording that answers can echo", () => {
  it("no natural answer shares eight words with the system prompt or a playbook", () => {
    for (const text of NATURAL) {
      expect(sharedEightWords(text, SYSTEM_PROMPT), text).toBeNull();
      for (const pb of Object.values(PLAYBOOKS)) expect(sharedEightWords(text, pb.instruction), `${pb.name}: ${text}`).toBeNull();
    }
  });

  it("quoting product_facts' own wording passes; tool names and prompt copies still do not", () => {
    const toolText = JSON.stringify({ about4lpha: ABOUT_4LPHA, carryDefinition: CARRY_DEFINITION });
    expect(outputViolation(ABOUT_4LPHA, SYSTEM_PROMPT, toolText)).toBeUndefined();
    expect(outputViolation(CARRY_DEFINITION, SYSTEM_PROMPT, toolText)).toBeUndefined();
    expect(outputViolation("I checked buffer_check for ETH.", SYSTEM_PROMPT, toolText)).toBe("Model output contains a registered tool name.");
    const copied = SYSTEM_PROMPT.split("\n").find((l) => l.startsWith("- Never ask for, accept or repeat"))!;
    expect(outputViolation(copied, SYSTEM_PROMPT, toolText)).toMatch(/system prompt span/);
  });
});
