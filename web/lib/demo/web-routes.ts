// Demo handling for the web's own routes (/api/account, /api/wallet/usdc, /api/manual/check, /api/agent/check,
// /api/agent/send). Each returns null for a live request, so the route continues unchanged. A request that carries the
// demo cookie is never served live (S1): an unknown or expired session gets "demo session ended".
import { appOrigin } from "../origin";
import { isAddress } from "@solana/kit";
import { MARKETS } from "./exchange";
import { demoFrom, hasDemoCookie, sessionByOwner, type DemoState } from "./store";
import { ensureLoop } from "./loop";
import { demoContext, envelope, readQuotes, DEMO_ENDED } from "./plane";
import { flowsPart, historyPart, publicPage, snapshotPart } from "./account";
import { demoCheck, DEMO_ACTIVE } from "./manual";
import { agentCheck, agentSend, agentViewData } from "./agents/routes";
import { publicAgents } from "../account/publicAgents";

const NO_STORE = { "cache-control": "private, no-store" };

function ended(): Response {
  return envelope(DEMO_ENDED);
}

/** /api/account for a demo address (public reads, as live), or for any request carrying the demo cookie. */
export async function demoAccount(req: Request): Promise<Response | null> {
  const params = new URL(req.url).searchParams;
  const owner = params.get("owner");
  const part = params.get("part");
  const cookie = hasDemoCookie(req);
  const s: DemoState | null = owner ? sessionByOwner(owner) : null;
  if (!s) {
    if (!cookie) return null;
    // A demo browser never reads a live account through this route.
    return Response.json({ data: null, error: { code: "demo_active", message: DEMO_ACTIVE } }, { status: owner && isAddress(owner) ? 409 : 400, headers: NO_STORE });
  }
  ensureLoop();
  const now = Date.now();
  const q = await readQuotes(MARKETS).catch(() => ({}));
  const cursor = params.get("cursor");
  let data: unknown;
  switch (part) {
    case "snapshot":
      data = snapshotPart(s, q);
      break;
    case "flows":
      data = flowsPart(s);
      break;
    case "history":
    case "all":
      data = historyPart(s, q, now, part === "all");
      break;
    case "trades":
    case "orders":
    case "funding":
      data = publicPage(s, part, cursor && cursor.length <= 512 ? cursor : null);
      break;
    case "agents":
      data = publicAgents(s.owner, s.agents.filter((a) => a.state !== "stopped" || (a.stoppedAt ?? now) > now - 30 * 86_400_000).sort((x, y) => y.createdAt - x.createdAt).map((a) => agentViewData(s, a, now)));
      break;
    default:
      return Response.json({ data: null }, { status: 400, headers: NO_STORE });
  }
  return Response.json({ data }, { headers: NO_STORE });
}

/** /api/wallet/usdc for a demo address: the demo wallet's virtual USDC (public, as live). */
export function demoWalletUsdc(req: Request): Response | null {
  const owner = new URL(req.url).searchParams.get("owner");
  const s = owner ? sessionByOwner(owner) : null;
  if (!s) return hasDemoCookie(req) ? Response.json({ data: null }, { status: 404, headers: NO_STORE }) : null;
  return Response.json({ data: { owner: s.owner, atoms: String(Math.round(Math.max(0, s.walletUsdc) * 1e6)) } }, { headers: NO_STORE });
}

function sameOriginJson(req: Request): boolean {
  return (
    req.headers.get("origin") === appOrigin(req) &&
    req.headers.get("sec-fetch-site") !== "cross-site" &&
    req.headers.get("content-type")?.split(";")[0] === "application/json"
  );
}

async function body(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const raw = await req.text();
    if (raw.length > 16_384) return null;
    const j = JSON.parse(raw);
    return j && typeof j === "object" && !Array.isArray(j) ? j : null;
  } catch {
    return null;
  }
}

/** /api/manual/check: true only for a manual transaction this demo session prepared. */
export async function demoManualCheck(req: Request): Promise<Response | null> {
  if (!hasDemoCookie(req)) return null;
  const s = demoFrom(req);
  if (!s) return ended();
  if (!sameOriginJson(req)) return Response.json({ error: { message: "Invalid request." } }, { status: 403 });
  const b = await body(req);
  if (b && b.owner !== s.owner) return Response.json({ error: { message: DEMO_ACTIVE, code: "demo_active" } }, { status: 409 });
  if (!b || !demoCheck(s, b, Date.now())) {
    return Response.json({ error: { message: "Independent verification failed. Refresh the review before signing." } }, { status: 400 });
  }
  return Response.json({ data: true }, { headers: { "cache-control": "no-store" } });
}

/** /api/agent/check and /api/agent/send for a demo session. */
export async function demoAgentRoute(req: Request, action: "check" | "send"): Promise<Response | null> {
  if (!hasDemoCookie(req)) return null;
  const s = demoFrom(req);
  if (!s) return ended();
  if (!sameOriginJson(req)) return Response.json({ error: { message: "Open this action from the 4lpha app." } }, { status: 403 });
  const b = await body(req);
  if (!b) return Response.json({ error: { message: "Send JSON." } }, { status: 400 });
  const c = demoContext(req, s);
  const r = action === "check" ? agentCheck(s, b, c.now) : await agentSend(c, b);
  if (r.error) return Response.json({ error: { message: r.error.message, code: r.error.code } }, { status: r.status, headers: NO_STORE });
  return Response.json({ data: r.data }, { headers: NO_STORE });
}
