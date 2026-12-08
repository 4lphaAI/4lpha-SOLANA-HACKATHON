// The demo plane: answers the same-origin proxy paths (/api/plane/..., /api/agent/plane/...) for a demo session, with
// the same allowlists and write checks as lib/manual/proxy.ts. Owner-independent public reads go to the live plane
// through lib/demo/upstream.ts; everything that names the owner is answered from the demo session's own state.
import { appOrigin } from "../origin";
import { MARKETS, type Quotes, type Symbol } from "./exchange";
import { deps } from "./deps";
import { demoFrom, hasDemoCookie, sessionByOwner, type DemoState } from "./store";
import { ensureLoop } from "./loop";
import { upstream, upstreamAllowed } from "./upstream";
import * as M from "./manual";
import * as A from "./agents/routes";
import { agentById } from "./agents/run";

const NO_STORE = { "content-type": "application/json", "cache-control": "private, no-store" };
const OWNER = "[1-9A-HJ-NP-Za-km-z]{32,44}";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

export function envelope(r: M.Reply): Response {
  const body = r.error ? { data: null, error: r.error, ...(r.meta ? { meta: r.meta } : {}) } : { data: r.data, ...(r.meta ? { meta: r.meta } : {}) };
  return new Response(JSON.stringify(body), { status: r.status, headers: NO_STORE });
}

export const DEMO_ENDED: M.Reply = M.err(410, "demo_ended", "This demo session has ended. Start a new demo or exit Demo Mode.");

export function demoContext(req: Request, s: DemoState, now = Date.now()): M.Ctx {
  let host = "localhost";
  try {
    host = new URL(appOrigin(req)).host;
  } catch {
    // keep the default; sign-in then fails closed on the browser's host check
  }
  return { s, host, now, quotes: (symbols: readonly Symbol[], books: readonly Symbol[] = []) => readQuotes(symbols, books) };
}

export async function readQuotes(symbols: readonly Symbol[], books: readonly Symbol[] = []): Promise<Quotes> {
  const set = [...new Set(symbols.length ? symbols : MARKETS)];
  return deps().reader.quotes(set, [...new Set(books)]);
}

function writeAllowed(req: Request): boolean {
  return (
    req.headers.get("origin") === appOrigin(req) &&
    req.headers.get("sec-fetch-site") !== "cross-site" &&
    req.headers.get("content-type")?.split(";")[0] === "application/json"
  );
}

/**
 * Serves a proxy request in Demo Mode. Returns null when the request is not a demo request (no demo cookie and not a
 * public read about a demo address or agent), so the caller continues on the live path.
 */
export async function demoProxy(req: Request, segments: string[], allow: (path: string, method: string) => boolean): Promise<Response | null> {
  const path = segments.join("/");
  const method = req.method;
  const cookie = hasDemoCookie(req);
  const s = demoFrom(req);
  if (!cookie) {
    // Public reads (no session in live either) about a demo address or a demo agent are answered from demo state,
    // only on paths this proxy entry allows.
    if (method !== "GET" || !allow(path, method)) return null;
    ensureLoop();
    const ownerAgents = new RegExp("^owners/(" + OWNER + ")/agents$").exec(path);
    if (ownerAgents) {
      const owner = sessionByOwner(ownerAgents[1]!);
      return owner ? envelope(await A.ownerAgents(owner, ownerAgents[1]!)) : null;
    }
    const agentRead = new RegExp("^agents/(ag_" + UUID + ")(/activity)?$").exec(path);
    if (agentRead) {
      const found = agentById(agentRead[1]!);
      if (!found) return null;
      return envelope(agentRead[2] ? A.activity(found.agent, new URL(req.url).searchParams.get("cursor")) : await A.agentView(found.session, found.agent));
    }
    return null;
  }
  if (!allow(path, method)) return Response.json({ error: { message: "Unknown route." } }, { status: 404, headers: NO_STORE });
  if (!s) return envelope(DEMO_ENDED);
  ensureLoop();
  let body: Record<string, unknown> = {};
  let raw: string | undefined;
  if (method === "POST") {
    if (!writeAllowed(req)) return Response.json({ error: { message: "Open this action from the trading page." } }, { status: 403, headers: NO_STORE });
    raw = await req.text();
    if (raw.length > 8192) return Response.json({ error: { message: "Request is too large." } }, { status: 413, headers: NO_STORE });
    try {
      const parsed = raw ? JSON.parse(raw) : {};
      body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return envelope(M.err(400, "validation_failed", "Send JSON."));
    }
  }
  const search = new URL(req.url).searchParams;
  try {
    return envelope(await route(demoContext(req, s), method, path, body, raw, search));
  } catch {
    return envelope(M.err(500, "internal", "The demo server could not answer. Try again."));
  }
}

