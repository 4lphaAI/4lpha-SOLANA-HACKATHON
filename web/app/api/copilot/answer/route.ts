import { readPageContext, readSurface } from "@/lib/copilot/page";
import { answerTurn, loadSession } from "@/lib/copilot/engine";
import { jsonError, sseResponse } from "@/lib/copilot/http";
import { guardLlmRun, quotaEvent } from "@/lib/copilot/llm-guard";
import { llmClient } from "@/lib/llm";
import { plane } from "@/lib/plane";
import { demoCopilotRun } from "@/lib/demo/copilot";
import { scrub } from "@/lib/scrub";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  let body: { page?: unknown; surface?: unknown; sessionId?: unknown; questionId?: unknown; optionIds?: unknown; otherText?: unknown; skip?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return jsonError(400, "Send JSON with sessionId, questionId and optionIds.");
  }
  if (typeof body.sessionId !== "string" || typeof body.questionId !== "string") return jsonError(400, "Missing sessionId or questionId.");
  const session = await loadSession(body.sessionId);
  // The screen the user asked from (checked by code); used for this run only.
  session.page = readPageContext(body.page);
  session.surface = readSurface(body.surface);
  // Demo Mode: never a live chat order; drafts check the demo account.
  await demoCopilotRun(req, session);
  // The last open answer restarts the model, so it counts against the quota like a new message.
  const startsRun = session.pending.has(body.questionId) && session.pending.size === 1 && !session.activeTurn;
  const blocked = await guardLlmRun(req, session, { startsRun });
  if (blocked) return blocked;

  const optionIds = Array.isArray(body.optionIds) ? body.optionIds.filter((x): x is string => typeof x === "string").slice(0, 10) : [];
  const otherText = typeof body.otherText === "string" ? scrub(body.otherText.slice(0, 100)).text : undefined;
  return sseResponse(session.id, async (emit) => {
    if (startsRun) emit(quotaEvent(session));
    await answerTurn(session, { questionId: body.questionId as string, optionIds, otherText, skip: body.skip === true }, llmClient(), plane, emit, req.signal);
  });
}
