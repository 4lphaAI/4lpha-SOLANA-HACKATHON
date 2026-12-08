// The browser's check of a prepared owner transaction, before anything is sent to the wallet. It runs without the
// Rise SDK: the full derivation check (every account derived, every byte encoded) runs on the web server
// (/api/agent/check, lib/agent/verify.ts). Here: the bytes the plane returned are the bytes it described, the fee payer
// and only signer are the owner, every program is in the pinned list, and the effects match what the user reviewed
// (the trading permission goes to the agent key shown, swaps stay off for Grid, the deposit never exceeds the amount,
// a withdrawal or revoke gives the permission back to the owner).
import { getTransactionDecoder } from '@solana/kit';
import {
  COMPUTE_BUDGET_PROGRAM, decodeOwnerMessage, DISCRIMINATORS, EMBER_PROGRAM, fail, OWNER_PROGRAMS, PHOENIX_PROGRAM, readComputeBudget,
  sameBytes, TOKEN_PROGRAM, type ResolvedIx,
} from './message';
import { checkSwapPrepared } from './swap';
import type { OwnerReview, PreparedOperation } from './types';

export const TX_ID = { deploy: 'start-1', withdraw: 'withdraw-1', revoke: 'revoke-1', swap_in: 'swap_in-1', swap_out: 'swap_out-1' } as const;

