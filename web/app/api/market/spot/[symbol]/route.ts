import { coingeckoSpot } from "../../../../../lib/market/coingecko";
import { fail, ok, upstream } from "../../../../../lib/market/respond";
import { isMarket, isTimeframe } from "../../../../../lib/market/types";

export async function GET(request: Request, ctx: { params: Promise<{ symbol: string }> }) {
  const { symbol } = await ctx.params;
  const tf = new URL(request.url).searchParams.get("tf") ?? "1h";
  if (!isMarket(symbol)) return fail(404, "not_found", "Unknown market.");
  if (!isTimeframe(tf)) return fail(400, "validation_failed", "Unsupported timeframe.");
  try {
    const r = await coingeckoSpot(symbol, tf);
    return r.spot ? ok(r.spot, 30) : fail(503, "spot_unavailable", r.missing);
  } catch (err) {
    return upstream(err);
  }
}
