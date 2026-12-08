import { phoenixFunding } from "../../../../../lib/market/phoenix";
import { fail, ok, upstream } from "../../../../../lib/market/respond";
import { isMarket } from "../../../../../lib/market/types";

export async function GET(_request: Request, ctx: { params: Promise<{ symbol: string }> }) {
  const { symbol } = await ctx.params;
  if (!isMarket(symbol)) return fail(404, "not_found", "Unknown market.");
  try {
    return ok(await phoenixFunding(symbol, Date.now()), 60);
  } catch (err) {
    return upstream(err);
  }
}