export function fromBase64(s: string): Uint8Array {
  if (typeof s !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return fail('not base64');
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return btoa(s);
}

const startsWith = (data: Uint8Array, prefix: Uint8Array) => data.length >= prefix.length && sameBytes(data.subarray(0, prefix.length), prefix);
const u64At = (data: Uint8Array, offset: number) => {
  if (data.length < offset + 8) return fail('short instruction data');
  return new DataView(data.buffer, data.byteOffset + offset, 8).getBigUint64(0, true);
};
const isPhoenix = (ix: ResolvedIx, disc: Uint8Array) => ix.programAddress === PHOENIX_PROGRAM && startsWith(ix.data, disc);
const micro = (s: string | undefined, label: string) => (typeof s === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(s) ? BigInt(s) : fail(label));

export interface CheckedPrepared {
  readonly txId: string;
  readonly messageBytes: Uint8Array;
  readonly depositMicro: bigint;
  readonly withdrawMicro: bigint;
  readonly newPositionAuthority: string;
  readonly unitLimit: number;
  readonly unitPrice: bigint;
}

/** Throws OwnerCheckError (from message.ts) unless the prepared transaction is what the user reviewed. */
export function checkPrepared(p: PreparedOperation, review: OwnerReview & { readonly swapsEnabled?: boolean }): CheckedPrepared {
  // Owner-signed swaps (Arbitrage) have their own check: lookup tables, Phoenix's swap layout, the reviewed amounts.
  if (review.kind === 'swap_in' || review.kind === 'swap_out') return checkSwapPrepared(p, review);
  const owner = review.owner;
  const txId = TX_ID[review.kind];
  if (p.kind !== review.kind) fail('operation kind differs');
  const tx0 = p.transactions[0];
  if (p.transactions.length !== 1 || !tx0 || tx0.id !== txId) fail('unexpected transaction list');
  if (!Number.isFinite(Date.parse(p.expiresAt))) fail('missing expiry');
  let tx;
  try {
    tx = getTransactionDecoder().decode(fromBase64(tx0!.base64));
  } catch {
    return fail('undecodable transaction');
  }
  if (Object.values(tx.signatures).some(Boolean)) fail('the transaction is already signed');
  const messageBytes = new Uint8Array(tx.messageBytes);
  if (!sameBytes(messageBytes, fromBase64(p.expected.messageBase64))) fail('the transaction differs from the reviewed message');
  const m = decodeOwnerMessage(messageBytes);
  if (m.feePayer !== owner || p.expected.feePayer !== owner) fail('the fee payer must be your wallet');
  if (m.signers.length !== 1 || m.signers[0] !== owner || p.expected.signers.length !== 1 || p.expected.signers[0] !== owner) fail('your wallet must be the only signer');
  for (const ix of m.instructions) if (!OWNER_PROGRAMS.includes(ix.programAddress)) fail('unexpected program ' + ix.programAddress);
  const budget = readComputeBudget(m.instructions);
  const template = p.expected.instructions[txId];
  if (!template || template.length !== m.instructions.length) fail('instruction count differs from the description');
  m.instructions.forEach((ix, i) => {
    const want = template![i]!;
    if (want.programId !== ix.programAddress) fail(`instruction ${i} program differs from the description`);
    if (!sameBytes(fromBase64(want.dataBase64), ix.data)) fail(`instruction ${i} data differs from the description`);
    if (want.accounts.length !== ix.accounts.length) fail(`instruction ${i} accounts differ from the description`);
    want.accounts.forEach((a, j) => {
      const got = ix.accounts[j]!;
      if (a.address !== got.address || a.signer !== got.signer || a.writable !== got.writable) fail(`instruction ${i} account ${j} differs from the description`);
    });
  });
  // The last instruction hands the trading permission to its target; nothing else may change it.
  const body = m.instructions.slice(2);
  const delegates = body.filter((ix) => isPhoenix(ix, DISCRIMINATORS.delegateTrader));
  const last = body[body.length - 1];
  if (delegates.length !== 1 || !last || !isPhoenix(last, DISCRIMINATORS.delegateTrader) || last.data.length !== 8) fail('expected one permission change, last');
  const newPositionAuthority = last!.accounts[last!.accounts.length - 1]?.address ?? fail('permission target missing');
  if (body.some((ix) => ix.programAddress === COMPUTE_BUDGET_PROGRAM)) fail('extra compute budget instruction');
  const deposits = body.filter((ix) => isPhoenix(ix, DISCRIMINATORS.depositFunds));
  const emberIn = body.filter((ix) => ix.programAddress === EMBER_PROGRAM && startsWith(ix.data, DISCRIMINATORS.emberDeposit));
  const withdraws = body.filter((ix) => isPhoenix(ix, DISCRIMINATORS.withdrawFunds));
  const emberOut = body.filter((ix) => ix.programAddress === EMBER_PROGRAM && startsWith(ix.data, DISCRIMINATORS.emberWithdraw));
  const approvals = body.filter((ix) => ix.programAddress === TOKEN_PROGRAM);
  let depositMicro = 0n;
  let withdrawMicro = 0n;
  if (review.kind === 'deploy') {
    if (newPositionAuthority !== p.agentKey || p.agentKey === owner || p.expected.positionAuthority !== p.agentKey) fail('the permission must go to the agent key shown');
    if (withdraws.length || emberOut.length || approvals.length) fail('a start must not withdraw');
    const prefs = body.filter((ix) => isPhoenix(ix, DISCRIMINATORS.updateTraderPreferenceBits));
    const wantSwaps = review.swapsEnabled ?? false;
    if (prefs.length !== 1 || prefs[0]!.data.length !== 14 || prefs[0]!.data[13] !== (wantSwaps ? 1 : 0) || p.expected.swapsEnabled !== wantSwaps) {
      fail(wantSwaps ? 'collateral swaps must be on' : 'collateral swaps must stay off for Grid');
    }
    const expectedDeposit = micro(p.expected.depositMicro ?? '0', 'deposit amount');
    if (deposits.length > 1 || emberIn.length !== deposits.length) fail('unexpected deposit shape');
    depositMicro = deposits.length ? u64At(deposits[0]!.data, 8) : 0n;
    if (deposits.length && u64At(emberIn[0]!.data, 8) !== depositMicro) fail('deposit legs differ');
    if (depositMicro !== expectedDeposit) fail('deposit differs from the description');
    if (depositMicro > micro(review.amountMicro, 'amount')) fail('the deposit is larger than your amount');
  } else {
    if (newPositionAuthority !== owner || p.expected.positionAuthority !== owner) fail('the permission must return to your wallet');
    if (deposits.length || emberIn.length) fail('this transaction must not deposit');
    if (!('agentKey' in review) || p.agentKey !== review.agentKey) fail('this is not your current agent');
    if (review.kind === 'revoke') {
      if (body.length !== 1) fail('a revoke changes the permission only');
    } else {
      if (withdraws.length !== 1 || emberOut.length !== 1 || approvals.length !== 1) fail('unexpected withdrawal shape');
      withdrawMicro = u64At(withdraws[0]!.data, 8);
      if (withdrawMicro <= 0n || withdrawMicro !== micro(p.expected.withdrawMicro, 'withdraw amount')) fail('withdrawal differs from the description');
      if (u64At(approvals[0]!.data, 1) !== withdrawMicro) fail('withdrawal legs differ');
    }
  }
  return { txId, messageBytes, depositMicro, withdrawMicro, newPositionAuthority, unitLimit: budget.unitLimit, unitPrice: budget.unitPrice };
}
