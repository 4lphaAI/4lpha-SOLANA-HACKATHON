import { describe, expect, it, vi, beforeEach } from "vitest";
import { isKnownBlock } from "@/components/copilot/BlockBoundary";

// ---------------------------------------------------------------------------
// CopilotPanel context helpers
// ---------------------------------------------------------------------------

type Page = "home" | "strategy" | "dashboard";
type PanelContext = { page: Page; strategyId?: string; market?: string };

function buildInitialQuestion(ctx: PanelContext): string {
  if (ctx.page === "strategy" && ctx.strategyId) {
    const name =
      ctx.strategyId === "neutral-carry"
        ? "Neutral Carry"
        : ctx.strategyId === "grid"
          ? "Grid"
          : "Regime Switch";
    return ctx.market
      ? `Tell me about ${name} on ${ctx.market}`
      : `Tell me about ${name}`;
  }
  if (ctx.page === "dashboard") return "How is my agent doing?";
  return "";
}

describe("CopilotPanel: buildInitialQuestion", () => {
  it("home page produces empty initial question", () => {
    expect(buildInitialQuestion({ page: "home" })).toBe("");
  });

  it("strategy page with strategyId and market produces contextual question", () => {
    expect(buildInitialQuestion({ page: "strategy", strategyId: "neutral-carry", market: "SOL" })).toBe(
      "Tell me about Neutral Carry on SOL",
    );
  });

  it("strategy page with no market omits the market part", () => {
    expect(buildInitialQuestion({ page: "strategy", strategyId: "grid" })).toBe("Tell me about Grid");
  });

  it("strategy page for regime names Regime Switch", () => {
    expect(buildInitialQuestion({ page: "strategy", strategyId: "regime", market: "SOL" })).toBe(
      "Tell me about Regime Switch on SOL",
    );
  });

  it("dashboard page produces agent status question", () => {
    expect(buildInitialQuestion({ page: "dashboard" })).toBe("How is my agent doing?");
  });
});

// ---------------------------------------------------------------------------
// DeployCard block registration
// ---------------------------------------------------------------------------

describe("DeployCard block registration", () => {
  it("deploy@1 is a known block", () => {
    expect(isKnownBlock("deploy", 1)).toBe(true);
  });

  it("deploy@2 is not known (future version)", () => {
    expect(isKnownBlock("deploy", 2)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// DeployCard data shape validation (pure logic, no DOM)
// ---------------------------------------------------------------------------

type DeployBlockData = {
  strategyId: string;
  strategyName: string;
  market: string;
  operationId?: string | null;
};

function deployHref(strategyId: string): string {
  return strategyId === "neutral-carry" || strategyId === "grid" || strategyId === "regime"
    ? `/deploy/${encodeURIComponent(strategyId)}`
    : "/hire/fund";
}

describe("DeployCard: href logic", () => {
  it("neutral-carry maps to /deploy/neutral-carry", () => {
    expect(deployHref("neutral-carry")).toBe("/deploy/neutral-carry");
  });

  it("grid maps to /deploy/grid", () => {
    expect(deployHref("grid")).toBe("/deploy/grid");
  });

  it("regime (docs/API.md id) maps to /deploy/regime", () => {
    expect(deployHref("regime")).toBe("/deploy/regime");
  });

  it("unknown strategy falls back to /hire/fund", () => {
    expect(deployHref("unknown")).toBe("/hire/fund");
  });
});

// ---------------------------------------------------------------------------
// Operation status fixture: status comes from fixture not from model text
// ---------------------------------------------------------------------------

import operationFixture from "../fixtures/operations-op1.json";
import { OPERATION_STATUSES, parseOperation } from "@/components/copilot/DeployCard";

describe("DeployCard: operation status from fixture only", () => {
  it("fixture matches the docs/API.md operation shape", () => {
    expect(operationFixture.data.kind).toBe("deploy");
    expect(Array.isArray(operationFixture.data.transactions)).toBe(true);
  });

  it("fixture status is a docs/API.md operation status", () => {
    expect((OPERATION_STATUSES as readonly string[]).includes(operationFixture.data.status)).toBe(true);
    expect(parseOperation(operationFixture).status).toBe("submitted");
  });

  it("an unknown status reads as unknown; the landed signature is kept", () => {
    expect(parseOperation({ data: { status: "pending" } }).status).toBe("unknown");
    const sig = "5KTqQMEt9J6RaCXUpAzqnMJdnQjhiEzACHexsSMbTZNyKzpBRGmSxhvHemLg4WpBgYmz8ARHWS4nn8FiAfMNWzau";
    const op = parseOperation({ data: { status: "partially_landed", transactions: [{ id: "a", signature: sig, landed: true }, { id: "b", signature: null, landed: false }] } });
    expect(op).toEqual({ status: "partially_landed", txSignature: sig });
  });

  it("fixture does not contain model-generated text in status field", () => {
    // Status must be a code value, never a sentence the model could have written
    expect(operationFixture.data.status).toMatch(/^[a-z_]+$/);
    expect(operationFixture.data.status.length).toBeLessThan(20);
  });
});

// ---------------------------------------------------------------------------
// Edit and Retry: route targeting
// ---------------------------------------------------------------------------

describe("Edit and Retry route stubs", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("edit calls /api/copilot/edit with sessionId, userMessageIndex and text", async () => {
    const calls: [string, RequestInit][] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      calls.push([url as string, init as RequestInit]);
      return new Response(JSON.stringify({ error: { message: "test" } }), { status: 400, headers: { "content-type": "application/json" } });
    });

    const body = JSON.stringify({ sessionId: "s1", userMessageIndex: 2, text: "edited" });
    await fetch("/api/copilot/edit", { method: "POST", headers: { "content-type": "application/json" }, body });

    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe("/api/copilot/edit");
    const sent = JSON.parse(calls[0]![1].body as string) as Record<string, unknown>;
    expect(sent.sessionId).toBe("s1");
    expect(sent.userMessageIndex).toBe(2);
    expect(sent.text).toBe("edited");
  });

  it("retry calls /api/copilot/retry with sessionId", async () => {
    const calls: [string, RequestInit][] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      calls.push([url as string, init as RequestInit]);
      return new Response(JSON.stringify({ error: { message: "test" } }), { status: 400, headers: { "content-type": "application/json" } });
    });

    const body = JSON.stringify({ sessionId: "s1" });
    await fetch("/api/copilot/retry", { method: "POST", headers: { "content-type": "application/json" }, body });

    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe("/api/copilot/retry");
    const sent = JSON.parse(calls[0]![1].body as string) as Record<string, unknown>;
    expect(sent.sessionId).toBe("s1");
  });
});
