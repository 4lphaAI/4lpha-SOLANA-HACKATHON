import { notFound } from 'next/navigation';
import { CopyPublicRun } from '../../../../../components/CopyPublicRun';
import { publicRunId } from '../../../../../lib/marketplaceRunning';

export const metadata = { title: 'Copy agent settings' };
export default async function Page({params}: {params: Promise<{agentId: string}>}) {
  const { agentId } = await params;
  if (!publicRunId.test(agentId)) notFound();
  return <CopyPublicRun id={agentId} />;
}
