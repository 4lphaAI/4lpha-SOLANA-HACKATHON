import { describe, expect, it } from "vitest";
import { answerLanguageLine, detectLanguage, isButtonPayload, languageInstruction, languageText } from "@/lib/copilot/language";
import { buildAction, NEXT_STEP_IDS } from "@/lib/copilot/cards";
import type { ChatMessage } from "@/lib/llm";

const user = (content: string): ChatMessage => ({ role: "user", content });
const bot = (content: string): ChatMessage => ({ role: "assistant", content });

describe("answer language follows the latest typed message", () => {
  it("Vietnamese chat, then an English question: English", () => {
    const msgs = [user("Funding của SOL hiện tại thế nào?"), bot("..."), user("How does Neutral Carry earn money?")];
    expect(languageText(msgs)).toBe("How does Neutral Carry earn money?");
    expect(detectLanguage(languageText(msgs))).toBe("English");
    expect(answerLanguageLine(msgs)).toContain("English");
  });

  it("English chat, then a Vietnamese question: Vietnamese", () => {
    const msgs = [user("What is funding on Phoenix?"), bot("..."), user("Grid hoạt động thế nào?")];
    expect(detectLanguage(languageText(msgs))).toBe("Vietnamese");
    expect(answerLanguageLine(msgs)).toContain("Vietnamese");
  });

  it("a button click mid-chat does not flip the language", () => {
    const button = buildAction("permissions", "neutral-carry", "SOL").send!.text;
    const msgs = [user("Neutral Carry hoạt động thế nào?"), bot("..."), user(button)];
    expect(languageText(msgs)).toBe("Neutral Carry hoạt động thế nào?");
    expect(detectLanguage(languageText(msgs))).toBe("Vietnamese");
    // A card choice note and survey answers are buttons too.
    const more = [...msgs, user("Set up Grid on SOL\n[Chosen on the agent card: strategy grid, market SOL. Ask only for what is still missing.]"), user("My answers: horizon months.")];
    expect(detectLanguage(languageText(more))).toBe("Vietnamese");
  });

  it("recognizes every follow-up button text and not typed questions", () => {
    for (const id of NEXT_STEP_IDS) expect(isButtonPayload(buildAction(id, "grid", "BTC").send!.text)).toBe(true);
    expect(isButtonPayload("How is SOL doing?")).toBe(false);
    expect(isButtonPayload("Mua SOL bây giờ được không?")).toBe(false);
  });

  it("with only button messages, uses the latest one; unknown scripts get no code line", () => {
    expect(languageText([user("What can the agent do with my funds?")])).toBe("What can the agent do with my funds?");
    expect(detectLanguage("mua sol khong")).toBeNull();
    expect(answerLanguageLine([user("mua sol khong")])).toBe("");
  });
});

describe("LANG-03 through the engine: Vietnamese, then the permissions button", () => {
  it("the last instruction the model reads names Vietnamese and says the button does not count", async () => {
    const { userTurn, getSession } = await import("@/lib/copilot/engine");
    const { answerLanguageLine } = await import("@/lib/copilot/language");
    const { fixtureGet } = await import("@/lib/fixturePlane");
    const seen: ChatMessage[][] = [];
    let n = 0;
    const client = {
      chat: async (messages: ChatMessage[]) => {
        seen.push(messages);
        // Turn 1: one tool call then text; turn 2: text.
        return n++ === 0 ? { content: "", toolCalls: [{ id: "c1", name: "product_facts", arguments: "{}" }] } : { content: "Trả lời.", toolCalls: [] };
      },
    };
    const plane = { sample: true, markets: async () => fixtureGet("/v1/markets"), strategies: async () => fixtureGet("/v1/strategies"), funding: async () => null };
    const s = getSession(undefined);
    await userTurn(s, "Neutral Carry hoạt động thế nào?", client as never, plane as never, () => {});
    const events: Array<{ type: string; text?: string }> = [];
    await userTurn(s, "What can the agent do with my funds?", client as never, plane as never, (e) => events.push(e as never));
    const last = seen.at(-1)!;
    // Root cause: the old line was computed right (Vietnamese) but sat mid-way through the first system message,
    // ahead of an English last message the model could not tell was a button.
    expect(answerLanguageLine(last)).toContain("Vietnamese");
    const final = last.at(-1)!;
    expect(final.role).toBe("system");
    expect(String(final.content)).toContain("write the entire answer in Vietnamese");
    expect(String(final.content)).toContain("fixed English text from a button");
    // No not-advice line under answers (operator, 2026-12-07).
    expect(events.some((e) => e.type === "disclaimer")).toBe(false);
  });

  it("an English question typed after Vietnamese gets English, with no button note", () => {
    const msgs = [user("Funding của SOL hiện tại thế nào?"), bot("..."), user("How does Grid make money?")];
    expect(languageInstruction(msgs)).toBe("Answer language (code-chosen): write the entire answer in English, headings included.");
    expect(languageInstruction([user("mua sol khong")])).toBe("");
  });
});
