import { isAddress } from '@solana/kit';
import { accountPart, publicHistory } from '../../../lib/account/phoenix';
import { publicAgents } from '../../../lib/account/publicAgents';
import { webEnv } from '../../../lib/serverEnv';
import { phoenixRetryAfterSeconds } from '../../../lib/market/phoenix-cooldown';
import { demoAccount } from '../../../lib/demo/web-routes';

export async function GET(request: Request) {
  // Demo Mode: a demo address (public, as live) or a demo browser is answered from the demo account.
  const demo = await demoAccount(request);
  if (demo) return demo;
  const params = new URL(request.url).searchParams;
  const owner = params.get('owner'), part = params.get('part');
  const headers = { 'cache-control': 'private, no-store' };
  const cursor = params.get('cursor');
  if (!owner || !isAddress(owner) || (cursor && cursor.length > 512) || !(part === 'snapshot' || part === 'flows' || part === 'history' || part === 'all' || part === 'agents' || part === 'trades' || part === 'orders' || part === 'funding'))
    return Response.json({ data: null }, { headers, status: 400 });
  try {
    if (part === 'trades' || part === 'orders' || part === 'funding') return Response.json({ data: await publicHistory(owner, part, cursor) }, { headers });
    if (part === 'agents') {
      const plane = webEnv('PLANE_URL');
      if (!plane) return Response.json({ data: null }, { headers, status: 503 });
      const response = await fetch(new URL('/v1/owners/' + owner + '/agents', plane), {
        credentials: 'omit', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw Error('Agents unavailable');
      const body = await response.json();
      return Response.json({ data: publicAgents(owner, body.data) }, { headers });
    }
    return Response.json({ data: await accountPart(owner, part) }, { headers });
  } catch {
    const retry = part !== 'agents' && phoenixRetryAfterSeconds();
    if (retry) return Response.json({ data: null }, { headers: { ...headers, 'Retry-After': String(retry) }, status: 503 });
    return Response.json({ data: null }, { headers, status: 502 });
  }
}
