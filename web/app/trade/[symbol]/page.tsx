import { notFound } from "next/navigation";
import DesignScreen from "../../../components/design/DesignScreen";
import { resolveTradeSymbol } from "../../../lib/market/tradeSymbol";

export async function generateMetadata({ params }: { params: Promise<{ symbol: string }> }) {
  const symbol = await resolveTradeSymbol((await params).symbol);
  return { title: "Trade " + (symbol ?? "") };
}

export default async function Page({ params }: { params: Promise<{ symbol: string }> }) {
  const symbol = await resolveTradeSymbol((await params).symbol);
  if (!symbol || symbol === "SOL") notFound();
  return <DesignScreen name="Trade" market={symbol} />;
}
