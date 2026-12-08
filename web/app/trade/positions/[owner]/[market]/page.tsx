import { isAddress } from '@solana/kit';
import { notFound } from 'next/navigation';
import { PublicPositionView } from '../../../../../components/PublicPositionView';

export const metadata = { title: 'Public position' };
export default async function Page({params}: {params: Promise<{owner:string; market:string}>}) {
  const { owner, market } = await params;
  if (!isAddress(owner) || !/^[a-z\d][a-z\d._-]{0,31}$/i.test(market)) notFound();
  return <PublicPositionView owner={owner} market={market} />;
}
