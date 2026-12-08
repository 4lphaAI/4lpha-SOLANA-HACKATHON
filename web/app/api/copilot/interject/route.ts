import { interjectSession, loadSession } from "@/lib/copilot/engine";
import { jsonError } from "@/lib/copilot/http";
import { guardLlmRun } from "@/lib/copilot/llm-guard";
import { scrub } from "@/lib/scrub";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  let body: { sessionId?: unknown; text?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return jsonError(400, "Send JSON with sessionId and text.");
  }
  if (typeof body.sessionId !== "string" || typeof body.text !== "string") return jsonError(400, "Missing sessionId or text.");
  const text = scrub(body.text.trim()).text;
  if (!text || text.length > 2000) return jsonError(400, "Keep interjections between 1 and 2000 characters.");
  const session = await loadSession(body.sessionId);
  // During a running turn an interjection makes the model run again, so it counts against the
  // quota; a queued one joins the next message, which is counted then.
  const blocked = await guardLlmRun(req, session, { text, startsRun: Boolean(session.activeTurn) });
  if (blocked) return blocked;
  try {
    const status = await interjectSession(session, text);
    return Response.json({ status });
  } catch {
    return jsonError(400, "Keep interjections between 1 and 2000 characters.");
  }
}