async function route(c: M.Ctx, method: string, path: string, body: Record<string, unknown>, raw: string | undefined, search: URLSearchParams): Promise<M.Reply> {
  A.settleExpiredDeploys(c.s, c.now);
  let m: RegExpExecArray | null;
  if (method === "GET") {
    if ((m = new RegExp("^owners/(" + OWNER + ")/account$").exec(path))) return M.ownerAccount(c, m[1]!);
    if ((m = new RegExp("^owners/(" + OWNER + ")/agents$").exec(path))) return m[1] === c.s.owner ? A.ownerAgents(c.s, m[1]!) : M.demoActive();
    if ((m = new RegExp("^owners/(" + OWNER + ")/(fills|funding|orders/history)$").exec(path))) {
      return M.historyPage(c, m[1]!, m[2] === "orders/history" ? "orders" : (m[2] as "fills" | "funding"), search.get("cursor"));
    }
    if ((m = /^operations\/((?:manual_|op_)[a-f0-9-]{36})$/.exec(path))) return m[1]!.startsWith("op_") ? A.operation(c, m[1]!) : M.getOperation(c, m[1]!);
    if (path === "manual/pending") return M.pending(c);
    if (path === "manual/conditionals") return M.conditionals(c);
    if (path === "manual/funding/status") return M.fundingStatus(c, search.get("solCost") === "1");
    if (path === "manual/funding/withdraw/status") return M.withdrawStatus(c);
    if ((m = new RegExp("^wallets/(" + OWNER + ")/balances$").exec(path))) return A.balances(c, m[1]!);
    if ((m = new RegExp("^agents/(ag_" + UUID + ")$").exec(path))) return A.agentRead(c, m[1]!);
    if ((m = new RegExp("^agents/(ag_" + UUID + ")/activity$").exec(path))) return A.activityRead(c, m[1]!, search.get("cursor"));
    if (path === "phoenix-session") return A.phoenixSession(c);
    if (upstreamAllowed("GET", path)) return passThrough(await upstream("GET", path, undefined, search));
    return M.err(404, "not_found", "Unknown route.");
  }
  if (path === "auth/nonce") return M.authNonce(c, body);
  if (path === "auth/verify") return M.authVerify(c, body);
  if (path === "markets/order-preview") return M.orderPreview(c, body, null);
  if ((m = new RegExp("^owners/(" + OWNER + ")/order-preview$").exec(path))) return M.orderPreview(c, body, m[1]!);
  if (path === "manual/funding/challenge") return M.fundingChallenge(c);
  if (path === "manual/funding/open") return M.fundingOpen(c, body);
  if (path === "manual/funding/prepare") return M.fundingPrepare(c, body);
  if (path === "manual/funding/withdraw/prepare") return M.withdrawPrepare(c, body);
  if (path === "manual/orders/validate") return M.validateOrder(c, body);
  if (/^manual\/(orders\/prepare|positions\/(SOL|BTC|ETH|HYPE)\/close\/prepare|(orders|triggers)\/\d{1,20}\/cancel\/prepare)$/.test(path)) return M.prepareOrder(c, path, body);
  if (path === "manual/submit") return M.submit(c, body);
  if (path === "manual/confirm") return M.err(501, "not_implemented", "Use submit.");
  if (path === "drafts/validate") return A.validate(c, raw ?? "{}");
  if (path === "deploy/prepare") return A.prepareDeploy(c, body);
  if (path === "deploy/confirm") return A.confirm(c, "deploy", null, body);
  if (path === "phoenix-session/nonce") return A.phoenixNonce(c);
  if (path === "phoenix-session/verify") return A.phoenixVerify(c, body);
  if ((m = new RegExp("^agents/(ag_" + UUID + ")/(pause|resume|stop)$").exec(path))) return A.control(c, m[1]!, m[2] as "pause" | "resume" | "stop");
  if ((m = new RegExp("^agents/(ag_" + UUID + ")/(withdraw|revoke|swap)/prepare$").exec(path))) return A.prepareOwnerOp(c, m[1]!, m[2] as "withdraw" | "revoke" | "swap");
  if ((m = new RegExp("^agents/(ag_" + UUID + ")/(withdraw|revoke|swap)/confirm$").exec(path))) return A.confirm(c, m[2] as "withdraw" | "revoke" | "swap", m[1]!, body);
  if (upstreamAllowed("POST", path)) return passThrough(await upstream("POST", path, raw));
  return M.err(404, "not_found", "Unknown route.");
}

function passThrough(u: { status: number; body: string }): M.Reply {
  try {
    const j = JSON.parse(u.body) as { data?: unknown; error?: { code: string; message: string }; meta?: Record<string, unknown> };
    return { status: u.status, ...(j.error ? { error: j.error } : { data: j.data }), ...(j.meta ? { meta: j.meta } : {}) };
  } catch {
    return M.err(502, "unavailable", "The 4lpha service returned an unreadable answer.");
  }
}
