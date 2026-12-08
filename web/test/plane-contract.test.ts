// The plane proxy route is the operator's (lib/manual/proxy.ts, tested on their side).
import { describe, expect, it } from "vitest";
import { ownerAgent, plane } from "@/lib/plane";

describe("owner agents (GET /v1/owners/:owner/agents)", () => {
  it("picks the active agent, else the newest", () => {
    expect(ownerAgent([{ agentId: "a", state: "stopped" }, { agentId: "b", state: "running" }])?.agentId).toBe("b");
    expect(ownerAgent([{ agentId: "a", state: "stopped" }])?.agentId).toBe("a");
    expect(ownerAgent([])).toBeNull();
    expect(ownerAgent({ not: "a list" })).toBeNull();
  });

  it("fixtures serve the contract path, and activity follows the agent id", async () => {
    const a = (await plane.agent("7xKXsample")) as { agentId?: string } | null;
    expect(a?.agentId).toBe("ag_sample0001");
    const act = (await plane.activity("7xKXsample")) as { items?: unknown[] } | null;
    expect(Array.isArray(act?.items)).toBe(true);
  });
});
