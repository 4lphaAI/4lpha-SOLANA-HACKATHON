import { address, getAddressEncoder, getBase58Decoder, getCompiledTransactionMessageDecoder, getTransactionDecoder, getTransactionEncoder } from '@solana/kit';
import { getWalletAccountFeature, type UiWalletAccount } from '@wallet-standard/react';
import { getWalletAccountForUiWalletAccount } from '@wallet-standard/ui-registry';
import type { ReviewedTicket } from '@4lpha/phoenix-manual';

export interface Draft {
  action: ReviewedTicket['action'];
  symbol: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  margin: string;
  leverage: number;
  limitPrice: string | null;
  takeProfit: string | null;
  stopLoss: string | null;
  slippageBps: number;
  id: string | null;
  postOnly: boolean;
}
export interface OrderEstimate {
  ticket: ReviewedTicket;
  fillPrice: string | null;
  notionalMicro: string | null;
  feeMicro: string;
  marginMicro: string;
  liquidationPrice: string | null;
  markPrice?: string;
  feeRateBps?: number;
}
export interface Quote extends OrderEstimate {
  enabled: boolean;
  expires: number;
  proof: string;
  trigger: { above: string | null; below: string | null } | null;
  /** The plane accepts Solflare's checked order change; the review shows the extra fee. */
  walletAssertions?: boolean;
}
export interface Prepared {
  operationId: string;
  expiresAt: string;
  slot: string;
  transactions: { id: string; base64: string }[];
  walletAssertions?: boolean;
}
export interface Account {
  owner: string;
  registered: boolean;
  depositEnabled?: boolean;
  manualLocked: boolean;
  lockedByAgentId?: string | null;
  equityMicro: string;
  availableMicro: string;
  initialMarginMicro?: string | null;
  maintenanceMarginMicro?: string | null;
  positions: { symbol: string; side: string; size: string; entryPrice: string; liquidationPrice: string | null;
    markPrice?: string; unrealizedPnlMicro?: string | null; leverage?: string | null }[];
  orders: { symbol: string; side: string; orderId: string; price: string; size: string; filled: string; reduceOnly?: boolean }[];
  triggers: { symbol: string; kind: string; triggerPrice: string; triggerId: string; size?: string | null }[];
}
export interface Conditional {
  id: string;
  symbol: string;
  above: string | null;
  below: string | null;
}
export interface Operation {
  observed?: { depositNeedsReview?: boolean; orderNeedsReview?: boolean } | null;
  operationId: string;
  kind?: string;
  deposit?: { amountMicro: string; expiresAt: string };
  status: string;
  transactions: { signature: string | null; landed: boolean }[];
}
export class ApiError extends Error {
  code?: string;
}
export class DepositMessageMismatch extends Error {
  constructor(readonly operationId: string, original: ArrayLike<number>, returned: ArrayLike<number>) {
    const decoder = getCompiledTransactionMessageDecoder();
    const before = decoder.decode(Uint8Array.from(original));
    const after = decoder.decode(Uint8Array.from(returned));
    const reasons: string[] = [];
    if (before.lifetimeToken !== after.lifetimeToken) reasons.push('blockhash');
    if (before.staticAccounts[0] !== after.staticAccounts[0]) reasons.push('fee payer');
    if (before.version !== 0 || after.version !== 0) {
      reasons.push('transaction version');
    } else {
      const programs = new Set(before.instructions.map(ix => before.staticAccounts[ix.programAddressIndex]));
      const extra = new Set(after.instructions.map(ix => after.staticAccounts[ix.programAddressIndex]).filter(id => id && !programs.has(id)));
      for (const id of extra) {
        reasons.push(id === 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95' ? 'Lighthouse' : 'program ' + id);
      }
    }
    super('Deposit blocked. Wallet changed ' + (reasons.join(', ') || 'the reviewed message') + '. Nothing was sent.');
  }
}
const LIGHTHOUSE = 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95';
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';
/** Names what a wallet changed in a reviewed message. Display and diagnostics only: never an approval. */
export function walletChangeReasons(original: ArrayLike<number>, returned: ArrayLike<number>) {
  const decoder = getCompiledTransactionMessageDecoder();
  const reasons: string[] = [];
  try {
    const before = decoder.decode(Uint8Array.from(original));
    const after = decoder.decode(Uint8Array.from(returned));
    if (before.lifetimeToken !== after.lifetimeToken) reasons.push('blockhash');
    if (before.staticAccounts[0] !== after.staticAccounts[0]) reasons.push('fee payer');
    if (before.version !== 0 || after.version !== 0) return [...reasons, 'transaction version'];
    type Message = typeof before;
    const program = (m: Message, ix: Message['instructions'][number]) => m.staticAccounts[ix.programAddressIndex];
    const budget = (m: Message) => m.instructions.filter(ix => program(m, ix) === COMPUTE_BUDGET)
      .map(ix => Array.from(ix.data ?? []).join(',')).join(';');
    if (budget(before) !== budget(after)) reasons.push('compute budget');
    const programs = new Set(before.instructions.map(ix => program(before, ix)));
    for (const id of new Set(after.instructions.map(ix => program(after, ix)).filter(id => id && !programs.has(id))))
      reasons.push(id === LIGHTHOUSE ? 'Lighthouse' : 'program ' + id);
  } catch {
    reasons.push('message format');
  }
  return reasons;
}
/** Unsigned messages only: no signature leaves the browser in this sample. */
export interface WalletOrderSample {
  format: '4lpha-solflare-order-messages-v1';
  operationId: string;
  owner: string;
  ticket: unknown;
  reasons: string[];
  capturedAt: string;
  preparedMessageBase64: string;
  walletMessageBase64: string;
}
export class WalletChangedOrder extends Error {
  readonly sample: WalletOrderSample;
  constructor(operationId: string, owner: string, ticket: unknown, original: ArrayLike<number>, returned: ArrayLike<number>) {
    const reasons = walletChangeReasons(original, returned);
    super('Your wallet changed this order' + (reasons.length ? ' (' + reasons.join(', ') + ')' : '') +
      ', so it was refused. Nothing was sent.');
    this.sample = {
      format: '4lpha-solflare-order-messages-v1', operationId, owner, ticket, reasons,
      capturedAt: new Date().toISOString(),
      preparedMessageBase64: b64(Uint8Array.from(original)),
      walletMessageBase64: b64(Uint8Array.from(returned)),
    };
  }
}
async function rememberRefusedDeposit(id: string, owner: string, bytes: Uint8Array) {
  try {
    const slot = '4lpha.manual.refused.' + owner;
    const previous = sessionStorage.getItem(slot);
    if (previous && JSON.parse(previous).operationId === id) return;
    const message = getCompiledTransactionMessageDecoder().decode(bytes);
    if (message.version !== 0) return;
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes))), b => b.toString(16).padStart(2, '0')).join('');
    const instructions = message.instructions;
    sessionStorage.setItem(slot, JSON.stringify({ operationId: id, hash, count: instructions.length,
      programs: [...new Set(instructions.map(ix => message.staticAccounts[ix.programAddressIndex]))].slice(0,32),
      lengths: instructions.slice(0,64).map(ix => ix.data?.length ?? 0) }));
  } catch { /* Never block a refusal on browser storage. */ }
}
export type PendingOperation = Operation & { canResumeDeposit: boolean };
export async function api<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path.startsWith('/') ? path : '/api/plane/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    cache: 'no-store',
    signal,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const payload = await res.json();
  if (!res.ok || payload.error) {
    const e = new ApiError(payload.error?.message ?? 'Trading server unavailable.');
    e.code = payload.error?.code;
    throw e;
  }
  return payload.data as T;
}
export function preparePath(d: Draft) {
  if (d.action === 'order') return 'manual/orders/prepare';
  if (d.action === 'close') return 'manual/positions/' + d.symbol + '/close/prepare';
  return 'manual/' + (d.action === 'cancel' ? 'orders' : 'triggers') + '/' + d.id + '/cancel/prepare';
}
export function signInText(message: string, owner: string, host: string) {
  const lines = message.split('\n');
  return (
    lines.length === 11 &&
    lines[0] === host + ' wants you to sign in with your Solana account:' &&
    lines[1] === owner &&
    lines[2] === '' &&
    lines[3] === 'Sign in to 4lpha SOL. This message authorizes no transactions.' &&
    lines[4] === '' &&
    lines[5] === 'URI: https://' + host &&
    lines[6] === 'Version: 1' &&
    lines[7] === 'Chain ID: mainnet' &&
    /^Nonce: [0-9a-f]{32}$/.test(lines[8]!) &&
    /^Issued At: [0-9TZ:.-]+$/.test(lines[9]!) &&
    /^Expiration Time: [0-9TZ:.-]+$/.test(lines[10]!) &&
    Date.parse(lines[10]!.slice(17)) > Date.now()
  );
}
export async function walletLogin(account: UiWalletAccount, current: () => boolean) {
  const { message } = await api<{ message: string }>('auth/nonce', { wallet: account.address });
  if (!current() || !signInText(message, account.address, location.host))
    throw new Error('Wallet sign-in message did not match this site.');
  const signature = await signWalletText(account, message, current);
  await api('auth/verify', { wallet: account.address, message, signature });
}
async function signWalletText(account: UiWalletAccount, message: string, current: () => boolean) {
  if (!current()) throw new Error('Wallet or request changed.');
  const feature = getWalletAccountFeature(account, 'solana:signMessage') as {
    signMessage: (v: unknown) => Promise<{ signature: Uint8Array; signedMessage: Uint8Array }[]>;
  };
  const bytes = new TextEncoder().encode(message);
  const [result] = await feature.signMessage({
    account: getWalletAccountForUiWalletAccount(account),
    message: bytes,
  });
  if (!current() || !result || !equalBytes(bytes, result.signedMessage))
    throw new Error('Wallet message changed.');
  return getBase58Decoder().decode(result.signature);
}
type SetupResult = { status: 'ready' | 'opening' };
type SetupChallenge =
  SetupResult | { status: 'signature_required'; nonce: string; expiresAt: string; message: string };
