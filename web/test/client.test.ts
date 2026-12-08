import { describe, expect, it, vi } from "vitest";
import { dispatch, type Handlers } from "@/lib/copilot/client";

function legacyHandlers(): Handlers {
  return {
    text: vi.fn(),
    toolStart: vi.fn(),
    toolResult: vi.fn(),
    question: vi.fn(),
    card: vi.fn(),
    history: vi.fn(),
    agent: vi.fn(),
    nextSteps: vi.fn(),
    signal: vi.fn(),
    disclaimer: vi.fn(),
    error: vi.fn(),
  };
}

describe("copilot client legacy step callbacks", () => {
  it("falls back to legacy handlers for the new tool events", () => {
    const handlers = legacyHandlers();
    dispatch(`event: tool_start\ndata: ${JSON.stringify({
      toolId: "tool-42",
      tool: "market_snapshot",
      activity: { action: "read", domains: ["market"], visibility: "primary", label: { running: "Checking markets", done: "Checked markets" } },
      startedAt: "2026-12-05T00:00:00.000Z",
    })}`, handlers);
    dispatch(`event: tool_result\ndata: ${JSON.stringify({
      toolId: "tool-42",
      tool: "market_snapshot",
      ok: true,
      durationMs: 125,
      sources: [],
    })}`, handlers);

    expect(handlers.toolStart).toHaveBeenCalledWith("Checking markets");
    expect(handlers.toolResult).toHaveBeenCalledWith("Checking markets");
  });
});
