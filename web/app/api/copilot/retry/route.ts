import { readPageContext, readSurface } from "@/lib/copilot/page";
import { loadSession, retryableUserText, retrySession, stripCodeNotes, userTurn } from "@/lib/copilot/engine";
import { jsonError, sseResponse } from "@/lib/copilot/http";
import { guardLlmRun, safeErrorMessage, quotaEvent } from "@/lib/copilot/llm-guard";
import { llmClient } from "@/lib/llm";
import { plane } from "@/lib/plane";
import { demoCopilotRun } from "@/lib/demo/copilot";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  let body: { page?: unknown; surface?: unknown; sessionId?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return jsonError(400, "Send JSON with sessionId.");
  }
  if (typeof body.sessionId !== "string") return jsonError(400, "Missing sessionId.");
  const session = await loadSession(body.sessionId);
  // The screen the user asked from (checked by code); used for this run only.
  session.page = readPageContext(body.page);
  session.surface = readSurface(body.surface);
  // Demo Mode: never a live chat order; drafts check the demo account.
  await demoCopilotRun(req, session);
  if (session.activeTurn) return jsonError(409, "Wait for the current turn to finish before retrying.");
  const pending = retryableUserText(session);
  if (pending === null) return jsonError(409, "There is no assistant turn to retry.");
  // Same checks and quota as a new message, before the session is changed.
  const blocked = await guardLlmRun(req, session, { text: stripCodeNotes(pending) });
  if (blocked) return blocked;
  const result = await retrySession(session);
  if ("error" in result) return jsonError(409, result.error);
  const { text } = result;
  // retrySession keeps the user message; drop it so userTurn adds it once.
  session.messages = session.messages.slice(0, -1);
  return sseResponse(session.id, async (emit) => {
    emit(quotaEvent(session));
    try {
      await userTurn(session, text, llmClient(), plane, emit, undefined, req.signal);
    } catch (error) {
      emit({ type: "error", message: safeErrorMessage(error, "The turn could not be retried.") });
    }
  });
}