export async function requestSetup(account: UiWalletAccount, current: () => boolean): Promise<SetupResult> {
  const challenge = await api<SetupChallenge>('manual/funding/challenge', {});
  if (!current()) throw new Error('Wallet or request changed.');
  if (challenge.status === 'ready' || challenge.status === 'opening') return { status: challenge.status };
  if (challenge.status !== 'signature_required' || !account.chains.includes('solana:mainnet'))
    throw new Error('Invalid setup request.');
  const { nonce, expiresAt, message } = challenge;
  const expires = Date.parse(expiresAt);
  const expected = [
    'Setup Phoenix Account',
    'I authorize 4lpha to open my Phoenix account only. 4lpha pays the setup fee.',
    'Wallet: ' + account.address,
    'Site: https://' + location.host,
    'Network: Solana mainnet',
    'Nonce: ' + nonce,
    'Expires: ' + expiresAt,
  ].join('\n');
  if (
    message !== expected ||
    !/^[0-9a-f]{32}$/.test(nonce) ||
    !Number.isFinite(expires) ||
    new Date(expires).toISOString() !== expiresAt ||
    expires <= Date.now() ||
    expires > Date.now() + 6 * 60_000
  )
    throw new Error('Setup request did not match this wallet and site.');
  const signature = await signWalletText(account, message, () => current() && Date.now() < expires);
  return api<SetupResult>('manual/funding/open', { nonce, expiresAt, signature });
}
export function equalBytes(a: ArrayLike<number>, b: ArrayLike<number>) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
export async function signReviewed(account: UiWalletAccount, p: Prepared, q: Quote, current: () => boolean) {
  return signChecked(account, p, { ticket: q.ticket, trigger: q.trigger, slot: p.slot }, current, undefined,
    p.walletAssertions === true && q.walletAssertions === true);
}
export type DepositPrepared = Omit<Prepared, 'slot'> & {
  kind: 'manual_deposit';
  walletAssertions?: boolean;
  owner: string;
  amountMicro: string;
};
export type WithdrawPrepared = Omit<DepositPrepared, 'kind'> & { kind: 'manual_withdraw'; feeMicro: string };
export function signWithdrawal(account: UiWalletAccount, p: WithdrawPrepared, amountMicro: string, feeMicro: string,
  current: () => boolean, feeShown: boolean, onWalletRequest: () => void) {
  if (p.kind !== 'manual_withdraw' || p.owner !== account.address || p.amountMicro !== amountMicro || p.feeMicro !== feeMicro)
    throw Error('Withdrawal review changed.');
  return signChecked(account, p, { kind: 'withdraw', amountMicro, feeMicro }, current, onWalletRequest, p.walletAssertions === true && feeShown);
}
export function signDeposit(
  account: UiWalletAccount,
  p: DepositPrepared,
  amountMicro: string,
  current: () => boolean,
  onWalletRequest?: () => void,
) {
  if (p.kind !== 'manual_deposit' || p.owner !== account.address || p.amountMicro !== amountMicro)
    throw new Error('Deposit review changed.');
  return signChecked(account, p, { kind: 'deposit', amountMicro }, current, onWalletRequest, p.walletAssertions === true);
}
async function signChecked(
  account: UiWalletAccount,
  p: Omit<Prepared, 'slot'>,
  intent: Record<string, unknown>,
  current: () => boolean,
  onWalletRequest?: () => void,
  walletAssertions = false,
) {
  const tx = p.transactions[0];
  if (p.transactions.length !== 1 || !tx || tx.id !== 'manual-1') throw new Error('Unexpected order transaction.');
  const deadline = Date.parse(p.expiresAt);
  const checkRequest = () => {
    if (!current()) throw new Error('The wallet or request changed. Nothing was sent.');
    if (!Number.isFinite(deadline) || Date.now() >= deadline)
      throw new Error('The signing request expired. Nothing was sent.');
  };
  checkRequest();
  const verified = await api<boolean>('/api/manual/check', {
    owner: account.address,
    ...intent,
    wire: tx.base64,
  }, AbortSignal.timeout(Math.min(30000, Math.max(1, deadline - Date.now()))));
  if (verified !== true) throw Error('Independent verification did not pass. Nothing was signed.');
  checkRequest();
  if (!account.chains.includes('solana:mainnet')) throw new Error('Select Solana mainnet in your wallet.');
  const bytes = Uint8Array.from(atob(tx.base64), (c) => c.charCodeAt(0));
  const original = getTransactionDecoder().decode(bytes);
  const feature = getWalletAccountFeature(account, 'solana:signTransaction') as {
    signTransaction: (v: unknown) => Promise<{ signedTransaction: Uint8Array }[]>;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const walletTimeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The signing request expired before the wallet returned a signature.')), deadline - Date.now());
  });
  onWalletRequest?.();
  let result;
  try {
    const signed = await Promise.race([feature.signTransaction({
      account: getWalletAccountForUiWalletAccount(account),
      transaction: bytes.slice(),
      chain: 'solana:mainnet',
    }), walletTimeout]);
    [result] = signed;
  } finally {
    clearTimeout(timer);
  }
  checkRequest();
  if (!result?.signedTransaction?.length) throw new Error('The wallet returned no signed transaction.');
  const signedBytes = Uint8Array.from(result.signedTransaction);
  const decoded = getTransactionDecoder().decode(signedBytes);
  if (!equalBytes(original.messageBytes, decoded.messageBytes)) {
    // Deposits and orders: a wallet change continues only after a second independent check of its unsigned copy.
    try {
      if (!walletAssertions || Object.keys(decoded.signatures).length !== 1 || !decoded.signatures[address(account.address)] ||
          !equalBytes(getTransactionEncoder().encode(decoded), signedBytes)) throw new Error();
      const unsigned = getTransactionEncoder().encode({ ...decoded, signatures: { [address(account.address)]: null } });
      const ok = await api<boolean>('/api/manual/check', { ...intent, owner: account.address, reviewedWire: tx.base64,
        wire: b64(Uint8Array.from(unsigned)) }, AbortSignal.timeout(Math.min(20000, Math.max(1, deadline - Date.now()))));
      if (ok !== true) throw new Error();
    } catch {
      if (intent.kind === 'withdraw') throw Error('The wallet changed the withdrawal outside the reviewed checks. Nothing was sent.');
      if (intent.kind !== 'deposit')
        throw new WalletChangedOrder(p.operationId, account.address, intent.ticket ?? null, original.messageBytes, decoded.messageBytes);
      await rememberRefusedDeposit(p.operationId, account.address, Uint8Array.from(decoded.messageBytes));
      throw new DepositMessageMismatch(p.operationId, original.messageBytes, decoded.messageBytes);
    }
    checkRequest();
  }
  const sig = decoded.signatures[account.address as keyof typeof decoded.signatures];
  if (
    !sig ||
    !equalBytes(
      getAddressEncoder().encode(account.address as Parameters<ReturnType<typeof getAddressEncoder>['encode']>[0]),
      account.publicKey,
    )
  )
    throw new Error('Wallet signature unavailable.');
  return { wire: b64(signedBytes), signature: getBase58Decoder().decode(sig) };
}
export function usdc(micro: string) {
  const n = BigInt(micro);
  const sign = n < 0n ? '-' : '',
    a = n < 0n ? -n : n;
  const fraction = (a % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '').padEnd(2, '0');
  return sign + (a / 1_000_000n).toString() + '.' + fraction;
}

/** Balance display only. Deposits, reviews and signing keep all six decimals. */
export function accountUsdc(micro: string) {
  const n = BigInt(micro);
  const cents = ((n < 0n ? -n : n) + 5_000n) / 10_000n;
  return (n < 0n && cents > 0n ? '-' : '') + cents / 100n + '.' + String(cents % 100n).padStart(2, '0');
}
