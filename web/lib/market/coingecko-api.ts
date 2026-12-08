import { cached } from "./cache";
import { webEnv } from "../serverEnv";

export function coingeckoEndpoint(): { base: string; header: string; key: string } | null {
  const pro = webEnv("COINGECKO_API");
  if (pro) return { base: "https://pro-api.coingecko.com/api/v3", header: "x-cg-pro-api-key", key: pro };
  const demo = webEnv("COINGECKO_DEMO_API");
  if (demo) return { base: "https://api.coingecko.com/api/v3", header: "x-cg-demo-api-key", key: demo };
  return null;
}

export async function coingeckoHealth() {
  const ep = coingeckoEndpoint();
  if (!ep) return { configured: false, ok: false, checkedAt: null };
  return cached("coingecko:ping:" + ep.base, 300000, 0, async () => {
    let ok = false;
    try {
      const response = await fetch(ep.base + "/ping", {
        headers: { accept: "application/json", [ep.header]: ep.key },
        cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5000),
      });
      if (response.ok) {
        const body = await response.json();
        ok = typeof body?.gecko_says === "string" && body.gecko_says.trim().length > 0;
      }
    } catch { /* An unsuccessful check stays visible until the next probe. */ }
    return { configured: true, ok, checkedAt: Date.now() };
  });
}
