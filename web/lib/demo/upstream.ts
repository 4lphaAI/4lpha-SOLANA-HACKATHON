// The demo backend's only door to the plane: public, owner-independent reads (strategies, backtests, the Marketplace's
// running list, market estimates and draft validation), sent with no cookie and no owner, so the demo shows the live
// strategies, caps, fees and validation rules. Nothing that names an owner, prepares, signs or sends goes through
// here (docs/specs/demo-mode.md S2). Without PLANE_URL (local work), strategies and backtests fall back as lib/plane.ts does.
// DEMO_PLANE_URL (optional): a read-only plane started without the live agent ceiling (AGENT_MAX_USDC), with no database,
// no keys and owner actions off. The strategy catalog, its backtests and draft validation come from it, so a demo agent
// takes any amount the strategy allows; the live plane and its ceiling are untouched. Unset or unreachable: the live plane.
import { webEnv } from "../serverEnv";
import { plane } from "../plane";
import { deps } from "./deps";

const GET_PATHS = [
  /^strategies$/,
  /^strategies\/(grid|neutral-carry|futures-dca|regime|arbitrage)\/backtest$/,
  /^marketplace\/running$/,
  /^markets$/,
  /^markets\/[A-Za-z0-9]{1,16}\/(funding|candles)$/,
];
const POST_PATHS = [/^markets\/order-estimate$/, /^markets\/order-preview$/, /^drafts\/validate$/];
/** What the demo plane answers when DEMO_PLANE_URL is set. */
const DEMO_PLANE_PATHS = [/^strategies$/, /^strategies\/[a-z-]+\/backtest$/, /^drafts\/validate$/];

function demoPlaneRoot(path: string): string | null {
  const root = process.env.DEMO_PLANE_URL?.trim();
  if (!root || !/^https?:\/\/\S+$/.test(root)) return null;
  return DEMO_PLANE_PATHS.some((re) => re.test(path)) ? root : null;
}

export function upstreamAllowed(method: string, path: string): boolean {
  return (method === "GET" ? GET_PATHS : method === "POST" ? POST_PATHS : []).some((re) => re.test(path));
}

export interface UpstreamAnswer {
  status: number;
  body: string;
}

/** Forwards one allowed public read to the plane, without cookies. */
export async function upstream(method: "GET" | "POST", path: string, body?: string, search?: URLSearchParams): Promise<UpstreamAnswer> {
  if (!upstreamAllowed(method, path)) return { status: 404, body: JSON.stringify({ error: { code: "not_found", message: "Unknown route." } }) };
  const stub = deps().upstream;
  if (stub) return stub(method, path, body);
  const demoRoot = demoPlaneRoot(path);
  if (demoRoot) {
    const answer = await send(demoRoot, method, path, body, search);
    if (answer) return answer;
  }
  const root = webEnv("PLANE_URL");
  if (!root) return fallback(method, path, body);
  return (await send(root, method, path, body, search)) ?? { status: 503, body: JSON.stringify({ error: { code: "unavailable", message: "The 4lpha service is not reachable right now." } }) };
}

/** One request to a plane, or null when it cannot be reached. */
async function send(root: string, method: "GET" | "POST", path: string, body?: string, search?: URLSearchParams): Promise<UpstreamAnswer | null> {
  const url = new URL("/v1/" + path, root);
  for (const k of ["interval", "limit", "source", "cursor"]) {
    const v = search?.get(k);
    if (v && v.length <= 64) url.searchParams.set(k, v);
  }
  try {
    const res = await fetch(url, {
      method,
      headers: method === "POST" ? { accept: "application/json", "content-type": "application/json" } : { accept: "application/json" },
      body: method === "POST" ? body : undefined,
      cache: "no-store",
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(15_000),
    });
    return { status: res.status, body: await res.text() };
  } catch {
    return null;
  }
}

async function fallback(method: string, path: string, body?: string): Promise<UpstreamAnswer> {
  try {
    if (method === "GET" && path === "strategies") return ok(await plane.strategies());
    const bt = /^strategies\/([a-z-]+)\/backtest$/.exec(path);
    if (method === "GET" && bt) return ok(await plane.backtest(bt[1]!));
    if (method === "GET" && path === "markets") return ok(await plane.markets());
    if (method === "GET" && path === "marketplace/running") return ok([]);
    if (method === "POST" && path === "drafts/validate" && body) return ok(await plane.validate(JSON.parse(body)));
  } catch {
    // fall through
  }
  return { status: 503, body: JSON.stringify({ error: { code: "unavailable", message: "The trading server is not configured." } }) };
}

const ok = (data: unknown): UpstreamAnswer => ({ status: 200, body: JSON.stringify({ data }) });
