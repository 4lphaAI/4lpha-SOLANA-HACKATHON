// Browser side of the copilot transport: POST, then read server-sent events from the response body.
import type { AgentCardEvent, HistoryCardEvent, NextStepsEvent, QuestionEvent, SignalCardEvent, SourceRef, StrategyCardEvent, ToolActivity } from "../types";

const pendingToolLabels = new WeakMap<Handlers, Map<string, string>>();

export type Handlers = {
  text: (t: string) => void;
  toolStart: (label: string) => void;
  toolResult: (label: string) => void;
  toolStartEvent?: (event: { toolId: string; tool: string; activity: ToolActivity; startedAt: string }) => void;
  toolResultEvent?: (event: { toolId: string; tool: string; ok: boolean; durationMs: number; sources: SourceRef[] }) => void;
  block?: (event: { namespace: "sigma"; blockType: string; version: number; data: unknown }) => void;
  question: (q: QuestionEvent) => void;
  card: (c: StrategyCardEvent) => void;
  history: (c: HistoryCardEvent) => void;
  agent: (c: AgentCardEvent) => void;
  nextSteps: (c: NextStepsEvent) => void;
  signal: (c: SignalCardEvent) => void;
  disclaimer: (text: string) => void;
  error: (message: string) => void;
  /** Free messages left in this guest session. */
  quota?: (q: QuotaInfo) => void;
};

export type QuotaInfo = { limit: number; remaining: number; enforced: boolean; signedIn: boolean };

export async function streamCopilot(path: string, body: unknown, h: Handlers, signal?: AbortSignal): Promise<void> {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
  if (!res.ok || !res.body) {
    let message = "The copilot is not available right now.";
    try {
      const j = (await res.json()) as { error?: { message?: string } | string; limit?: unknown };
      if (typeof j.error === "object" && j.error?.message) message = j.error.message;
      if (j.error === "rate_limit_exceeded") {
        const limit = typeof j.limit === "number" ? j.limit : 0;
        h.quota?.({ limit, remaining: 0, enforced: true, signedIn: false });
        message = "Message limit reached for this chat. Start a new chat or try again later.";
      }
    } catch {
      // keep the default sentence
    }
    h.error(message);
    return;
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      dispatch(chunk, h);
    }
  }
}

export async function sendInterjection(sessionId: string, text: string, signal?: AbortSignal): Promise<"injected" | "queued"> {
  const response = await fetch("/api/copilot/interject", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId, text }),
    signal,
  });
  const payload = (await response.json()) as { status?: unknown; error?: { message?: string } };
  if (!response.ok || (payload.status !== "injected" && payload.status !== "queued")) throw new Error(payload.error?.message ?? "Could not send the interjection.");
  return payload.status;
}

export function dispatch(chunk: string, h: Handlers) {
  let event = "message";
  let data = "";
  for (const line of chunk.split("\n")) {
    if (line.startsWith("event: ")) event = line.slice(7).trim();
    else if (line.startsWith("data: ")) data += line.slice(6);
  }
  let payload: Record<string, unknown> = {};
  try {
    payload = data ? (JSON.parse(data) as Record<string, unknown>) : {};
  } catch {
    return;
  }
  switch (event) {
    case "text_delta":
      h.text(String(payload.text ?? ""));
      break;
    case "tool_start":
      if (typeof payload.toolId === "string" && typeof payload.activity === "object" && payload.activity !== null) {
        const activity = payload.activity as ToolActivity;
        if (h.toolStartEvent) h.toolStartEvent({ toolId: payload.toolId, tool: String(payload.tool ?? ""), activity, startedAt: String(payload.startedAt ?? "") });
        else {
          const label = activity.label?.running ?? "";
          const labels = pendingToolLabels.get(h) ?? new Map<string, string>();
          labels.set(payload.toolId, label);
          pendingToolLabels.set(h, labels);
          h.toolStart(label);
        }
      }
      if (typeof payload.toolId !== "string") h.toolStart(String(payload.label ?? ""));
      break;
    case "tool_result":
      if (typeof payload.toolId === "string") {
        if (h.toolResultEvent) h.toolResultEvent({ toolId: payload.toolId, tool: String(payload.tool ?? ""), ok: payload.ok === true, durationMs: Number(payload.durationMs ?? 0), sources: Array.isArray(payload.sources) ? payload.sources as SourceRef[] : [] });
        else {
          const labels = pendingToolLabels.get(h);
          const label = labels?.get(payload.toolId);
          if (label !== undefined) {
            h.toolResult(label);
            labels?.delete(payload.toolId);
          }
        }
      }
      if (typeof payload.toolId !== "string") h.toolResult(String(payload.label ?? ""));
      break;
    case "block":
      if (payload.namespace === "sigma" && typeof payload.blockType === "string" && typeof payload.version === "number") {
        h.block?.({ namespace: "sigma", blockType: payload.blockType, version: payload.version, data: payload.data });
      }
      break;
    case "question":
      h.question(payload as unknown as QuestionEvent);
      break;
    case "strategy_card":
      h.card(payload as unknown as StrategyCardEvent);
      break;
    case "history_card":
      h.history(payload as unknown as HistoryCardEvent);
      break;
    case "agent_card":
      h.agent(payload as unknown as AgentCardEvent);
      break;
    case "next_steps":
      h.nextSteps(payload as unknown as NextStepsEvent);
      break;
    case "signal_card":
      h.signal(payload as unknown as SignalCardEvent);
      break;
    case "disclaimer":
      h.disclaimer(String(payload.text ?? ""));
      break;
    case "error":
      h.error(String(payload.message ?? "Something went wrong."));
      break;
    case "quota":
      if (typeof payload.limit === "number" && typeof payload.remaining === "number") {
        h.quota?.({ limit: payload.limit, remaining: payload.remaining, enforced: payload.enforced === true, signedIn: payload.signedIn === true });
      }
      break;
  }
}

export const DRAFT_KEY = "4lpha-sol:draft:v1";
