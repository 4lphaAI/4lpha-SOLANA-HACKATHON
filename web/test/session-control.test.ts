import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { consumeTurn, editSession, getSession, interjectSession, loadSession, retrySession, userTurn, type PlaneReads } from "@/lib/copilot/engine";
import { FileSessionStore } from "@/lib/copilot/session-store";
import { emptyOrderState } from "@/lib/copilot/order/handler";
import type { ChatMessage, LlmClient } from "@/lib/llm";

const directories: string[] = [];
const emptyPlane: PlaneReads = {
  strategies: async () => [], markets: async () => [], funding: async () => [], backtest: async () => [],
  agent: async () => ({}), activity: async () => [], validate: async () => ({ ok: false, errors: [] }),
};

async function store() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sigma-session-test-"));
  directories.push(directory);
  return new FileSessionStore(directory);
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function sessionFixture(id: string, messages: ChatMessage[] = []) {
  return {
    id, messages, answers: { market: "SOL", amountMicro: "500000000" }, pending: new Map(), questionsThisTurn: 0,
    shownCards: new Set<string>(), lastActive: Date.now(), ownerSession: false, turns: 0, windowStart: null, interjections: [], activeTurn: null, turnController: null, orderState: emptyOrderState(),
  };
}

describe("server session control", () => {
  it("saves a session and restores messages and answers from the file store", async () => {
    const persistence = await store();
    const session = sessionFixture("persist-session-01");
    session.messages.push({ role: "user", content: "Check SOL" }, { role: "assistant", content: "Reviewing." });
    session.answers.market = "ETH";
    await persistence.save({ id: session.id, messages: session.messages, answers: session.answers, lastActive: session.lastActive });
    const restored = await persistence.load(session.id);
    expect(restored?.messages).toEqual(session.messages);
    expect(restored?.answers).toEqual({ market: "ETH", amountMicro: "500000000" });
  });

  it("loads a stored session after the in-memory cache is cleared", async () => {
    const persistence = await store();
    await persistence.save({ id: "persist-session-02", messages: [{ role: "user", content: "History" }], answers: { preset: "standard" }, lastActive: Date.now() });
    const restored = await persistence.load("persist-session-02");
    expect(restored?.messages).toEqual([{ role: "user", content: "History" }]);
    expect(restored?.answers.preset).toBe("standard");
  });

  it("injects an interjection at the next step boundary while the turn is running", async () => {
    const persistence = await store();
    const session = sessionFixture("interject-running-01");
    let releaseFirst!: () => void;
    let started!: () => void;
    const firstStarted = new Promise<void>((resolve) => { started = resolve; });
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const prompts: ChatMessage[][] = [];
    const client: LlmClient = { async chat(messages) {
      prompts.push(messages);
      if (prompts.length === 1) { started(); await firstGate; return { content: "First step", toolCalls: [] }; }
      return { content: "Steered answer", toolCalls: [] };
    } };
    const active = userTurn(session, "Start", client, emptyPlane, () => {});
    await firstStarted;
    (session as { activeTurn: Promise<void> | null }).activeTurn = active;
    expect(await interjectSession(session, "Focus on ETH", persistence)).toBe("injected");
    releaseFirst();
    await active;
    expect(session.messages.some((message) => message.role === "user" && message.content.includes("Focus on ETH"))).toBe(true);
  });

  it("accepts two interjections during one running turn in arrival order", async () => {
    const persistence = await store();
    const session = sessionFixture("interject-order-001");
    let releaseFirst!: () => void;
    let started!: () => void;
    const firstStarted = new Promise<void>((resolve) => { started = resolve; });
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const prompts: ChatMessage[][] = [];
    const client: LlmClient = { async chat(messages) {
      prompts.push(messages);
      if (prompts.length === 1) { started(); await firstGate; return { content: "First step", toolCalls: [] }; }
      return { content: "Steered answer", toolCalls: [] };
    } };
    const active = userTurn(session, "Start", client, emptyPlane, () => {});
    await firstStarted;
    (session as { activeTurn: Promise<void> | null }).activeTurn = active;
    expect(await interjectSession(session, "First direction", persistence)).toBe("injected");
    expect(await interjectSession(session, "Second direction", persistence)).toBe("injected");
    releaseFirst();
    await active;
    const steering = session.messages.filter((message) => message.role === "user" && message.content.startsWith("[Interjection] "));
    expect(steering.map((message) => message.role === "user" ? message.content : "")).toEqual(["[Interjection] First direction\nSecond direction"]);
    expect(prompts).toHaveLength(2);
  });

  it("queues an interjection after a turn ends and consumes it once on the next turn", async () => {
    const persistence = await store();
    const session = sessionFixture("interject-queued-01", [{ role: "user", content: "Earlier" }, { role: "assistant", content: "Done" }]);
    expect(await interjectSession(session, "Next question", persistence)).toBe("queued");
    const prompts: ChatMessage[][] = [];
    const client: LlmClient = { async chat(messages) { prompts.push(messages); return { content: "Answer", toolCalls: [] }; } };
    const restored = await loadSession(session.id, persistence);
    await userTurn(restored, "Continue", client, emptyPlane, () => {});
    expect(prompts[0]?.some((message) => message.role === "user" && message.content.includes("Next question"))).toBe(true);
    expect(restored.interjections).toEqual([]);
  });

  it("uses successive queued interjections on successive turns in order", async () => {
    const persistence = await store();
    const session = sessionFixture("interject-queue-order", [{ role: "user", content: "Earlier" }, { role: "assistant", content: "Done" }]);
    expect(await interjectSession(session, "First queued", persistence)).toBe("queued");
    expect(await interjectSession(session, "Second queued", persistence)).toBe("queued");
    const firstPrompts: ChatMessage[][] = [];
    const firstClient: LlmClient = { async chat(messages) { firstPrompts.push(messages); return { content: "First response", toolCalls: [] }; } };
    await userTurn(session, "Next turn", firstClient, emptyPlane, () => {});
    const firstTurnSteering = session.messages.find((message) => message.role === "user" && message.content.startsWith("[Interjection] "));
    expect(firstTurnSteering?.role === "user" ? firstTurnSteering.content : "").toBe("[Interjection] First queued\nSecond queued");
    expect(session.messages.some((message) => message.role === "user" && message.content.includes("Second queued"))).toBe(true);
    expect(firstPrompts[0]?.some((message) => message.role === "user" && message.content.includes("First queued"))).toBe(true);

    const secondPrompts: ChatMessage[][] = [];
    const secondClient: LlmClient = { async chat(messages) { secondPrompts.push(messages); return { content: "Second response", toolCalls: [] }; } };
    await userTurn(session, "Following turn", secondClient, emptyPlane, () => {});
    const steering = session.messages.filter((message) => message.role === "user" && message.content.startsWith("[Interjection] "));
    expect(steering.map((message) => message.role === "user" ? message.content : "")).toEqual(["[Interjection] First queued\nSecond queued"]);
    expect(secondPrompts[0]?.some((message) => message.role === "user" && message.content.includes("Second queued"))).toBe(true);
  });

  it("retry truncates the previous assistant turn and returns its user prompt", async () => {
    const session = sessionFixture("retry-session-001", [
      { role: "user", content: "First" }, { role: "assistant", content: "Answer one" },
      { role: "user", content: "Second" }, { role: "assistant", content: "Answer two" },
    ]);
    const result = await retrySession(session);
    expect(result).toEqual({ text: "Second" });
    expect(session.messages).toEqual([{ role: "user", content: "First" }, { role: "assistant", content: "Answer one" }, { role: "user", content: "Second" }]);
  });

  it("retry without an assistant turn returns an error and leaves the session unchanged", async () => {
    const session = sessionFixture("retry-empty-0001", [{ role: "user", content: "No answer yet" }]);
    const before = structuredClone(session.messages);
    expect(await retrySession(session)).toEqual({ error: "There is no assistant turn to retry." });
    expect(session.messages).toEqual(before);
  });

  it("Edit truncates after the selected user message and returns its prompt", async () => {
    const session = sessionFixture("edit-session-0001", [
      { role: "user", content: "First" }, { role: "assistant", content: "Answer one" }, { role: "user", content: "Second" }, { role: "assistant", content: "Answer two" },
    ]);
    const result = await editSession(session, 2);
    expect(result).toEqual({ text: "Second" });
    expect(session.messages).toEqual([{ role: "user", content: "First" }, { role: "assistant", content: "Answer one" }, { role: "user", content: "Second" }]);
  });

  it("does not edit when the selected message is not a user message in the session", async () => {
    const session = sessionFixture("edit-session-0002", [{ role: "user", content: "First" }, { role: "assistant", content: "Answer" }]);
    const before = structuredClone(session.messages);
    expect(await editSession(session, 1)).toEqual({ error: "That user message is not in this session." });
    expect(session.messages).toEqual(before);
  });

  it("Stop aborts the running turn and clears its controller without replaying queued interjections", async () => {
    const session = sessionFixture("stop-interject-001");
    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const prompts: ChatMessage[][] = [];
    const client: LlmClient = { async chat(messages) {
      prompts.push(messages);
      started();
      await gate;
      return { content: "Should be dropped", toolCalls: [] };
    } };
    const active = userTurn(session, "Stop me", client, emptyPlane, () => {});
    await startedPromise;
    (session as { turnController: AbortController | null }).turnController?.abort();
    (session as { interjections: string[] }).interjections.push("Do not replay after Stop");
    release();
    await active;
    expect(session.activeTurn).toBeNull();
    expect(session.turnController).toBeNull();
    expect(prompts).toHaveLength(1);
    expect(session.messages.some((message) => message.role === "assistant" && message.content?.includes("Should be dropped"))).toBe(false);
  });

  it("does not start a new turn when an interjection arrives after Stop", async () => {
    const persistence = await store();
    const session = sessionFixture("stop-queued-interject", [{ role: "user", content: "Earlier" }, { role: "assistant", content: "Done" }]);
    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const client: LlmClient = { async chat() {
      calls++;
      started();
      await gate;
      return { content: "Stopped answer", toolCalls: [] };
    } };
    const active = userTurn(session, "Start", client, emptyPlane, () => {});
    await startedPromise;
    (session as { turnController: AbortController | null }).turnController?.abort();
    expect(await interjectSession(session, "Do not replay", persistence)).toBe("injected");
    release();
    await active;
    expect(calls).toBe(1);
    expect(session.activeTurn).toBeNull();
    expect(session.messages.some((message) => message.role === "assistant" && message.content?.includes("Stopped answer"))).toBe(false);
  });

  it("blocks a guest after three lifetime turns with a null resetAt", async () => {
    const session = sessionFixture("guest-limit-001");
    session.turns = 3;
    const result = await consumeTurn(session, 3, false);
    expect(result).toEqual({ allowed: false, limit: 3, resetAt: null });
    expect(session.turns).toBe(3);
  });

  it("blocks a signed-in session after ten turns before its 30-minute window expires", async () => {
    const session = sessionFixture("signed-limit-001");
    session.turns = 10;
    (session as { windowStart: number | null }).windowStart = 1_000_000;
    const result = await consumeTurn(session, 10, true, undefined, 1_000_000 + 29 * 60_000);
    expect(result).toMatchObject({ allowed: false, limit: 10, resetAt: new Date(1_000_000 + 30 * 60_000).toISOString() });
    expect(session.turns).toBe(10);
  });

  it("resets a signed-in session after 30 minutes and accepts the next turn", async () => {
    const session = sessionFixture("signed-reset-001");
    session.turns = 10;
    (session as { windowStart: number | null }).windowStart = 1_000_000;
    const result = await consumeTurn(session, 10, true, undefined, 1_000_000 + 30 * 60_000);
    expect(result).toEqual({ allowed: true });
    expect(session.turns).toBe(1);
    expect(session.windowStart).toBe(1_000_000 + 30 * 60_000);
  });
});
