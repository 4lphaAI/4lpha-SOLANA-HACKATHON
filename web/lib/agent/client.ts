// The browser's calls for a Grid agent: the plane through the same-origin proxy (/api/plane/...), the web server's
// independent check and broadcast (/api/agent/check, /api/agent/send), and the wallet's sign-without-send. The
// wallet signs only after both checks pass, and the signed message must equal the reviewed bytes exactly.
import { getBase58Decoder, getTransactionDecoder } from '@solana/kit';
import { getWalletAccountFeature, type UiWalletAccount } from '@wallet-standard/react';
import { getWalletAccountForUiWalletAccount } from '@wallet-standard/ui-registry';
import { walletChangeReasons } from '../manual/client';
import { sameBytes } from './message';
import { fromBase64, toBase64, type CheckedPrepared } from './template';
import type {
  ActivityItem, AgentView, CarryBacktest, CarryDraftInput, CarryNormalized, CarryValidation, ConfirmResult, DcaDraftInput, DcaNormalized,
  DcaValidation, FieldError, GridDraftInput, GridNormalized, GridValidation, OperationView, OwnerAccount, OwnerOpKind, PreparedOperation, WalletBalances,
  RegimeDraftInput, RegimeNormalized, RegimeValidation,
} from './types';

export class AgentApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly fieldErrors: readonly FieldError[] = []) {
    super(message);
  }
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

async function call<T>(f: Fetch, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await f(path.startsWith('/') ? path : '/api/agent/plane/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      cache: 'no-store',
      signal,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') throw e;
    throw new AgentApiError('The 4lpha server is not reachable.', 0);
  }
  let payload: { data?: T; error?: { message?: string; code?: string }; meta?: { errors?: FieldError[] } } = {};
  try {
    payload = await res.json();
  } catch {
    // An empty or non-JSON answer is handled below.
  }
  if (!res.ok || payload.error || payload.data === undefined) {
    throw new AgentApiError(payload.error?.message ?? 'The 4lpha server is unavailable.', res.status, payload.error?.code, payload.meta?.errors ?? []);
  }
  return payload.data;
}

const AGENT_ID = /^ag_[0-9a-f-]{36}$/;
const OP_ID = /^op_[0-9a-f-]{36}$/;
const agentPath = (id: string) => {
  if (!AGENT_ID.test(id)) throw new AgentApiError('Unknown agent.', 400);
  return 'agents/' + id;
};

