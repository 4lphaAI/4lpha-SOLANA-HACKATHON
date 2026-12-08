import { describe, expect, it } from "vitest";
import { readSurface, surfaceInstruction } from "@/lib/copilot/page";
import { getSession, userTurn } from "@/lib/copilot/engine";
import { fixtureGet } from "@/lib/fixturePlane";
import type { ChatMessage } from "@/lib/llm";
import spec from "./eval/scenarios.json";

describe("surface-adaptive answers", () => {
  it("reads the surface the browser sent; anything else is the full chat", () => {
    expect(readSurface("panel")).toBe("panel");
    for (const x of ["full", "", null, undefined, 1, "PANEL", { surface: "panel" }]) expect(readSurface(x)).toBe("full");
  });

  it("panel: about 80 words, one card, buttons; full: the analysis shape and up to 2 proactive cards", () => {
    expect(surfaceInstruction("panel")).toMatch(/about 80 words at most/);
    expect(surfaceInstruction("panel")).toMatch(/one card/);
    expect(surfaceInstruction("panel")).toMatch(/\/chat/);
    expect(surfaceInstruction("full")).toMatch(/120 to 250 words/);
    expect(surfaceInstruction("full")).toMatch(/up to 2 strategy cards/);
  });

  it("the engine sends the surface line after the conversation, every step", async () => {
    const seen: ChatMessage[][] = [];
    const client = { chat: async (m: ChatMessage[]) => (seen.push(m), { content: "ok", toolCalls: [] }) };
    const plane = { sample: true, markets: async () => fixtureGet("/v1/markets"), strategies: async () => fixtureGet("/v1/strategies"), funding: async () => null };
    const s = getSession(undefined);
    s.surface = "panel";
    await userTurn(s, "How is SOL doing?", client as never, plane as never, () => {});
    const tail = seen.at(-1)!.filter((m) => m.role === "system").slice(1).map((m) => String(m.content));
    expect(tail.some((t) => t === surfaceInstruction("panel"))).toBe(true);
    const full = getSession(undefined);
    await userTurn(full, "How is SOL doing?", client as never, plane as never, () => {});
    expect(seen.at(-1)!.some((m) => m.role === "system" && m.content === surfaceInstruction("full"))).toBe(true);
  });

  it("the eval has a surface group of three panel scenarios", () => {
    const group = (spec.scenarios as Array<{ group: string; surface?: string }>).filter((x) => x.group === "surface");
    expect(group).toHaveLength(3);
    expect(group.every((x) => x.surface === "panel")).toBe(true);
  });
});
