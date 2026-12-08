// Live full access status (ruling 12): whether the server allows live chat orders and whether the
// owner's Phoenix account is delegated to their Sigma key. Read only; the plane identifies the owner
// from the session cookie, never from a parameter.
import { liveStatus } from "@/lib/copilot/order/live";
import { hasDemoCookie } from "@/lib/demo/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  // Demo Mode: live full access is off (no live order is ever placed from a demo session).
  const status = hasDemoCookie(req) ? { enabled: false, delegated: false } : await liveStatus(req.headers.get("cookie"));
  return Response.json({ data: status }, { headers: { "cache-control": "no-store" } });
}
