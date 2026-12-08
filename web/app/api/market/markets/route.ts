import { phoenixTradeMarkets } from "../../../../lib/market/phoenix";
import { ok, upstream } from "../../../../lib/market/respond";

/** The markets the Trade screen offers: the most traded crypto perps on Phoenix. */
const TRADE_MARKET_COUNT = 50;

export async function GET() {
  try {
    return ok({ source: "phoenix", markets: await phoenixTradeMarkets(TRADE_MARKET_COUNT) }, 5);
  } catch (err) {
    return upstream(err);
  }
}
