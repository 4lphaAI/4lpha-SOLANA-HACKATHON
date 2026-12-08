import { appOrigin } from '../../../../lib/origin';
import { verifyOnWebRpc } from '../../../../lib/manual/check';
import { verifyDepositOnWebRpc } from '../../../../lib/manual/deposit-check';
import { verifyWithdrawalOnWebRpc } from '../../../../lib/manual/withdraw-check';
import { webEnv } from '../../../../lib/serverEnv';
import { demoManualCheck } from '../../../../lib/demo/web-routes';
export async function POST(req: Request) {
  // Demo Mode: a demo session's transactions are checked against what it prepared, never on the RPC.
  const demo = await demoManualCheck(req);
  if (demo) return demo;
  if (
    req.headers.get('origin') !== appOrigin(req) ||
    req.headers.get('content-type')?.split(';')[0] !== 'application/json'
  )
    return Response.json({ error: { message: 'Invalid request.' } }, { status: 403 });
  const rpc = webEnv('WEB_SOLANA_RPC_URL');
  const plane = webEnv('PLANE_URL');
  if (!rpc || !plane)
    return Response.json(
      { error: { message: 'The independent transaction check is unavailable.' } },
      { status: 503 },
    );
  // Names the step that refused, for the local log only: no wallet, wire, key or URL is written.
  let step = 'request';
  try {
    const raw = await req.text();
    if (raw.length > 8192) throw new Error();
    const { owner, ticket, wire, slot, trigger, kind, amountMicro, feeMicro, reviewedWire } = JSON.parse(raw);
    if (
      !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(owner) ||
      typeof wire !== 'string' ||
      wire.length > 1644 ||
      (kind === 'deposit' || kind === 'withdraw' ? typeof amountMicro !== 'string' : typeof slot !== 'string')
    )
      throw new Error();
    step = 'plane account';
    const account = await fetch(
      new URL(kind === 'withdraw' ? '/v1/manual/funding/withdraw/status' : kind === 'deposit' ? '/v1/manual/funding/status' : '/v1/owners/' + owner + '/account', plane),
      {
        headers: {
          cookie:
            req.headers
              .get('cookie')
              ?.split(';')
              .map((s) => s.trim())
              .find((s) => s.startsWith('__Host-4lpha-session=')) ?? '',
        },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!account.ok) throw new Error();
    const { data } = await account.json();
    if (data?.owner !== owner || data.manualLocked !== false || data.registered !== true) throw new Error();
    step = kind === 'deposit' ? 'deposit' : reviewedWire !== undefined ? 'solflare order' : 'order';
    if (kind === 'withdraw') {
      step = 'withdrawal';
      if (!/^[1-9]\d{0,19}$/.test(amountMicro) || typeof feeMicro !== 'string' || !/^\d{1,20}$/.test(feeMicro) ||
          data.enabled !== true || data.reason || typeof data.availableMicro !== 'string' || BigInt(data.availableMicro) < BigInt(amountMicro) ||
          typeof data.feeMicro !== 'string' || BigInt(data.feeMicro) > BigInt(feeMicro) ||
          (reviewedWire !== undefined && (data.walletAssertions !== true || typeof reviewedWire !== 'string' || !reviewedWire || reviewedWire.length > 1644))) throw Error();
      await verifyWithdrawalOnWebRpc(rpc, owner, BigInt(amountMicro), BigInt(feeMicro), wire, reviewedWire);
    } else if (kind === 'deposit') {
      if (data.activated !== true || data.enabled !== true) throw new Error();
      if (reviewedWire !== undefined && (data.walletAssertions !== true || typeof reviewedWire !== 'string' ||
          !reviewedWire.length || reviewedWire.length > 1644)) throw new Error();
      await verifyDepositOnWebRpc(rpc, owner, amountMicro, wire, reviewedWire);
    } else if (reviewedWire !== undefined) {
      // A Solflare-changed order: the plane's live flag, then the reviewed rebuild, the grammar and a simulation.
      if (data.orderWalletAssertions !== true || typeof reviewedWire !== 'string' || !reviewedWire.length ||
          reviewedWire.length > 1644) throw new Error();
      await verifyOnWebRpc(rpc, owner, ticket, reviewedWire, slot, trigger, wire);
    } else await verifyOnWebRpc(rpc, owner, ticket, wire, slot, trigger);
    return Response.json({ data: true }, { headers: { 'cache-control': 'no-store' } });
  } catch (e) {
    // Error name and HTTP status only: a message can carry an RPC URL with its key.
    const status = e instanceof Error ? /\b([45]\d\d)\b/.exec(e.message)?.[1] ?? '' : '';
    console.warn('manual_check_refused', step, e instanceof Error ? e.name : 'unknown', status);
    return Response.json(
      { error: { message: 'Independent verification failed. Refresh the review before signing.' } },
      { status: 400 },
    );
  }
}
