// Places or closes a chat order: on the session's paper account, or, for a live draft (ruling 12),
// through the plane, which signs with the user's Sigma key. This route never signs anything itself.
// The browser sends only ids; every number is recomputed on the server from the stored draft.
import { appOrigin } from "@/lib/origin";
import { closePosition, executeOrder, loadSession } from "@/lib/copilot/engine";
import { allow, clientIp, jsonError } from "@/lib/copilot/http";
import { plane } from "@/lib/plane";
import { demoFrom, hasDemoCookie } from "@/lib/demo/store";
import { demoChatClose, demoChatExecute } from "@/lib/demo/copilot";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  // Same check as the plane proxy (lib/manual/proxy.ts): only this app's own pages may place or close an order,
  // so another site cannot make a signed-in browser execute a draft (a live draft is signed by the plane).
  if (
    req.headers.get("origin") !== appOrigin(req) ||
    req.headers.get("sec-fetch-site") === "cross-site" ||
    req.headers.get("content-type")?.split(";")[0] !== "application/json"
  ) {
    return Response.json({ error: { code: "forbidden", message: "Open this action from the 4lpha app." } }, { status: 403 });
  }
  let body: { sessionId?: unknown; action?: unknown; orderId?: unknown; positionId?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return jsonError(400, "Send JSON with sessionId, action and orderId or positionId.");
  }
  if (typeof body.sessionId !== "string") return jsonError(400, "Missing sessionId.");
  const session = await loadSession(body.sessionId);
  if (!allow(`ip:${clientIp(req)}`, 30) || !allow(`order:${session.id}`, 15)) return jsonError(429, "Too many orders. Wait a minute.");

  // Demo Mode: chat orders run on the demo session's virtual account (one balance for the ticket and the chat).
  const demo = hasDemoCookie(req) ? demoFrom(req) : null;
  if (hasDemoCookie(req) && !demo) return Response.json({ error: { code: "demo_ended", message: "This demo session has ended. Start a new demo or exit Demo Mode." } }, { status: 410 });
  if (body.action === "execute") {
    if (typeof body.orderId !== "string" || !/^ord_[A-Za-z0-9-]{8,64}$/.test(body.orderId)) return jsonError(400, "Missing orderId.");
    if (demo) {
      const data = await demoChatExecute(demo, session, body.orderId);
      if (!data) return Response.json({ error: { code: "not_found", message: "That order draft has expired. Type the order again." } }, { status: 404 });
      return Response.json({ data });
    }
    // Live drafts go to the plane with the owner's session cookie (the plane identifies the owner from it).
    const data = await executeOrder(session, body.orderId, plane, { cookie: req.headers.get("cookie") });
    if (!data) return Response.json({ error: { code: "not_found", message: "That order draft has expired. Type the order again." } }, { status: 404 });
    return Response.json({ data });
  }
  if (body.action === "close") {
    if (typeof body.positionId !== "string" || !/^pos_[A-Za-z0-9-]{8,64}$/.test(body.positionId)) return jsonError(400, "Missing positionId.");
    if (demo) {
      const res = await demoChatClose(demo, body.positionId);
      if (!res.ok) return Response.json({ error: { code: "not_found", message: res.message } }, { status: 404 });
      return Response.json({ data: res });
    }
    const res = await closePosition(session, body.positionId, plane);
    if (!res.ok) return Response.json({ error: { code: "not_found", message: res.message } }, { status: 404 });
    return Response.json({ data: res });
  }
  return jsonError(400, "Unknown action.");
}
