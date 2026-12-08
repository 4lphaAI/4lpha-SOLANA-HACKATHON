import { describe, expect, it } from "vitest";
import { isKnownBlock, makeBlockRef } from "@/components/copilot/BlockBoundary";
import {
  initialPanelState,
  panelReducer,
  type PanelQuestion,
} from "@/components/copilot/MultiQuestionPanel";

// ---------------------------------------------------------------------------
// makeBlockRef
// ---------------------------------------------------------------------------

describe("makeBlockRef", () => {
  it("formats namespace.blockType@version correctly", () => {
    expect(makeBlockRef("sigma", "history", 1)).toBe("sigma.history@1");
  });

  it("handles multi-word block types", () => {
    expect(makeBlockRef("sigma", "next_steps", 1)).toBe("sigma.next_steps@1");
  });

  it("handles higher version numbers", () => {
    expect(makeBlockRef("sigma", "verdict", 2)).toBe("sigma.verdict@2");
  });
});

// ---------------------------------------------------------------------------
// isKnownBlock
// ---------------------------------------------------------------------------

describe("isKnownBlock", () => {
  it("returns true for history@1", () => expect(isKnownBlock("history", 1)).toBe(true));
  it("returns true for signal@1", () => expect(isKnownBlock("signal", 1)).toBe(true));
  it("returns true for agent@1", () => expect(isKnownBlock("agent", 1)).toBe(true));
  it("returns true for strategy@1", () => expect(isKnownBlock("strategy", 1)).toBe(true));
  it("returns true for next_steps@1", () => expect(isKnownBlock("next_steps", 1)).toBe(true));
  it("returns true for question_panel@1", () => expect(isKnownBlock("question_panel", 1)).toBe(true));
  it("returns false for unknown block type", () => expect(isKnownBlock("unknown_card", 1)).toBe(false));
  it("returns false for a known type at the wrong version", () => expect(isKnownBlock("history", 2)).toBe(false));
  it("returns true for verdict@1 (WP-A2 carry-over)", () => expect(isKnownBlock("verdict", 1)).toBe(true));
  it("returns true for deploy@1 (WP-B3)", () => expect(isKnownBlock("deploy", 1)).toBe(true));
});

// ---------------------------------------------------------------------------
// panelReducer
// ---------------------------------------------------------------------------

const Q1: PanelQuestion = {
  questionId: "q1",
  header: "Strategy",
  question: "Which strategy?",
  multiSelect: false,
  options: [
    { id: "carry", label: "Neutral Carry" },
    { id: "grid", label: "Grid" },
    { id: "regime", label: "Regime Switch", highRisk: true },
  ],
};

const Q2: PanelQuestion = {
  questionId: "q2",
  header: "Market",
  question: "Which market?",
  multiSelect: true,
  minPicks: 1,
  maxPicks: 2,
  options: [
    { id: "SOL", label: "SOL" },
    { id: "BTC", label: "BTC" },
    { id: "ETH", label: "ETH" },
  ],
};

const QUESTIONS = [Q1, Q2];

describe("panelReducer", () => {
  it("starts at index 0 with no answers", () => {
    const s = initialPanelState();
    expect(s.currentIndex).toBe(0);
    expect(s.answers).toEqual({});
    expect(s.skipped).toEqual({});
  });

  it("pick on a single-select question replaces the selection", () => {
    const s0 = initialPanelState();
    const s1 = panelReducer(s0, QUESTIONS, { type: "pick", questionId: "q1", optionId: "carry" });
    expect(s1.answers["q1"]).toEqual(["carry"]);
    const s2 = panelReducer(s1, QUESTIONS, { type: "pick", questionId: "q1", optionId: "grid" });
    expect(s2.answers["q1"]).toEqual(["grid"]);
  });

  it("pick on a multi-select question toggles the option", () => {
    const s0 = { ...initialPanelState(), currentIndex: 1 };
    const s1 = panelReducer(s0, QUESTIONS, { type: "pick", questionId: "q2", optionId: "SOL" });
    expect(s1.answers["q2"]).toEqual(["SOL"]);
    const s2 = panelReducer(s1, QUESTIONS, { type: "pick", questionId: "q2", optionId: "SOL" });
    expect(s2.answers["q2"]).toEqual([]);
  });

  it("maxPicks prevents adding beyond the limit", () => {
    const s0 = { ...initialPanelState(), currentIndex: 1 };
    const s1 = panelReducer(s0, QUESTIONS, { type: "pick", questionId: "q2", optionId: "SOL" });
    const s2 = panelReducer(s1, QUESTIONS, { type: "pick", questionId: "q2", optionId: "BTC" });
    // at max (2), adding ETH should be ignored
    const s3 = panelReducer(s2, QUESTIONS, { type: "pick", questionId: "q2", optionId: "ETH" });
    expect(s3.answers["q2"]).toHaveLength(2);
    expect(s3.answers["q2"]).not.toContain("ETH");
  });

  it("next advances to the next question when min is met", () => {
    const s0 = initialPanelState();
    const s1 = panelReducer(s0, QUESTIONS, { type: "pick", questionId: "q1", optionId: "carry" });
    const s2 = panelReducer(s1, QUESTIONS, { type: "next" });
    expect(s2.currentIndex).toBe(1);
  });

  it("next does not advance when min picks not met", () => {
    const s0 = initialPanelState(); // no picks on Q1
    const s1 = panelReducer(s0, QUESTIONS, { type: "next" });
    expect(s1.currentIndex).toBe(0);
  });

  it("back decrements the index", () => {
    const s0 = { ...initialPanelState(), currentIndex: 1 };
    const s1 = panelReducer(s0, QUESTIONS, { type: "back" });
    expect(s1.currentIndex).toBe(0);
  });

  it("back does not go below 0", () => {
    const s0 = initialPanelState();
    const s1 = panelReducer(s0, QUESTIONS, { type: "back" });
    expect(s1.currentIndex).toBe(0);
  });

  it("skip marks the question skipped and advances", () => {
    const s0 = initialPanelState();
    const s1 = panelReducer(s0, QUESTIONS, { type: "skip", questionId: "q1" });
    expect(s1.skipped["q1"]).toBe(true);
    expect(s1.currentIndex).toBe(1);
  });

  it("next advances past a skipped question (no picks required)", () => {
    const s0 = initialPanelState();
    const s1 = panelReducer(s0, QUESTIONS, { type: "skip", questionId: "q1" });
    // Now at Q2 (index 1). Skip it too.
    const s2 = panelReducer(s1, QUESTIONS, { type: "skip", questionId: "q2" });
    expect(s2.currentIndex).toBe(2); // past all questions
  });

  it("pick is ignored when questionId does not match the current question", () => {
    const s0 = initialPanelState(); // at Q1
    const s1 = panelReducer(s0, QUESTIONS, { type: "pick", questionId: "q2", optionId: "SOL" });
    expect(s1.answers["q2"]).toBeUndefined();
  });
});
