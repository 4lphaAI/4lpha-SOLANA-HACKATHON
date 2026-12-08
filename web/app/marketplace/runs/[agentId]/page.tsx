import { notFound } from 'next/navigation';
import { PublicRunView } from '../../../../components/PublicRunView';
import { publicRunId } from '../../../../lib/marketplaceRunning';

export const metadata = { title: 'Agent details' };
export default async function Page({params}: {params: Promise<{agentId: string}>}) {
  const { agentId } = await params;
  if (!publicRunId.test(agentId)) notFound();
  return <PublicRunView id={agentId} />;
}
