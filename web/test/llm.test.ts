import { afterEach, describe, expect, it, vi } from "vitest";
import { modelOrder, openAiCompatibleClient, shouldFallback } from "@/lib/llm";

describe("modelOrder", () => {
  it("defaults to haiku, then qwen", () => expect(modelOrder(undefined)).toEqual(["claude-haiku-5.5", "qwen3.8-flash"]));
  it("lets LLM_MODEL put qwen first", () => expect(modelOrder("qwen3.8-flash")).toEqual(["qwen3.8-flash", "claude-haiku-5.5"]));
  it.each(["claude-opus-4.8", "gpt-5", "glm-5.3-flash", "qwen 3.8 flash", ""])("ignores %j", (m) => expect(modelOrder(m)).toEqual(["claude-haiku-5.5", "qwen3.8-flash"]));
});

describe("shouldFallback", () => {
  it.each([[500, true], [503, true], [404, true], [408, true], [401, false], [402, false], [429, false], [400, false]])("%i -> %s", (s, v) =>
    expect(shouldFallback(s)).toBe(v),
  );
});

describe("openAiCompatibleClient", () => {
  const ok = (content: string) => new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }), { status: 200 });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  function setup(responses: Array<Response | Error>) {
    vi.stubEnv("LLM_API_KEY", "test-key-not-real");
    vi.stubEnv("LLM_MODEL", "");
    vi.stubEnv("NODE_ENV", "test");
    const models: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        models.push((JSON.parse(String(init.body)) as { model: string }).model);
        const r = responses.shift();
        if (r instanceof Error) throw r;
        return r;
      }),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    return models;
  }

  it("uses haiku when it answers", async () => {
    const models = setup([ok("hi")]);
    expect((await openAiCompatibleClient().chat([{ role: "user", content: "x" }], [])).content).toBe("hi");
    expect(models).toEqual(["claude-haiku-5.5"]);
  });

  it("falls back to qwen when haiku is down", async () => {
    const models = setup([new Response("", { status: 503 }), ok("from qwen")]);
    expect((await openAiCompatibleClient().chat([{ role: "user", content: "x" }], [])).content).toBe("from qwen");
    expect(models).toEqual(["claude-haiku-5.5", "qwen3.8-flash"]);
  });

  it("falls back on a network error or timeout", async () => {
    const models = setup([new Error("timeout"), ok("from qwen")]);
    expect((await openAiCompatibleClient().chat([{ role: "user", content: "x" }], [])).content).toBe("from qwen");
    expect(models).toEqual(["claude-haiku-5.5", "qwen3.8-flash"]);
  });

  it("does not spend a second call on key, credit or rate errors", async () => {
    for (const status of [401, 402, 429]) {
      const models = setup([new Response("", { status })]);
      await expect(openAiCompatibleClient().chat([{ role: "user", content: "x" }], [])).rejects.toThrow();
      expect(models).toEqual(["claude-haiku-5.5"]);
    }
  });

  it("stops after both models fail, never a third call", async () => {
    const models = setup([new Response("", { status: 500 }), new Response("", { status: 500 })]);
    await expect(openAiCompatibleClient().chat([{ role: "user", content: "x" }], [])).rejects.toThrow("not available");
    expect(models).toHaveLength(2);
  });
});
