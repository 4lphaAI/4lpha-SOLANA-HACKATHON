// Health of the web app's own read-only Solana RPC (WEB_SOLANA_RPC_URL, a Helius key kept
// apart from the plane's). Answers only booleans: the URL and its key never leave the server.
import { NextResponse } from "next/server";
import { cached } from "../../../../lib/market/cache";
import { webEnv } from "../../../../lib/serverEnv";

export const dynamic = "force-dynamic";

export async function GET() {
  const url = webEnv("WEB_SOLANA_RPC_URL");
  if (!url) return NextResponse.json({ data: { configured: false, ok: false } });
  try {
    const ok = await cached("rpc:health", 20000, 0, async () => {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
        signal: AbortSignal.timeout(5000),
        cache: "no-store",
      });
      const body = (await res.json()) as { result?: unknown };
      return res.ok && body.result === "ok";
    });
    return NextResponse.json({ data: { configured: true, ok } });
  } catch {
    return NextResponse.json({ data: { configured: true, ok: false } });
  }
}
