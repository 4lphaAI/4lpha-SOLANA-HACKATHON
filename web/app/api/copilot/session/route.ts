import { loadSession, restoreSession } from "@/lib/copilot/engine";
import { jsonError } from "@/lib/copilot/http";
import { plane } from "@/lib/plane";
import { hasDemoCookie } from "@/lib/demo/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const id = new URL(req.url).searchParams.get("sessionId");
  if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) return jsonError(400, "A valid sessionId is required.");
  await loadSession(id);
  const session = await restoreSession(id);
  const wallet = session?.walletAddress ?? null;
  let walletContext: { wallet: string | null; usdcBalance: string | null; agentStatus: unknown | null; dataSource?: "sample" } = {
    wallet: null,
    usdcBalance: null,
    agentStatus: null,
  };
  // Demo Mode: no owner read on the live plane from a demo browser.
  if (wallet && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(wallet) && !hasDemoCookie(req)) {
    const [balance, agentStatus] = await Promise.all([
      plane.balances(wallet).catch(() => null),
      plane.agent(wallet).catch(() => null),
    ]);
    const b = balance && typeof balance === "object" ? balance as { usdcMicro?: unknown } : null;
    walletContext = {
      wallet,
      usdcBalance: typeof b?.usdcMicro === "string" ? b.usdcMicro : null,
      agentStatus,
      ...(plane.sample ? { dataSource: "sample" } : {}),
    };
  }
  return Response.json({ session, walletContext });
}
