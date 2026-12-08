import { copilotContext, readSetup } from "../../../../lib/backtests";
import { historyCard } from "../../../../lib/backtestHistory";

export function GET(request: Request) {
  const setup = readSetup(new URL(request.url).searchParams);
  if (!setup) return Response.json({ data: null, error: "Specify strategy, market, preset and leverage." }, { status: 400 });
  return Response.json({ data: { ...copilotContext(setup), card: historyCard(setup) } });
}
