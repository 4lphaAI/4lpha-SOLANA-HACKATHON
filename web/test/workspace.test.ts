import { describe, expect, it } from "vitest";
import { getSession, userTurn, type PlaneReads } from "@/lib/copilot/engine";
import { MAX_SESSIONS, parseSessions, removeSession, titleFrom, upsertSession, type StoredSession } from "@/lib/copilot/sessions";
import { restoreItems, type Item } from "@/components/copilot/Copilot";
import { fixtureGet, fixtureValidate } from "@/lib/fixturePlane";
import type { ChatMessage, LlmClient } from "@/lib/llm";
import type { CopilotEvent, Strategy } from "@/lib/types";

const plane: PlaneReads = {
  strategies: async () => fixtureGet<Strategy[]>("/v1/strategies"),
  markets: async () => fixtureGet("/v1/markets"),
  funding: async () => fixtureGet("/v1/markets/SOL/funding"),
  backtest: async (id) => fixtureGet(`/v1/strategies/${id}/backtest`),
  agent: async () => fixtureGet("/v1/agents/x"),
  activity: async () => fixtureGet("/v1/agents/x/activity"),
  validate: async (d) => fixtureValidate(d),
};

const s = (id: string, updatedAt: number, items: unknown[] = []): StoredSession => ({ id, title: id, updatedAt, items });

describe("session list", () => {
  it("titles from the first message, one line, cut at a word", () => {
    expect(titleFrom("  How does\nNeutral Carry work?  ")).toBe("How does Neutral Carry work?");
    const t = titleFrom("Is a 500 USDC Neutral Carry on SOL worth it now given the funding history and fees?");
    expect(t.endsWith("...")).toBe(true);
    expect(t.length).toBeLessThanOrEqual(51);
    expect(titleFrom("   ")).toBe("New chat");
  });

  it("keeps newest first, replaces by id and caps the count", () => {
    let list: StoredSession[] = [];
    for (let i = 0; i < MAX_SESSIONS + 5; i++) list = upsertSession(list, s(`session-${String(i).padStart(3, "0")}`, i));
    expect(list).toHaveLength(MAX_SESSIONS);
    expect(list[0]?.id).toBe(`session-${String(MAX_SESSIONS + 4).padStart(3, "0")}`);
    list = upsertSession(list, s("session-010", 999));
    expect(list[0]?.id).toBe("session-010");
    expect(list.filter((x) => x.id === "session-010")).toHaveLength(1);
    expect(removeSession(list, "session-010").some((x) => x.id === "session-010")).toBe(false);
  });

  it("drops malformed storage instead of throwing", () => {
    expect(parseSessions("not json")).toEqual([]);
    expect(parseSessions(JSON.stringify({ a: 1 }))).toEqual([]);
    const ok = s("good-session-1", 1);
    const parsed = parseSessions(JSON.stringify([ok, { id: "x", title: 1 }, { id: "../../bad id", title: "t", updatedAt: 1, items: [] }]));
    expect(parsed.map((x) => x.id)).toEqual(["good-session-1"]);
  });

  it("marks steps that were running when the page closed as finished", () => {
    const items: Item[] = [{ id: "a", kind: "status", label: "Loading backtest", done: false }];
    expect(restoreItems(items)[0]).toMatchObject({ done: true });
  });
});

describe("stop", () => {
  it("stops between tools, pairs every tool call with a result and skips the disclaimer", async () => {
    const session = getSession("stop-session-1");
    const ac = new AbortController();
    let calls = 0;
    const client: LlmClient = {
      async chat(_messages: ChatMessage[]) {
        calls++;
        return {
          content: "Checking.",
          toolCalls: [
            { id: "t1", name: "product_facts", arguments: "{}" },
            { id: "t2", name: "market_snapshot", arguments: "{}" },
          ],
        };
      },
    };
    const events: CopilotEvent[] = [];
    // Stop as soon as the first tool starts.
    const emit = (e: CopilotEvent) => {
      events.push(e);
      if (e.type === "tool_start") ac.abort();
    };
    await userTurn(session, "facts", client, plane, emit, undefined, ac.signal);
    expect(calls).toBe(1);
    const toolMsgs = session.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
    expect(toolMsgs).toEqual(["t1", "t2"]);
    expect(session.messages.find((m) => m.role === "tool" && m.tool_call_id === "t2")?.content).toContain("interrupted");
    expect(events.some((e) => e.type === "disclaimer")).toBe(false);
  });

  it("drops a model answer that arrives after Stop", async () => {
    const session = getSession("stop-session-2");
    const ac = new AbortController();
    const client: LlmClient = {
      async chat() {
        ac.abort();
        return { content: "Late answer.", toolCalls: [] };
      },
    };
    const events: CopilotEvent[] = [];
    await userTurn(session, "hi", client, plane, (e) => events.push(e), undefined, ac.signal);
    expect(events.some((e) => e.type === "text_delta")).toBe(false);
    expect(session.messages.at(-1)?.role).toBe("user");
  });
});
