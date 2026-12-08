// Server side of the owner transaction path: the independent check with simulation on the web app's own RPC
// (WEB_SOLANA_RPC_URL, a key kept apart from the plane's), and the broadcast of exactly the bytes the owner signed,
// once. Both require the caller's 4lpha session for the same owner (read through the plane). Nothing here signs.
import { appOrigin } from '../origin';
import {
  createSolanaRpc,
  fetchAddressesForLookupTables,
  type Address,
  getBase58Decoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  getTransactionEncoder,
  verifySignature,
  address,
  type Base64EncodedWireTransaction,
  type SignatureBytes,
} from '@solana/kit';
import { checkOwnerOpVariant, decodeOwnerOpWire } from '@4lpha/phoenix-manual/solflare-owner-op';
import { fromBase64 } from './template';
import { OwnerCheckError, sameBytes, verifyOwnerMessage, type OwnerIntent } from './verify';
import { checkSwapSignedAndSend, checkSwapUnsigned, SwapRefusal, type AccountState, type SwapDeps, type SwapIntent, type SwapRpc } from './swap-server';
import { isSwapKind, isSwapMarket, type SwapMarket } from './swap';
import type { AgentView } from './types';
import { phoenixTickersFor } from '../market/phoenix';

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MICRO = /^(0|[1-9][0-9]{0,19})$/;
/** A Solana wire transaction is at most 1,232 bytes: 1,644 base64 characters. */
const MAX_WIRE = 1644;

export class RouteRefusal extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string) {
    super(message);
  }
}

/** The refusal code the browser flow turns into a cleared pending action (nothing was sent). */
export const WALLET_CHANGE_REFUSED = 'wallet_change_refused';

/** Hands a bound-and-relay request to the plane (POST /v1/operations/:id/submit, ruling 12). */
export type PlaneSubmit = (operationId: string, signedWire: string) => Promise<{ signature: string }>;

const AGENT_ID = /^ag_[0-9a-f-]{36}$/;

export function parseIntent(b: Record<string, unknown>): OwnerIntent | SwapIntent {
  const owner = typeof b.owner === 'string' && ADDRESS.test(b.owner) ? b.owner : null;
  if (!owner) throw new RouteRefusal('Invalid request.');
  // Arbitrage swaps: the server reads the agent and the amounts itself; the caller names only the agent.
  if (isSwapKind(b.kind)) {
    if (typeof b.agentId !== 'string' || !AGENT_ID.test(b.agentId)) throw new RouteRefusal('Invalid request.');
    return { kind: b.kind, owner, agentId: b.agentId };
  }
  if (b.kind === 'deploy') {
    if (typeof b.agentKey !== 'string' || !ADDRESS.test(b.agentKey) || typeof b.depositMicro !== 'string' || !MICRO.test(b.depositMicro) ||
        typeof b.swapsEnabled !== 'boolean') throw new RouteRefusal('Invalid request.');
    return { kind: 'deploy', owner, agentKey: b.agentKey, depositMicro: BigInt(b.depositMicro), swapsEnabled: b.swapsEnabled };
  }
  if (b.kind === 'withdraw') {
    if (typeof b.withdrawMicro !== 'string' || !MICRO.test(b.withdrawMicro)) throw new RouteRefusal('Invalid request.');
    return { kind: 'withdraw', owner, withdrawMicro: BigInt(b.withdrawMicro) };
  }
  if (b.kind === 'revoke') return { kind: 'revoke', owner };
  throw new RouteRefusal('Invalid request.');
}

export interface AgentRpc {
  simulate(wire: string): Promise<{ err: unknown; unitsConsumed: bigint | null }>;
  send(wire: string): Promise<string>;
}

export function webRpc(url: string): AgentRpc {
  const rpc = createSolanaRpc(url);
  const timed = () => ({ abortSignal: AbortSignal.timeout(15_000) });
  return {
    async simulate(wire) {
      const r = await rpc
        .simulateTransaction(wire as Base64EncodedWireTransaction, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: false, commitment: 'confirmed' })
        .send(timed());
      return { err: r.value.err, unitsConsumed: r.value.unitsConsumed ?? null };
    },
    async send(wire) {
      return String(
        await rpc
          .sendTransaction(wire as Base64EncodedWireTransaction, { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 5n })
          .send(timed()),
      );
    },
  };
}

function decodeWire(wire: unknown) {
  if (typeof wire !== 'string' || !wire.length || wire.length > MAX_WIRE) throw new RouteRefusal('Invalid request.');
  try {
    return getTransactionDecoder().decode(fromBase64(wire));
  } catch {
    throw new RouteRefusal('Invalid transaction.');
  }
}

