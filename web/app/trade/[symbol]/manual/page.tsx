import { notFound } from 'next/navigation';
import ManualEntry from '../../../../components/manual/ManualEntry';
import { resolveTradeSymbol } from '../../../../lib/market/tradeSymbol';

export const metadata = { title: 'Manual trade' };
export default async function Page({ params }: { params: Promise<{ symbol: string }> }) {
  const market = await resolveTradeSymbol((await params).symbol);
  if (!market) notFound();
  return <ManualEntry market={market} />;
}
