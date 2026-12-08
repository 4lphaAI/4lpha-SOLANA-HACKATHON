import { phoenixTickers } from "../../../../lib/market/phoenix";
import { ok, upstream } from "../../../../lib/market/respond";

export async function GET() {
  try {
    return ok({ source: "phoenix", tickers: await phoenixTickers() }, 5);
  } catch (err) {
    return upstream(err);
  }
}