/** The unsigned prepared transaction: the derivation check, then a simulation on the web RPC. */
export async function checkUnsigned(intent: OwnerIntent, wire: unknown, rpc: AgentRpc) {
  const tx = decodeWire(wire);
  if (Object.values(tx.signatures).some(Boolean)) throw new RouteRefusal('The transaction is already signed.');
  await verifyOwnerMessage(new Uint8Array(tx.messageBytes), intent);
  const sim = await rpc.simulate(wire as string);
  if (sim.err !== null && sim.err !== undefined) throw new RouteRefusal('The transaction failed its simulation on the network. Review it again.');
  return { ok: true as const, unitsConsumed: sim.unitsConsumed === null ? null : sim.unitsConsumed.toString() };
}

/**
 * Ruling 12: a message Solflare changed. Checked here independently of the plane: the reviewed bytes still derive
 * from the intent, the returned message is Solflare's checked change of them (Lighthouse assertions and their compute
 * units only), the owner signed it, and it simulates on the web RPC. Then the plane binds it and relays it once.
 */
async function checkChangedAndSubmit(intent: OwnerIntent, reviewed: Uint8Array, signedWire: string, tx: ReturnType<typeof decodeWire>,
  rpc: AgentRpc, operationId: unknown, submit: PlaneSubmit | undefined) {
  if (!submit || typeof operationId !== 'string' || !/^op_[0-9a-f-]{36}$/.test(operationId)) {
    throw new RouteRefusal('The signed transaction differs from the reviewed one. Nothing was sent.', 400, WALLET_CHANGE_REFUSED);
  }
  await verifyOwnerMessage(reviewed, intent);
  const unsigned = Buffer.from(getTransactionEncoder().encode({ messageBytes: reviewed as never, signatures: { [intent.owner]: null } as never })).toString('base64');
  let sig: SignatureBytes | null | undefined;
  try {
    const actual = decodeOwnerOpWire(signedWire, intent.owner, true);
    await checkOwnerOpVariant(decodeOwnerOpWire(unsigned, intent.owner, false), actual, intent.owner);
    sig = tx.signatures[intent.owner as keyof typeof tx.signatures] as SignatureBytes | null | undefined;
  } catch {
    throw new RouteRefusal('Your wallet changed this transaction in a way 4lpha does not accept. Nothing was sent.', 400, WALLET_CHANGE_REFUSED);
  }
  const messageBytes = new Uint8Array(tx.messageBytes);
  if (!sig || !(await verifySignature(await getPublicKeyFromAddress(address(intent.owner)), sig, messageBytes))) {
    throw new RouteRefusal('The owner signature is invalid. Nothing was sent.', 400, WALLET_CHANGE_REFUSED);
  }
  const sim = await rpc.simulate(signedWire);
  if (sim.err !== null && sim.err !== undefined) {
    throw new RouteRefusal('The transaction your wallet returned fails its simulation on the network. Nothing was sent.', 400, WALLET_CHANGE_REFUSED);
  }
  const signature = getBase58Decoder().decode(sig);
  const r = await submit(operationId, signedWire);
  if (r.signature !== signature) throw new RouteRefusal('The server bound another signature. Check the action before signing again.', 502);
  return { signature, submitted: true as const };
}

/** The signed transaction: the reviewed bytes, checked again, signed by the owner alone; then broadcast once. */
export async function checkSignedAndSend(intent: OwnerIntent, reviewedMessageBase64: unknown, signedWire: unknown, rpc: AgentRpc,
  operationId?: unknown, submit?: PlaneSubmit) {
  const tx = decodeWire(signedWire);
  if (typeof reviewedMessageBase64 !== 'string' || reviewedMessageBase64.length > MAX_WIRE) throw new RouteRefusal('Invalid request.');
  const messageBytes = new Uint8Array(tx.messageBytes);
  const reviewed = fromBase64(reviewedMessageBase64);
  if (!sameBytes(messageBytes, reviewed)) return checkChangedAndSubmit(intent, reviewed, signedWire as string, tx, rpc, operationId, submit);
  await verifyOwnerMessage(messageBytes, intent);
  const keys = Object.keys(tx.signatures);
  const sig = tx.signatures[intent.owner as keyof typeof tx.signatures] as SignatureBytes | null | undefined;
  if (keys.length !== 1 || keys[0] !== intent.owner || !sig) throw new RouteRefusal('The owner signature is missing. Nothing was sent.');
  const key = await getPublicKeyFromAddress(address(intent.owner));
  if (!(await verifySignature(key, sig, messageBytes))) throw new RouteRefusal('The owner signature is invalid. Nothing was sent.');
  const signature = getBase58Decoder().decode(sig);
  const sent = await rpc.send(signedWire as string);
  if (sent !== signature) throw new RouteRefusal('The network answered with another signature.', 502);
  return { signature };
}

