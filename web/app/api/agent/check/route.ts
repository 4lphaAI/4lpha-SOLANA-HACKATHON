// The independent check of a prepared owner transaction (deploy, withdraw, revoke): every account derived and every
// byte encoded by the web app, then a simulation on the web app's own RPC. Answers true or a refusal; never signs.
import { agentRoute } from '../../../../lib/agent/server';
import { webEnv } from '../../../../lib/serverEnv';
import { demoAgentRoute } from '../../../../lib/demo/web-routes';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  // Demo Mode: a demo session's transactions are checked against what it prepared, never on the RPC.
  const demo = await demoAgentRoute(req, 'check');
  if (demo) return demo;
  return agentRoute(req, 'check', { rpcUrl: webEnv('WEB_SOLANA_RPC_URL'), planeUrl: webEnv('PLANE_URL') });
}
