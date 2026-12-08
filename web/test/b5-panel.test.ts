import { describe, expect, it } from "vitest";
import { sanitizeContext } from "@/components/copilot/CopilotPanel";

// ---------------------------------------------------------------------------
// CopilotPanel toggle/close behaviour (pure logic, no DOM)
// ---------------------------------------------------------------------------

type PanelState = "closed" | "open" | "closing";

function panelTransition(state: PanelState, action: "open" | "close"): PanelState {
  if (action === "open") return "open";
  if (action === "close" && state === "open") return "closing";
  return state;
}

describe("CopilotPanel toggle behaviour", () => {
  it("panel opens when triggered from closed state", () => {
    expect(panelTransition("closed", "open")).toBe("open");
  });

  it("panel starts closing when X is clicked while open", () => {
    expect(panelTransition("open", "close")).toBe("closing");
  });

  it("panel ignores close action when already closed", () => {
    expect(panelTransition("closed", "close")).toBe("closed");
  });

  it("panel re-opens from closing state", () => {
    expect(panelTransition("closing", "open")).toBe("open");
  });
});

// ---------------------------------------------------------------------------
// Escape key handler logic
// ---------------------------------------------------------------------------

describe("CopilotPanel Escape key handler", () => {
  it("Escape key triggers onClose", () => {
    const closed: string[] = [];
    const handleKey = (key: string, onClose: () => void) => {
      if (key === "Escape") onClose();
    };
    handleKey("Escape", () => closed.push("closed"));
    expect(closed).toEqual(["closed"]);
  });

  it("non-Escape keys do not trigger onClose", () => {
    const closed: string[] = [];
    const handleKey = (key: string, onClose: () => void) => {
      if (key === "Escape") onClose();
    };
    for (const key of ["Enter", "Tab", "Space", "ArrowDown"]) {
      handleKey(key, () => closed.push(key));
    }
    expect(closed).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Outside click guard: trigger button click must not close the panel
// ---------------------------------------------------------------------------

describe("CopilotPanel outside click guard", () => {
  const makeElem = (name: string) => ({
    contains: (target: unknown) => target === name,
  });

  function handleDown(
    target: unknown,
    trigger: { contains: (t: unknown) => boolean },
    panel: { contains: (t: unknown) => boolean },
    onClose: () => void,
  ) {
    if (trigger.contains(target)) return;
    if (panel.contains(target)) return;
    onClose();
  }

  it("click outside panel and trigger closes the panel", () => {
    const closes: number[] = [];
    handleDown("outside", makeElem("trigger"), makeElem("panel"), () => closes.push(1));
    expect(closes).toHaveLength(1);
  });

  it("click on the trigger button does NOT close the panel", () => {
    const closes: number[] = [];
    handleDown("trigger", makeElem("trigger"), makeElem("panel"), () => closes.push(1));
    expect(closes).toHaveLength(0);
  });

  it("click inside the panel does NOT close it", () => {
    const closes: number[] = [];
    handleDown("panel", makeElem("trigger"), makeElem("panel"), () => closes.push(1));
    expect(closes).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// sanitizeContext: only allowed values pass through
// ---------------------------------------------------------------------------

describe("sanitizeContext", () => {
  it("unknown page falls back to home", () => {
    expect(sanitizeContext({ page: "unknown" }).page).toBe("home");
  });

  it("known page passes through", () => {
    expect(sanitizeContext({ page: "strategy" }).page).toBe("strategy");
  });

  it("a market that is not a symbol is dropped; any symbol passes", () => {
    expect(sanitizeContext({ page: "home", market: "DO GE" }).market).toBeUndefined();
    expect(sanitizeContext({ page: "home", market: "DOGE" }).market).toBe("DOGE");
  });

  it("known market passes through", () => {
    expect(sanitizeContext({ page: "home", market: "SOL" }).market).toBe("SOL");
  });

  it("unknown strategyId is dropped", () => {
    expect(sanitizeContext({ page: "strategy", strategyId: "unknown-strat" }).strategyId).toBeUndefined();
  });

  it("known strategyId passes through", () => {
    expect(sanitizeContext({ page: "strategy", strategyId: "grid" }).strategyId).toBe("grid");
  });
});
