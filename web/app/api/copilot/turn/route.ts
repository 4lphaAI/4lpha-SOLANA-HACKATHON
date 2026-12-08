import { readPageContext, readSurface } from "@/lib/copilot/page";
import { loadSession, userTurn } from "@/lib/copilot/engine";
import { jsonError, sseResponse } from "@/lib/copilot/http";
import { guardLlmRun, safeErrorMessage, quotaEvent } from "@/lib/copilot/llm-guard";
import { llmClient } from "@/lib/llm";
import { plane } from "@/lib/plane";
import { scrub } from "@/lib/scrub";
import { liveOrdersEnabled } from "@/lib/copilot/order/live";
import { demoCopilotRun } from "@/lib/demo/copilot";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_INPUT = 2000;

export async function POST(req: Request) {
  let body: { page?: unknown; surface?: unknown; sessionId?: unknown; text?: unknown; select?: unknown; live?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return jsonError(400, "Send JSON with sessionId and text.");
  }
  const raw = typeof body.text === "string" ? body.text.trim() : "";
  if (!raw) return jsonError(400, "Type a message.");
  if (raw.length > MAX_INPUT) return jsonError(400, `Keep messages under ${MAX_INPUT} characters.`);
  // Scrub before the text reaches the LLM, a log or the session history (the browser scrubs too).
  const { text } = scrub(raw);

  const sessionId = typeof body.sessionId === "string" ? body.sessionId : undefined;
  const session = await loadSession(sessionId);
  // The screen the user asked from (checked by code); used for this run only.
  session.page = readPageContext(body.page);
  session.surface = readSurface(body.surface);
  const blocked = await guardLlmRun(req, session, { text, sessionPerMinute: 100 });
  if (blocked) return blocked;
  // Live full access (ruling 12): only when the server allows it; the plane still checks the delegation.
  session.liveOrders = body.live === true && liveOrdersEnabled();
  // Demo Mode: never a live chat order; drafts check the demo account's free margin.
  await demoCopilotRun(req, session);

  // A choice made on an agent card. Code checks it against the strategy list before keeping it.
  const sel = body.select as { strategyId?: unknown; market?: unknown } | undefined;
  const select = sel && typeof sel.strategyId === "string" && typeof sel.market === "string" ? { strategyId: sel.strategyId, market: sel.market } : undefined;
  return sseResponse(session.id, async (emit) => {
    emit(quotaEvent(session));
    try {
      await userTurn(session, text, llmClient(), plane, emit, select, req.signal);
    } catch (error) {
      // Only code-written messages reach the browser; anything else stays on the server.
      emit({ type: "error", message: safeErrorMessage(error, "The copilot hit an error. Try again.") });
    }
  });
}
