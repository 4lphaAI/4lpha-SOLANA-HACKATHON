import { describe, expect, it } from "vitest";
import {
  DEFAULT_ACCESS,
  MAX_AUTO_STEPS,
  autoNextAction,
  isInternalHref,
  parseAccessMode,
  pickAutoStep,
} from "@/lib/copilot/access";
import type { AgentCardEvent, NextStepsEvent, StrategyCardEvent } from "@/lib/types";

const agent: AgentCardEvent = {
  cardId: "c1",
  strategyId: "neutral-carry",
  name: "Neutral Carry",
  tagline: "t",
  market: "SOL",
  markets: ["SOL", "BTC"],
  facts: [],
  permissions: [],
};

const strategy = {
  draftId: "d1",
  summary: [],
  permissions: [],
  normalized: { strategyId: "neutral-carry", market: "SOL" },
} as unknown as StrategyCardEvent;

const next = (actions: NextStepsEvent["actions"]): NextStepsEvent => ({ cardId: "n1", title: "Next", actions });

describe("access mode", () => {
  it("defaults to manual and fails closed on unknown values", () => {
    expect(DEFAULT_ACCESS).toBe("manual");
    expect(parseAccessMode(null)).toBe("manual");
    expect(parseAccessMode("FULL-ACCESS")).toBe("manual");
    expect(parseAccessMode("bypass")).toBe("manual");
    expect(parseAccessMode("full-access")).toBe("full-access");
  });

  it("manual mode never takes a step", () => {
    expect(pickAutoStep({ kind: "agent", card: agent }, "manual", 0)).toBeNull();
    expect(pickAutoStep({ kind: "card", card: strategy }, "manual", 0)).toBeNull();
  });

  it("full access picks the suggested agent with a code-checked choice", () => {
    expect(pickAutoStep({ kind: "agent", card: agent }, "full-access", 0)).toEqual({
      kind: "send",
      text: "Set up Neutral Carry on SOL",
      select: { strategyId: "neutral-carry", market: "SOL" },
    });
  });

  it("refuses an agent card whose default market is not in its list", () => {
    expect(pickAutoStep({ kind: "agent", card: { ...agent, market: "DOGE" } }, "full-access", 0)).toBeNull();
  });

  it("opens a validated plan in the deploy flow (the wallet still signs)", () => {
    expect(pickAutoStep({ kind: "card", card: strategy }, "full-access", 0)).toEqual({ kind: "open_deploy", card: strategy });
  });

  it("stops after the step budget", () => {
    expect(pickAutoStep({ kind: "agent", card: agent }, "full-access", MAX_AUTO_STEPS)).toBeNull();
  });

  it("next steps: takes a choice or an internal page, never a plain question or an outside link", () => {
    expect(autoNextAction([{ id: "a", label: "More", send: { text: "Tell me more" } }])).toBeNull();
    expect(autoNextAction([{ id: "a", label: "Phoenix", href: "https://phoenix.trade/x" }])).toBeNull();
    expect(autoNextAction([{ id: "a", label: "Deploy", href: "/deploy/neutral-carry" }])).toEqual({ kind: "navigate", href: "/deploy/neutral-carry" });
    expect(
      autoNextAction([
        { id: "a", label: "More", send: { text: "Tell me more" } },
        { id: "b", label: "Go", primary: true, send: { text: "Set it up", select: { strategyId: "grid", market: "SOL" } } },
      ]),
    ).toEqual({ kind: "send", text: "Set it up", select: { strategyId: "grid", market: "SOL" } });
  });

  it("only same-origin paths count as internal", () => {
    expect(isInternalHref("/agent")).toBe(true);
    expect(isInternalHref("//evil.example")).toBe(false);
    expect(isInternalHref("javascript:alert(1)")).toBe(false);
    expect(isInternalHref("/\\evil.example")).toBe(false);
  });

  it("blocks: signal (long/short), verdict and question panels are never automatic", () => {
    const signal = { actions: [{ id: "l", label: "Go long on Phoenix", href: "https://phoenix.trade" }] };
    expect(pickAutoStep({ kind: "block", blockType: "signal", version: 1, data: signal }, "full-access", 0)).toBeNull();
    expect(pickAutoStep({ kind: "block", blockType: "verdict", version: 1, data: { state: "worth_it_by_rule" } }, "full-access", 0)).toBeNull();
    expect(pickAutoStep({ kind: "block", blockType: "question_panel", version: 1, data: { questions: [] } }, "full-access", 0)).toBeNull();
  });

  it("blocks: agent, strategy and next steps follow the same rules as the legacy cards", () => {
    expect(pickAutoStep({ kind: "block", blockType: "agent", version: 1, data: agent }, "full-access", 0)?.kind).toBe("send");
    expect(pickAutoStep({ kind: "block", blockType: "strategy", version: 1, data: strategy }, "full-access", 0)?.kind).toBe("open_deploy");
    expect(pickAutoStep({ kind: "block", blockType: "strategy", version: 2, data: strategy }, "full-access", 0)).toBeNull();
    expect(pickAutoStep({ kind: "block", blockType: "agent", version: 1, data: { bogus: true } }, "full-access", 0)).toBeNull();
  });
});

describe('questions never trigger an automatic step', () => {
  it('reads questions in English and Vietnamese, not orders', async () => {
    const { readsAsQuestion } = await import('../lib/copilot/access');
    expect(readsAsQuestion('should I long or short BTC')).toBe(true);
    expect(readsAsQuestion('Should I long or short SOL?')).toBe(true);
    expect(readsAsQuestion('có nên long SOL không')).toBe(true);
    expect(readsAsQuestion('long BTC $5 5x stop loss 5%')).toBe(false);
    expect(readsAsQuestion('short SOL $3 3x limit at 61 stop loss 5%')).toBe(false);
    expect(readsAsQuestion('Set up Futures DCA on BTC')).toBe(false);
  });
});