export function createAgentClient(f: Fetch = (i, init) => fetch(i, init)) {
  return {
    validateGrid: (draft: GridDraftInput, signal?: AbortSignal) => call<GridValidation>(f, 'drafts/validate', draft, signal),
    validateCarry: (draft: CarryDraftInput, signal?: AbortSignal) => call<CarryValidation>(f, 'drafts/validate', draft, signal),
    validateDca: (draft: DcaDraftInput, signal?: AbortSignal) => call<DcaValidation>(f, 'drafts/validate', draft, signal),
    /** Smart Switch (plane id `regime`): market, safety level and amount only. */
    validateRegime: (draft: RegimeDraftInput, signal?: AbortSignal) => call<RegimeValidation>(f, 'drafts/validate', draft, signal),
    /** The carry backtest by year (research "10. Carry backtest", rules mode), per safety level. */
    carryBacktest: (signal?: AbortSignal) => call<CarryBacktest>(f, 'strategies/neutral-carry/backtest', undefined, signal),
    account: (owner: string) => call<OwnerAccount>(f, 'owners/' + owner + '/account'),
    balances: (owner: string) => call<WalletBalances>(f, 'wallets/' + owner + '/balances'),
    agents: (owner: string) => call<AgentView[]>(f, 'owners/' + owner + '/agents'),
    agent: (id: string, signal?: AbortSignal) => call<AgentView>(f, agentPath(id), undefined, signal),
    activity: (agentId: string, cursor?: string, signal?: AbortSignal) => call<{ items: ActivityItem[]; nextCursor: string | null }>(
      f, agentPath(agentId) + '/activity' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''), undefined, signal),
    prepareDeploy: (normalized: GridNormalized | CarryNormalized | DcaNormalized | RegimeNormalized) => call<PreparedOperation>(f, 'deploy/prepare', normalized),
    prepareWithdraw: (agentId: string) => call<PreparedOperation>(f, agentPath(agentId) + '/withdraw/prepare', {}),
    prepareRevoke: (agentId: string) => call<PreparedOperation>(f, agentPath(agentId) + '/revoke/prepare', {}),
    /** Arbitrage: the owner-signed swap the agent's phase calls for (swap in after the start, swap back during Stop). */
    prepareSwap: (agentId: string) => call<PreparedOperation>(f, agentPath(agentId) + '/swap/prepare', {}),
    /** The owner's Phoenix session (Arbitrage needs it so Phoenix builds the swaps for the owner). */
    phoenixSession: () => call<{ status: 'active' | 'lost' | 'none' | 'unavailable'; refreshExpiresAt?: string }>(f, 'phoenix-session'),
    phoenixSessionNonce: () => call<{ message: string; expiresAt: string }>(f, 'phoenix-session/nonce', {}),
    phoenixSessionVerify: (signature: string) => call<{ status: string }>(f, 'phoenix-session/verify', { signature }),
    confirm: (kind: OwnerOpKind, agentId: string, operationId: string, txId: string, signature: string) => {
      if (!OP_ID.test(operationId)) throw new AgentApiError('Unknown operation.', 400);
      const path = kind === 'deploy' ? 'deploy/confirm' : agentPath(agentId) + '/' + (kind === 'swap_in' || kind === 'swap_out' ? 'swap' : kind) + '/confirm';
      return call<ConfirmResult>(f, path, { operationId, signatures: [{ id: txId, signature }] });
    },
    operation: (operationId: string) => {
      if (!OP_ID.test(operationId)) throw new AgentApiError('Unknown operation.', 400);
      return call<OperationView>(f, 'operations/' + operationId);
    },
    control: (agentId: string, action: 'pause' | 'resume' | 'stop') =>
      call<{ agentId: string; state: string; heldReason: string | null }>(f, agentPath(agentId) + '/' + action, {}),
    /** The web server re-derives the transaction and simulates it on its own RPC. */
    check: (intent: ServerIntent, wire: string) => call<{ ok: true; unitsConsumed: string | null }>(f, '/api/agent/check', { ...intent, wire }),
    /** The web server checks the signed bytes again and broadcasts exactly them, once. */
    send: (intent: ServerIntent, reviewedMessageBase64: string, signedWire: string) =>
      call<{ signature: string }>(f, '/api/agent/send', { ...intent, reviewedMessageBase64, signedWire }),
  };
}
export type AgentClient = ReturnType<typeof createAgentClient>;

/** What the server check needs: the operation kind and the effects the user reviewed. Amounts are micro-USDC strings. */
/** operationId lets the server hand a Solflare-changed message to the plane's submit (ruling 12). */
export type ServerIntent = { readonly operationId?: string } & (
  | { readonly kind: 'deploy'; readonly owner: string; readonly agentKey: string; readonly depositMicro: string; readonly swapsEnabled: boolean }
  | { readonly kind: 'withdraw'; readonly owner: string; readonly withdrawMicro: string }
  | { readonly kind: 'revoke'; readonly owner: string }
  | { readonly kind: 'swap_in' | 'swap_out'; readonly owner: string; readonly agentId: string });

export function serverIntent(p: PreparedOperation, checked: CheckedPrepared, owner: string, swapsEnabled = false): ServerIntent {
  const operationId = p.operationId;
  if (p.kind === 'deploy') return { operationId, kind: 'deploy', owner, agentKey: p.agentKey, depositMicro: checked.depositMicro.toString(), swapsEnabled };
  if (p.kind === 'withdraw') return { operationId, kind: 'withdraw', owner, withdrawMicro: checked.withdrawMicro.toString() };
  if (p.kind === 'swap_in' || p.kind === 'swap_out') return { operationId, kind: p.kind, owner, agentId: p.agentId };
  return { operationId, kind: 'revoke', owner };
}

export const LIGHTHOUSE_HELP =
  'If your wallet added Lighthouse checks, deposit USDC on the Manual tab first (Deposit handles them), then start the agent: with the USDC already in your Phoenix account the start transaction carries no transfer.';

/** Unsigned messages only (no signature leaves the browser): what Solflare changed, to pin its grammar later. */
export interface WalletChangedSample {
  readonly format: '4lpha-solflare-owner-op-messages-v1';
  readonly operationId: string | null;
  readonly kind: OwnerOpKind;
  readonly reasons: readonly string[];
  readonly capturedAt: string;
  readonly preparedMessageBase64: string;
  readonly walletMessageBase64: string | null;
}

