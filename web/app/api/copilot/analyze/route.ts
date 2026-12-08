// Analyze (Trade screen and the strategy pages' Ask AI): one code-built card per request, shared per market for
// 30 minutes (lib/copilot/analyze.ts). Nothing here signs or sends; the card only pre-fills a form.
import { AnalyzeError, strategyPick, tradeIdea, type PickStrategy } from "@/lib/copilot/analyze";
import { allow, clientIp, dailyRemaining, jsonError, spendDaily } from "@/lib/copilot/http";
import { quotaEnforced } from "@/lib/copilot/llm-guard";
import { llmClient } from "@/lib/llm";
import { plane } from "@/lib/plane";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PER_MINUTE = 12;
/** Analyze requests per IP per UTC day (production only, like the guest chat quota): bounds model spend per caller. */
const ANALYZE_PER_IP_PER_DAY = 300;

export async function POST(req: Request) {
  const ip = clientIp(req);
  if (!allow(`analyze:${ip}`, PER_MINUTE)) return jsonError(429, "Too many requests. Wait a minute.");
  if (quotaEnforced()) {
    if (dailyRemaining(`analyze-day:${ip}`, ANALYZE_PER_IP_PER_DAY) <= 0) return jsonError(429, "Daily analysis limit reached. Try again tomorrow.");
    spendDaily(`analyze-day:${ip}`);
  }
  let body: { kind?: unknown; symbol?: unknown; strategy?: unknown; market?: unknown; allowed?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return jsonError(400, "Send JSON.");
  }
  // The page may narrow the setups to the ones it can deploy now (preset ids); the server still offers only
  // its own positive setups, so a narrower list can never add one.
  let allowed: string[] | undefined;
  if (body.allowed !== undefined) {
    if (!Array.isArray(body.allowed) || body.allowed.length > 100 || !body.allowed.every((p) => typeof p === "string" && /^[a-z0-9-]{1,32}$/.test(p))) {
      return jsonError(400, "Unknown setups.");
    }
    allowed = body.allowed as string[];
  }
  try {
    if (body.kind === "trade" && typeof body.symbol === "string") {
      const idea = await tradeIdea(plane, llmClient(), body.symbol);
      return Response.json({ data: { ...idea, expiresInMs: Math.max(0, idea.expiresAt - Date.now()) } }, { headers: { "cache-control": "no-store" } });
    }
    if (body.kind === "strategy" && (body.strategy === "futures-dca" || body.strategy === "grid" || body.strategy === "neutral-carry" || body.strategy === "regime") && typeof body.market === "string") {
      const pick = await strategyPick(plane, llmClient(), body.strategy as PickStrategy, body.market, Date.now, allowed);
      return Response.json({ data: { ...pick, expiresInMs: Math.max(0, pick.expiresAt - Date.now()) } }, { headers: { "cache-control": "no-store" } });
    }
    return jsonError(400, "Unknown analysis.");
  } catch (err) {
    // Only code-written messages reach the browser.
    const message = err instanceof AnalyzeError ? err.message : "The analysis is unavailable right now. Try again in a minute.";
    if (!(err instanceof AnalyzeError)) console.warn(`[analyze] failed: ${err instanceof Error ? err.name : "unknown"}`);
    return Response.json({ error: { code: "unavailable", message } }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
