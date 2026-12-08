import { isTradeSymbol, phoenixOrderBook } from "../../../../../lib/market/phoenix";
import { fail, ok, upstream } from "../../../../../lib/market/respond";
import { isMarket, isSymbolLike } from "../../../../../lib/market/types";

export async function GET(request: Request, ctx: { params: Promise<{ symbol: string }> }) {
  const { symbol } = await ctx.params;
  const raw = new URL(request.url).searchParams.get("depth") ?? "11";
  if (!/^[1-9]\d?$/.test(raw)) return fail(400, "validation_failed", "depth must be an integer from 1 to 99.");
  try {
    if (!isSymbolLike(symbol) || !(isMarket(symbol) || (await isTradeSymbol(symbol)))) return fail(404, "not_found", "Unknown market.");
    return ok(await phoenixOrderBook(symbol, Number(raw)), 2);
  } catch (err) {
    return upstream(err);
  }
}
