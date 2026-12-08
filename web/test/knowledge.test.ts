import { describe, expect, it } from "vitest";
import { findKnowledge, KNOWLEDGE } from "@/lib/copilot/knowledge";
import { resolvePlaybook, PLAYBOOKS } from "@/lib/copilot/playbooks/index";
import { sharedEightWords } from "@/lib/copilot/security";
import { SYSTEM_PROMPT } from "@/lib/copilot/prompt";
import { getSession, runLoop } from "@/lib/copilot/engine";
import { fixtureGet } from "@/lib/fixturePlane";
import spec from "./eval/scenarios.json";

const FORBIDDEN = /BNB|Binance|Altana|Venus|stock|lending|PancakeSwap|Four\.meme|passkey|0G|ERC-|MCP|Ethereum mainnet|Arbitrum|Polygon|Avalanche|\bBSC\b/i;
const words = (t: string) => t.split(/\s+/).filter(Boolean).length;

describe("4lpha knowledge library (Solana edition)", () => {
  it("every entry is 60 to 150 words, unique, Solana-only, with 4lpha or Phoenix links only", () => {
    expect(new Set(KNOWLEDGE.map((e) => e.id)).size).toBe(KNOWLEDGE.length);
    for (const e of KNOWLEDGE) {
      expect(words(e.answer), e.id).toBeGreaterThanOrEqual(60);
      expect(words(e.answer), e.id).toBeLessThanOrEqual(150);
      expect(`${e.title} ${e.answer}`, e.id).not.toMatch(FORBIDDEN);
      expect(e.answer, e.id).not.toContain("\u2014");
      for (const l of e.links ?? []) expect(l.url, e.id).toMatch(/^https:\/\/(sol\.4lpha\.tech|docs\.4lpha\.tech|phoenix\.trade)(\/|$)/);
      // Quoting an entry never trips the prompt-echo filter.
      expect(sharedEightWords(e.answer, SYSTEM_PROMPT), e.id).toBeNull();
    }
  });

  it.each([
    ["What is 4lpha?", "what_is_4lpha"],
    ["Can you withdraw my funds?", "withdraw"],
    ["What are the fees?", "fees"],
    ["How do I start with Solflare?", "how_to_start"],
    ["What chains do you support?", "chains"],
    ["Is my money safe?", "custody"],
    ["What can the agent do with my funds?", "agent_permissions"],
    ["How do I revoke the agent?", "controls"],
  ])("%s finds %s first", (q, id) => {
    expect(findKnowledge(q)[0]?.id).toBe(id);
  });

  it("the chains answer names Solana and no other edition", () => {
    const chains = KNOWLEDGE.find((e) => e.id === "chains")!;
    expect(chains.answer).toMatch(/runs on Solana/);
    expect(chains.answer).not.toMatch(/edition[s]? (on|for) |other chains?/i);
  });

  it("routes product questions to the about playbook, keeps carry economics and set-up where they were", () => {
    for (const q of ["What is 4lpha?", "Can you withdraw my funds?", "What are the fees?", "How do I start with Solflare?", "What chains do you support?", "4lpha là gì?", "Phí bao nhiêu?"]) expect(resolvePlaybook(q), q).toEqual(PLAYBOOKS.about);
    expect(resolvePlaybook("Is a 500 USDC Neutral Carry on SOL worth it after fees?")).toEqual(PLAYBOOKS.carry_worth_it);
    expect(resolvePlaybook("Get started with Neutral Carry")).toEqual(PLAYBOOKS.deploy_setup);
    expect(resolvePlaybook("Analyze SOL now")).toEqual(PLAYBOOKS.market_view);
  });

  it("the about_4lpha tool returns the entries and today's fees from the strategy list", async () => {
    let n = 0;
    const client = { chat: async () => (n++ === 0 ? { content: "", toolCalls: [{ id: "k1", name: "about_4lpha", arguments: '{"question":"What are the fees?"}' }] } : { content: "ok", toolCalls: [] }) };
    const plane = { sample: true, markets: async () => fixtureGet("/v1/markets"), strategies: async () => fixtureGet("/v1/strategies"), funding: async () => null };
    const s = getSession(undefined);
    s.messages.push({ role: "user", content: "What are the fees?" });
    await runLoop(s, client as never, plane as never, () => {});
    const tool = String(s.messages.find((m) => m.role === "tool")?.content);
    expect(tool).toContain('"id":"fees"');
    expect(tool).toContain('"phoenixTakerBps":3.5');
    expect(tool).not.toMatch(FORBIDDEN);
  });

  it("the eval has a knowledge group of at least five scenarios that forbid other chains and products", () => {
    const group = (spec.scenarios as Array<{ group: string; turns: Array<{ checks: { mustNotMatch?: string[] } }> }>).filter((x) => x.group === "knowledge");
    expect(group.length).toBeGreaterThanOrEqual(5);
    for (const g of group) expect(g.turns[0]!.checks.mustNotMatch?.[0]).toBe("BNB|Binance|Altana|Venus|stock|lending");
  });
});