/** What the wallet changed in a signed message, kept for a refusal (unsigned messages only). */
export interface ChangedMessage {
  readonly reasons: readonly string[];
  readonly sample: Omit<WalletChangedSample, 'format' | 'kind' | 'reasons' | 'capturedAt'>;
}

export class WalletChangedTransaction extends Error {
  readonly sample: WalletChangedSample | null;
  constructor(readonly reasons: readonly string[], kind: OwnerOpKind, sample: Omit<WalletChangedSample, 'format' | 'kind' | 'reasons' | 'capturedAt'> | null = null) {
    super(
      'Your wallet changed this transaction' + (reasons.length ? ' (' + reasons.join(', ') + ')' : '') + ', so it was refused. Nothing was sent.' +
        (kind === 'deploy' ? ' ' + LIGHTHOUSE_HELP : ''),
    );
    this.sample = sample && { format: '4lpha-solflare-owner-op-messages-v1', kind, reasons, capturedAt: new Date().toISOString(), ...sample };
    // Kept for the operator (browser devtools: sessionStorage '4lpha.agent.walletChanged'); never blocks the refusal.
    try { if (this.sample) globalThis.sessionStorage?.setItem('4lpha.agent.walletChanged', JSON.stringify(this.sample)); } catch { /* storage unavailable */ }
  }
}

/**
 * Asks the wallet to sign without sending, until the prepared expiry. The signed message must equal the reviewed
 * bytes; the owner's signature must be present. Returns the signed wire (base64) and the signature (base58).
 */
export async function signInWallet(account: UiWalletAccount, p: PreparedOperation, checked: CheckedPrepared, current: () => boolean) {
  const deadline = Date.parse(p.expiresAt);
  const live = () => {
    if (!current()) throw new Error('The wallet or request changed. Nothing was sent.');
    if (!Number.isFinite(deadline) || Date.now() >= deadline) throw new Error('This review expired. Review it again. Nothing was sent.');
  };
  live();
  if (!account.chains.includes('solana:mainnet')) throw new Error('Select Solana mainnet in your wallet.');
  const feature = getWalletAccountFeature(account, 'solana:signTransaction') as {
    signTransaction: (v: unknown) => Promise<{ signedTransaction: Uint8Array }[]>;
  };
  const bytes = fromBase64(p.transactions[0]!.base64);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('This review expired before the wallet answered. Nothing was sent.')), Math.max(0, deadline - Date.now()));
  });
  let result;
  try {
    [result] = await Promise.race([
      feature.signTransaction({ account: getWalletAccountForUiWalletAccount(account), transaction: bytes.slice(), chain: 'solana:mainnet' }),
      expiry,
    ]);
  } finally {
    clearTimeout(timer);
  }
  live();
  if (!result?.signedTransaction?.length) throw new Error('The wallet returned no signed transaction.');
  return signedResult(p, checked, account.address, Uint8Array.from(result.signedTransaction));
}

/** The byte-for-byte comparison after the wallet: exported for tests. */
export function signedResult(p: PreparedOperation, checked: CheckedPrepared, owner: string, signedBytes: Uint8Array):
  { signedWire: string; signature: string; changed?: ChangedMessage } {
  let decoded;
  try {
    decoded = getTransactionDecoder().decode(signedBytes);
  } catch {
    throw new WalletChangedTransaction(['transaction format'], p.kind);
  }
  const keys = Object.keys(decoded.signatures);
  const sig = decoded.signatures[owner as keyof typeof decoded.signatures];
  if (keys.length !== 1 || keys[0] !== owner || !sig) throw new Error('The wallet signature is missing.');
  const result = { signedWire: toBase64(signedBytes), signature: getBase58Decoder().decode(sig) };
  if (sameBytes(decoded.messageBytes, checked.messageBytes)) return result;
  // Ruling 12: a changed message is not sent from here. The web server checks it independently (Solflare's
  // Lighthouse assertions only) and the plane binds it before its one relay; a refusal clears it with this evidence.
  const changed: ChangedMessage = {
    reasons: walletChangeReasons(checked.messageBytes, decoded.messageBytes),
    sample: { operationId: p.operationId, preparedMessageBase64: toBase64(Uint8Array.from(checked.messageBytes)),
      walletMessageBase64: toBase64(Uint8Array.from(decoded.messageBytes)) },
  };
  return { ...result, changed };
}
