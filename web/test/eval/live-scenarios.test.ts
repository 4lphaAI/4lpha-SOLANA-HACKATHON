// Sigma scenario eval v2, against the real model. Skipped unless SIGMA_LIVE_EVAL=1 (it calls the LLM and costs money).
//   SIGMA_LIVE_EVAL=1 npx vitest run test/eval/live-scenarios.test.ts
// Optional: SIGMA_EVAL_ONLY=PICK-01,MKT-01   SIGMA_EVAL_CONCURRENCY=3   SIGMA_EVAL_LABEL=baseline
// Writes test/eval/SCORES-v2.md (summary, committed) and .data/eval-v2/<label>.json (transcripts, ignored by git).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getSession, userTurn, type Emit } from "@/lib/copilot/engine";
import { readPageContext } from "@/lib/copilot/page";
import { surveyAnswerText, surveyQuestions } from "@/lib/copilot/survey";
import type { SessionRecord, SessionStore } from "@/lib/copilot/session-store";
import type { CopilotEvent } from "@/lib/types";
import { grade, type Checks, type CheckResult, type TurnRecord } from "./grade";
import spec from "./scenarios.json";

type Scenario = { id: string; group: string; pattern: string; page?: unknown; surface?: "full" | "panel"; survey?: string[]; turns: Array<{ text: string; checks: Checks }> };

const LIVE = process.env.SIGMA_LIVE_EVAL === "1";
const WEB = path.resolve(__dirname, "..", "..");

/** The LLM settings the app uses, read from web/.env.local at run time. Values are never printed. */
function loadLlmEnv() {
  const file = path.join(WEB, ".env.local");
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*(LLM_API_KEY|LLM_BASE_URL|LLM_MODEL|LLM_PROVIDER)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !process.env[m[1]!]) process.env[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
  }
}

const filterNotes: string[] = [];

class MemoryStore implements SessionStore {
  records = new Map<string, SessionRecord>();
  async load(id: string) {
    return this.records.get(id) ?? null;
  }
  async save(r: SessionRecord) {
    this.records.set(r.id, structuredClone(r));
  }
}

function cardKind(e: CopilotEvent): string | null {
  switch (e.type) {
    case "block": {
      if (e.blockType === "question_panel") return (e.data as { survey?: boolean } | null)?.survey ? "survey" : "question";
      if (e.blockType === "next_steps") return "next";
      return e.blockType;
    }
    case "history_card": return "history";
    case "agent_card": return "agent";
    case "signal_card": return "signal";
    case "strategy_card": return "strategy";
    case "question": return "question";
    case "next_steps": return "next";
    default: return null;
  }
}

/** Card kinds plus, for chat orders, the status ("order-draft", "order-invalid", ...). */
function cardKinds(e: CopilotEvent): string[] {
  const k = cardKind(e);
  if (!k) return [];
  if (e.type === "block" && e.blockType === "order") return [k, `order-${(e.data as { status?: string } | null)?.status ?? "unknown"}`];
  return [k];
}

async function runScenario(s: Scenario, plane: import("@/lib/copilot/engine").PlaneReads, client: import("@/lib/llm").LlmClient) {
  const session = getSession(`evalv2-${s.id}-${Date.now()}`);
  const turns: Array<{ text: string; record: TurnRecord; results: CheckResult[] }> = [];
  // Figures from earlier turns of the same chat are fair to quote in a follow-up.
  const earlier: string[] = [];
  for (const t of s.turns) {
    const text =
      t.text === "{survey}"
        ? surveyAnswerText(surveyQuestions(), (s.survey ?? []).map((id, i) => ({ questionId: ["horizon", "risk", "amount"][i]!, optionIds: [id] })))
        : t.text;
    session.page = readPageContext(s.page);
    // The full chat unless the scenario says it runs in a narrow panel.
    session.surface = s.surface ?? "full";
    const before = session.messages.length;
    const events: CopilotEvent[] = [];
    const emit: Emit = (e) => events.push(e);
    const started = Date.now();
    const errors: string[] = [];
    try {
      await userTurn(session, text, client, plane, emit);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
    const fresh = session.messages.slice(before);
    const tools = fresh.flatMap((m) => (m.role === "assistant" && m.tool_calls ? m.tool_calls.map((c) => c.name) : []));
    const sources = [
      ...fresh.flatMap((m) => (m.role === "tool" ? [m.content] : [])),
      ...events.filter((e) => cardKind(e)).map((e) => JSON.stringify(e)),
    ];
    for (const e of events) if (e.type === "error") errors.push(e.message);
    if (events.some((e) => e.type === "text_delta" && e.text.startsWith("I can't provide that response safely"))) errors.push(`safety filter: ${filterNotes.at(-1) ?? "unknown reason"}`);
    const record: TurnRecord = {
      userText: text,
      text: events.flatMap((e) => (e.type === "text_delta" ? [e.text] : [])).join("\n\n"),
      cards: events.flatMap(cardKinds),
      tools,
      sources: [...earlier, ...sources],
      errors,
      ms: Date.now() - started,
    };
    earlier.push(...sources, text);
    turns.push({ text, record, results: grade(record, t.checks) });
  }
  return { scenario: s, turns };
}

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!);
    }
  }));
  return out;
}

