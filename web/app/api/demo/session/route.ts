// Demo Mode session: start (POST action=start), reset (POST action=reset), read (GET), leave (DELETE).
// The session id lives in the HttpOnly cookie __Host-4lpha-demo; the readable 4lpha-demo=1 flag only tells the page to
// start the demo wallet. Same-origin JSON writes only, like every other write route (lib/origin.ts).
import { appOrigin } from "../../../../lib/origin";
import { clientIp } from "../../../../lib/copilot/http";
import { clearCookieHeaders, cookieHeaders, createSession, demoFrom, DemoLimit, endSession, resetSession } from "../../../../lib/demo/store";
import { ensureLoop } from "../../../../lib/demo/loop";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "cache-control": "private, no-store" };

function json(data: unknown, status = 200, cookies: string[] = []) {
  const headers = new Headers({ ...NO_STORE, "content-type": "application/json" });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(JSON.stringify(status < 400 ? { data } : { error: data }), { status, headers });
}

function sameOrigin(req: Request) {
  return (
    req.headers.get("origin") === appOrigin(req) &&
    req.headers.get("sec-fetch-site") !== "cross-site" &&
    req.headers.get("content-type")?.split(";")[0] === "application/json"
  );
}

export function GET(req: Request) {
  const s = demoFrom(req);
  if (!s) return json({ code: "demo_ended", message: "This demo session has ended." }, 404);
  ensureLoop();
  // Each visit renews the 14-day cookies, so an active demo never expires under an open tab.
  return json({ owner: s.owner, createdAt: new Date(s.createdAt).toISOString() }, 200, cookieHeaders(s.sid));
}

export async function POST(req: Request) {
  if (!sameOrigin(req)) return json({ code: "forbidden", message: "Open the demo from the 4lpha app." }, 403);
  let body: { action?: unknown } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return json({ code: "bad_request", message: "Send JSON." }, 400);
  }
  if (body.action === "reset") {
    const s = demoFrom(req);
    if (!s) return json({ code: "demo_ended", message: "This demo session has ended." }, 404);
    resetSession(s);
    return json({ owner: s.owner });
  }
  if (body.action !== "start") return json({ code: "bad_request", message: "Unknown action." }, 400);
  const existing = demoFrom(req);
  if (existing) return json({ owner: existing.owner }, 200, cookieHeaders(existing.sid));
  try {
    const s = createSession(clientIp(req));
    ensureLoop();
    return json({ owner: s.owner }, 200, cookieHeaders(s.sid));
  } catch (e) {
    if (e instanceof DemoLimit) return json({ code: "rate_limited", message: e.message }, 429);
    return json({ code: "internal", message: "The demo is not available right now." }, 500);
  }
}

export function DELETE(req: Request) {
  if (req.headers.get("origin") !== appOrigin(req) || req.headers.get("sec-fetch-site") === "cross-site") {
    return json({ code: "forbidden", message: "Leave the demo from the 4lpha app." }, 403);
  }
  const s = demoFrom(req);
  if (s) endSession(s.sid);
  return json({ ended: true }, 200, clearCookieHeaders());
}
