import { appOrigin } from '../origin';
const ownerPath = '[1-9A-HJ-NP-Za-km-z]{32,44}';
// Agent ids and operation ids as the plane mints them: 'ag_' or 'op_' plus a lowercase UUID.
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/**
 * The Grid agent routes (docs/API.md v0.4): reads, validation, deploy and the owner's agent actions. They are served
 * by their own proxy entry (/api/agent/plane/...), so the manual entry's allowlist stays exactly as it was.
 */
export function agentPath(path: string, method: string): boolean {
  if (method === 'GET')
    return (
      path === 'marketplace/running' || path === 'strategies' || path === 'strategies/grid/backtest' || path === 'strategies/neutral-carry/backtest' ||
      // Arbitrage: the owner's Phoenix session status (Phoenix builds the owner-signed swaps for that session).
      path === 'phoenix-session' ||
      new RegExp('^agents/ag_' + uuid + '(/activity)?$').test(path) ||
      new RegExp('^operations/op_' + uuid + '$').test(path) ||
      new RegExp('^wallets/' + ownerPath + '/balances$').test(path)
    );
  return (
    method === 'POST' &&
    (path === 'drafts/validate' || path === 'deploy/prepare' || path === 'deploy/confirm' ||
      path === 'phoenix-session/nonce' || path === 'phoenix-session/verify' ||
      new RegExp('^agents/ag_' + uuid + '/(pause|resume|stop|withdraw/prepare|withdraw/confirm|revoke/prepare|revoke/confirm|swap/prepare|swap/confirm)$').test(path))
  );
}
/** The agent entry's allowlist: the agent routes plus the manual reads and sign-in the agent screen also needs. */
export function agentOrManualPath(path: string, method: string): boolean {
  return agentPath(path, method) || manualPath(path, method);
}
export function manualPath(path: string, method: string): boolean {
  if (method === 'GET')
    return (
      new RegExp('^owners/' + ownerPath + '/(account|agents|funding|fills|orders/history)$').test(path) ||
      /^operations\/manual_[a-f0-9-]{36}$/.test(path) ||
      /^manual\/(pending|conditionals|funding\/status|funding\/withdraw\/status)$/.test(path)
    );
  return (
    method === 'POST' &&
    (path === 'markets/order-estimate' || path === 'markets/order-preview' ||
      new RegExp('^owners/' + ownerPath + '/order-preview$').test(path) || /^auth\/(nonce|verify)$/.test(path) ||
      /^manual\/(funding\/(challenge|open|prepare|withdraw\/prepare)|orders\/(validate|prepare)|positions\/(SOL|BTC|ETH|HYPE)\/close\/prepare|(orders|triggers)\/\d{1,20}\/cancel\/prepare|confirm|submit)$/.test(
        path,
      ))
  );
}
export async function planeProxy(req: Request, segments: string[], upstream: string | undefined, allow: (path: string, method: string) => boolean = manualPath) {
  const path = segments.join('/');
  if (!allow(path, req.method))
    return Response.json({ error: { message: 'Unknown route.' } }, { status: 404 });
  if (!upstream)
    return Response.json({ error: { message: 'The trading server is not configured.' } }, { status: 503 });
  const headers = new Headers({ accept: 'application/json' });
  const cookies = (req.headers.get('cookie') ?? '')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => /^__Host-4lpha-(session|challenge)=/.test(s))
    .join('; ');
  if (cookies && !path.startsWith('markets/')) headers.set('cookie', cookies);
  if (req.method === 'POST') {
    if (
      req.headers.get('origin') !== appOrigin(req) ||
      req.headers.get('sec-fetch-site') === 'cross-site' ||
      req.headers.get('content-type')?.split(';')[0] !== 'application/json'
    ) {
      return Response.json({ error: { message: 'Open this action from the trading page.' } }, { status: 403 });
    }
    headers.set('origin', appOrigin(req));
    headers.set('content-type', 'application/json');
  }
  const body = req.method === 'POST' ? await req.text() : undefined;
  if (body && body.length > 8192)
    return Response.json({ error: { message: 'Request is too large.' } }, { status: 413 });
  try {
    const url = new URL('/v1/' + path, upstream);
    const params = new URL(req.url).searchParams;
    if (path === 'manual/funding/status' && params.get('solCost') === '1') url.searchParams.set('solCost', '1');
    const cursor = params.get('cursor');
    if (cursor && cursor.length <= 512) url.searchParams.set('cursor', cursor);
    const res = await fetch(url, {
      method: req.method,
      headers,
      body,
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(30_000),
    });
    const out = new Headers({ 'content-type': 'application/json', 'cache-control': 'private, no-store' });
    for (const cookie of res.headers.getSetCookie())
      if (/^__Host-4lpha-(session|challenge)=/.test(cookie)) out.append('set-cookie', cookie);
    return new Response(await res.text(), { status: res.status, headers: out });
  } catch {
    return Response.json({ error: { message: 'Trading server unavailable.' } }, { status: 503 });
  }
}