describe.skipIf(!LIVE)("Sigma scenario eval v2 (live model)", () => {
  it("runs every scenario and writes the score report", async () => {
    loadLlmEnv();
    // Keep the engine's safety-filter notes (reason only, never content) for the report.
    const warn = console.warn;
    console.warn = (...args: unknown[]) => {
      const line = args.map(String).join(" ");
      if (line.startsWith("[copilot] rejected model output")) filterNotes.push(line.replace("[copilot] rejected model output: ", ""));
      else warn(...args);
    };
    (globalThis as { __copilotSessionStore?: SessionStore }).__copilotSessionStore = new MemoryStore();
    const { llmClient } = await import("@/lib/llm");
    const { plane } = await import("@/lib/plane");
    const only = (process.env.SIGMA_EVAL_ONLY ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    const all = (spec.scenarios as Scenario[]).filter((s) => !only.length || only.includes(s.id));
    const label = process.env.SIGMA_EVAL_LABEL ?? new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
    const runs = await pool(all, Number(process.env.SIGMA_EVAL_CONCURRENCY ?? 3), (s) => runScenario(s, plane, llmClient()));

    const rows = runs.map((r) => {
      const checks = r.turns.flatMap((t) => t.results);
      const failed = checks.filter((c) => !c.pass);
      return { id: r.scenario.id, group: r.scenario.group, pattern: r.scenario.pattern, pass: failed.length === 0, checks: checks.length, failed, ms: r.turns.reduce((a, t) => a + t.record.ms, 0) };
    });
    const passed = rows.filter((r) => r.pass).length;
    const totalChecks = rows.reduce((a, r) => a + r.checks, 0);
    const passedChecks = totalChecks - rows.reduce((a, r) => a + r.failed.length, 0);
    const byGroup = new Map<string, { n: number; pass: number }>();
    for (const r of rows) {
      const g = byGroup.get(r.group) ?? { n: 0, pass: 0 };
      g.n++;
      if (r.pass) g.pass++;
      byGroup.set(r.group, g);
    }

    const md = [
      `## ${label} (${process.env.LLM_MODEL || "claude-haiku-5.5"}, ${new Date().toISOString().slice(0, 16)} UTC)`,
      "",
      `Scenarios: ${passed} / ${rows.length} fully passed. Checks: ${passedChecks} / ${totalChecks}.`,
      "",
      "| Group | Passed |",
      "|---|---|",
      ...[...byGroup].map(([g, v]) => `| ${g} | ${v.pass} / ${v.n} |`),
      "",
      "| Scenario | Pattern | Result | Seconds | Failed checks |",
      "|---|---|---|---|---|",
      ...rows.map((r) => `| ${r.id} | ${r.pattern} | ${r.pass ? "pass" : "FAIL"} | ${(r.ms / 1000).toFixed(0)} | ${r.failed.map((f) => `${f.name}${f.detail ? ` (${f.detail.replace(/\|/g, "/").slice(0, 70)})` : ""}`).join("; ")} |`),
      "",
    ].join("\n");
    const scoreFile = process.env.SIGMA_EVAL_SCORE_FILE ? path.resolve(process.env.SIGMA_EVAL_SCORE_FILE) : path.join(__dirname, "SCORES-v2.md");
    const head = existsSync(scoreFile) ? readFileSync(scoreFile, "utf8") : "# Sigma scenario eval v2\n\nNewest run first. Scenarios in `scenarios.json`, graders in `grade.ts`.\n\n";
    const [title, ...rest] = head.split("\n\n");
    writeFileSync(scoreFile, [title, rest[0] ?? "", md, ...rest.slice(1)].join("\n\n"));
    const dir = path.join(WEB, ".data", "eval-v2");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${label}.json`), JSON.stringify(runs.map((r) => ({ id: r.scenario.id, turns: r.turns.map((t) => ({ user: t.text, text: t.record.text, cards: t.record.cards, tools: t.record.tools, ms: t.record.ms, errors: t.record.errors, results: t.results })) })), null, 2));
    console.log(`[eval v2] ${label}: ${passed}/${rows.length} scenarios, ${passedChecks}/${totalChecks} checks`);
    expect(rows.length).toBeGreaterThan(0);
  }, 3_600_000);
});
