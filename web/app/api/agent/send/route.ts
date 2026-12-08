// Broadcasts exactly the bytes the owner signed, once, after checking them again: the signed message must equal the
// reviewed one and carry the owner's valid signature alone. The plane then matches the landed transaction.
import { agentRoute } from '../../../../lib/agent/server';
import { webEnv } from '../../../../lib/serverEnv';
import { demoAgentRoute } from '../../../../lib/demo/web-routes';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  // Demo Mode: a demo session's signed transaction runs on its virtual account and is never broadcast.
  const demo = await demoAgentRoute(req, 'send');
  if (demo) return demo;
  return agentRoute(req, 'send', { rpcUrl: webEnv('WEB_SOLANA_RPC_URL'), planeUrl: webEnv('PLANE_URL') });
}