/** The caller's 4lpha session must be the owner's: the plane answers the owner's private account read only then. */
/**
 * Whether the caller's session belongs to `owner`. Reads the plane's session-only route (`GET /v1/auth/session`, no
 * venue read); an older plane without it falls back to the account route. A missing or foreign session is `false`; a
 * plane that does not answer (busy, a Phoenix rate limit behind the account route) is a 503 refusal, never "sign in".
 */
export async function sessionIsOwner(f: typeof fetch, plane: string, cookieHeader: string | null, owner: string, origin?: string): Promise<boolean> {
  const session = (cookieHeader ?? '').split(';').map((s) => s.trim()).find((s) => s.startsWith('__Host-4lpha-session='));
  if (!session) return false;
  const read = async (path: string) => {
    try {
      return await f(new URL(path, plane), {
        headers: { cookie: session, accept: 'application/json', 'content-type': 'application/json', ...(origin ? { origin } : {}) },
        cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new RouteRefusal('The trading server did not answer. Nothing was sent. Try again in a moment.', 503, 'venue_unavailable');
    }
  };
  let res = await read('/v1/auth/session');
  if (res.status === 404) res = await read('/v1/owners/' + owner + '/account');
  if (res.status === 401 || res.status === 403) return false;
  if (!res.ok) throw new RouteRefusal('The trading server is busy right now. Nothing was sent. Try again in a moment.', 503, 'venue_unavailable');
  const body = (await res.json().catch(() => null)) as { data?: { owner?: unknown } } | null;
  return body?.data?.owner === owner;
}

export interface RouteEnv {
  readonly rpcUrl: string | undefined;
  readonly planeUrl: string | undefined;
  readonly fetch?: typeof fetch;
  readonly rpc?: AgentRpc;
  /** Swaps: the web RPC's lookup tables, accounts and simulation with accounts (tests inject one). */
  readonly swapRpc?: SwapRpc;
  readonly mark?: SwapDeps['mark'];
  readonly now?: () => number;
}

const TOKEN_PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'];
/** An RPC account to lamports and, for a token account, its amount (SPL layout: amount at byte 64). */
export function accountState(v: { lamports: unknown; owner: unknown; data: unknown } | null | undefined): AccountState | null {
  if (!v) return null;
  const data = Array.isArray(v.data) && typeof v.data[0] === 'string' ? Buffer.from(v.data[0], 'base64') : null;
  const token = data && TOKEN_PROGRAMS.includes(String(v.owner)) && data.length >= 72 ? data.readBigUInt64LE(64) : null;
  return { lamports: BigInt(v.lamports as bigint | number), tokenAmount: token };
}

export function webSwapRpc(url: string): SwapRpc {
  const rpc = createSolanaRpc(url);
  const timed = () => ({ abortSignal: AbortSignal.timeout(15_000) });
  return {
    async lookupTables(addresses) {
      if (!addresses.length) return {};
      const r = await fetchAddressesForLookupTables(addresses.map((a) => a as Address), rpc, { commitment: 'confirmed', abortSignal: AbortSignal.timeout(15_000) });
      return Object.fromEntries(Object.entries(r).map(([k, list]) => [k, list.map(String)]));
    },
    async accounts(addresses) {
      const r = await rpc.getMultipleAccounts(addresses.map((a) => a as Address), { encoding: 'base64', commitment: 'confirmed' }).send(timed());
      return r.value.map((v) => accountState(v as never));
    },
    async simulateWithAccounts(wire, addresses) {
      const r = await rpc.simulateTransaction(wire as Base64EncodedWireTransaction, {
        encoding: 'base64', sigVerify: false, replaceRecentBlockhash: false, commitment: 'confirmed',
        accounts: { addresses: addresses.map((a) => a as Address), encoding: 'base64' },
      }).send(timed());
      return { err: r.value.err, accounts: (r.value.accounts ?? []).map((v) => accountState(v as never)) };
    },
    async send(wire) {
      return String(await rpc.sendTransaction(wire as Base64EncodedWireTransaction, { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 5n }).send(timed()));
    },
  };
}

/** GET /v1/agents/:id on the plane with the caller's session: the plane answers only the owner's own agent. */
export function planeAgent(f: typeof fetch, plane: string, cookieHeader: string | null): (agentId: string) => Promise<AgentView | null> {
  return async (agentId) => {
    const session = (cookieHeader ?? '').split(';').map((s) => s.trim()).find((s) => s.startsWith('__Host-4lpha-session='));
    if (!session || !AGENT_ID.test(agentId)) return null;
    try {
      const res = await f(new URL('/v1/agents/' + agentId, plane), {
        headers: { cookie: session, accept: 'application/json' }, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { data?: AgentView };
      return body.data ?? null;
    } catch {
      return null;
    }
  };
}

async function phoenixMark(market: SwapMarket) {
  const [t] = await phoenixTickersFor([market]);
  return t && Number.isFinite(t.markPrice) && t.markPrice > 0 ? { price: t.markPrice, timestampMs: Number.isFinite(t.timestampMs) ? t.timestampMs : 0 } : null;
}

/** POST /v1/operations/:id/submit on the plane with the caller's session cookie and this site's Origin. */
export function planeSubmit(f: typeof fetch, plane: string, cookieHeader: string | null, origin: string): PlaneSubmit {
  return async (operationId, signedWire) => {
    const session = (cookieHeader ?? '').split(';').map((s) => s.trim()).find((s) => s.startsWith('__Host-4lpha-session='));
    if (!session) throw new RouteRefusal('Sign in with this wallet first.', 401);
    let res: Response;
    try {
      res = await f(new URL('/v1/operations/' + operationId + '/submit', plane), {
        method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30_000),
        headers: { cookie: session, origin, accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ wire: signedWire }),
      });
    } catch {
      throw new RouteRefusal('The trading server did not answer. The app keeps checking this action.', 502);
    }
    const body = (await res.json().catch(() => null)) as { data?: { signature?: unknown }; error?: { message?: unknown; code?: unknown } } | null;
    if (!res.ok || typeof body?.data?.signature !== 'string') {
      const message = typeof body?.error?.message === 'string' ? body.error.message : 'The trading server refused this transaction.';
      throw new RouteRefusal(message, res.status >= 400 && res.status < 500 ? res.status : 502,
        res.status === 400 ? WALLET_CHANGE_REFUSED : typeof body?.error?.code === 'string' ? body.error.code : undefined);
    }
    return { signature: body.data.signature };
  };
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

export async function agentRoute(req: Request, action: 'check' | 'send', env: RouteEnv): Promise<Response> {
  if (req.headers.get('origin') !== appOrigin(req) || req.headers.get('sec-fetch-site') === 'cross-site' ||
      req.headers.get('content-type')?.split(';')[0] !== 'application/json') {
    return json({ error: { message: 'Open this action from the agent page.' } }, 403);
  }
  if (!env.rpcUrl || !env.planeUrl) return json({ error: { message: 'The independent transaction check is unavailable.' } }, 503);
  let body: Record<string, unknown>;
  try {
    const raw = await req.text();
    if (raw.length > 8192) throw new Error();
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ error: { message: 'Invalid request.' } }, 400);
  }
  try {
    const intent = parseIntent(body);
    if (!(await sessionIsOwner(env.fetch ?? fetch, env.planeUrl, req.headers.get('cookie'), intent.owner, appOrigin(req)))) {
      return json({ error: { message: 'Sign in with this wallet first.', code: 'unauthorized' } }, 401);
    }
    if (isSwapKind(intent.kind)) {
      const swap = intent as SwapIntent;
      const deps: SwapDeps = {
        rpc: env.swapRpc ?? webSwapRpc(env.rpcUrl), readAgent: planeAgent(env.fetch ?? fetch, env.planeUrl, req.headers.get('cookie')),
        mark: env.mark ?? ((m) => (isSwapMarket(m) ? phoenixMark(m) : Promise.resolve(null))), now: env.now ?? Date.now,
        submit: planeSubmit(env.fetch ?? fetch, env.planeUrl, req.headers.get('cookie'), appOrigin(req)),
      };
      const data = action === 'check' ? await checkSwapUnsigned(swap, body.wire, deps)
        : await checkSwapSignedAndSend(swap, body.reviewedMessageBase64, body.signedWire, deps, WALLET_CHANGE_REFUSED, body.operationId);
      return json({ data });
    }
    const owned = intent as OwnerIntent;
    const rpc = env.rpc ?? webRpc(env.rpcUrl);
    const submit = planeSubmit(env.fetch ?? fetch, env.planeUrl, req.headers.get('cookie'), appOrigin(req));
    const data = action === 'check' ? await checkUnsigned(owned, body.wire, rpc)
      : await checkSignedAndSend(owned, body.reviewedMessageBase64, body.signedWire, rpc, body.operationId, submit);
    return json({ data });
  } catch (e) {
    if (e instanceof RouteRefusal || e instanceof SwapRefusal) return json({ error: { message: e.message, ...(e.code ? { code: e.code } : {}) } }, e.status);
    if (e instanceof OwnerCheckError) return json({ error: { message: 'Independent verification failed (' + e.message + '). Nothing was sent.' } }, 400);
    return json({ error: { message: action === 'send' ? 'The network did not answer. The app keeps checking Solana for this transaction.' : 'Independent verification is unavailable right now.' } }, 502);
  }
}
