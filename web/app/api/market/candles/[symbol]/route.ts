import { coingeckoSpot } from "../../../../../lib/market/coingecko";
import { isTradeSymbol, phoenixCandles } from "../../../../../lib/market/phoenix";
import { fail, ok, upstream } from "../../../../../lib/market/respond";
import { isMarket, isSymbolLike, isTimeframe, type CandlesResponse } from "../../../../../lib/market/types";

export async function GET(request: Request, ctx: { params: Promise<{ symbol: string }> }) {
  const { symbol } = await ctx.params;
  const tf = new URL(request.url).searchParams.get("tf") ?? "1h";
  if (!isTimeframe(tf)) return fail(400, "validation_failed", "Unsupported timeframe.");
  try {
    if (!isSymbolLike(symbol) || !(isMarket(symbol) || (await isTradeSymbol(symbol)))) return fail(404, "not_found", "Unknown market.");
    const [bars, spot] = await Promise.all([
      phoenixCandles(symbol, tf),
      (isMarket(symbol) ? coingeckoSpot(symbol, tf) : Promise.resolve({ spot: null, missing: "" } as const)).catch((err: unknown) => {
        console.error("[market] coingecko", err instanceof Error ? err.message : String(err));
        return { spot: null, missing: "CoinGecko is unavailable right now." } as const;
      }),
    ]);
    const body: CandlesResponse = {
      symbol,
      timeframe: tf,
      source: "phoenix",
      price: "mark",
      bars,
      spot: spot.spot,
      ...(spot.spot || !spot.missing ? {} : { spotMissing: spot.missing }),
    };
    return ok(body, tf === "1m" ? 5 : 15);
  } catch (err) {
    return upstream(err);
  }
}
