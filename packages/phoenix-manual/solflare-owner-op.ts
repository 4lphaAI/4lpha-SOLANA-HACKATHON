import { address, getAddressEncoder, type ReadonlyUint8Array } from '@solana/kit';
import { getAssociatedTokenAccountAddress, USDC_MINT_ADDRESS, type MintAddress } from '@ellipsis-labs/rise';
import { decodeDepositWire } from './solflare-deposit.ts';
import { checkWalletGuards } from './wallet-guards.ts';

// The agent path's owner actions (deploy start-1, withdraw-1, revoke-1) as Solflare returns them. Solflare signs a
// recompiled message with Lighthouse assertions added at the end: one on the owner's SOL balance, and around token
// movements also one on each of the owner's Phoenix and USDC token accounts, plus 20,000 compute units per assertion
// (orders: one assertion and +20,000; deposits: three and +60,000; operator captures in test/fixtures/phoenix).
// An assertion can only make the transaction fail; nothing else may change. Server and the independent web check
// share this grammar. Built at the operator's request without the full-chain process (CLAUDE.md ruling 12).
const lighthouse = address('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95');
const computeBudget = address('ComputeBudget111111111111111111111111111111');
const phoenixMint = address('PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A') as MintAddress;
/** Compute units Solflare adds per assertion. */
export const OWNER_OP_GUARD_UNITS = 20_000;
/** The unit price every owner action uses (src/venue/phoenix/owner-ops/build.ts). */
const UNIT_PRICE = 100_000n;

function invalid(): never { throw new Error('Unsupported wallet transaction.'); }
const same = (a: ArrayLike<number>, b: ArrayLike<number>) => a.length === b.length && Array.from(a).every((v, i) => v === b[i]);
const hex = (b: ArrayLike<number>) => Buffer.from(Array.from(b)).toString('hex');

/** Strict decoder for an owner-only, static v0 message (the deposit decoder is not deposit-specific). */
export function decodeOwnerOpWire(wire: string, owner: string, signed: boolean) {
  try { return decodeDepositWire(wire, owner, signed); } catch { return invalid(); }
}
type Decoded = ReturnType<typeof decodeOwnerOpWire>;

/** The SOL balance floor on the owner's wallet: fixed bytes around the u64 floor (bytes 4 to 11). */
function checkSolGuard(data: ReadonlyUint8Array) {
  if (data.length !== 26 || hex(data.slice(0, 4)) !== '06050300' || hex(data.slice(12)) !== '0403000001000000000000000000') invalid();
}
/** The owner check on one of the owner's token accounts: fixed bytes, the owner key and the u64 floor. */
function checkTokenGuard(data: ReadonlyUint8Array, ownerBytes: ReadonlyUint8Array) {
  if (data.length !== 64 || hex(data.slice(0, 5)) !== '0a05060802' || hex(data.slice(13, 28)) !== '040300000600000000000000000001' ||
      !same(data.slice(28, 60), ownerBytes) || hex(data.slice(60)) !== '00070000') invalid();
}

/**
 * Matches a wallet-returned owner action against the plane-built baseline (never one a client supplies): Solflare's
 * exact shape below, or the wallet-neutral guard grammar (Phantom, docs/specs/phantom-wallet-guards.md). Returns the
 * number of assertions added. Throws on anything else.
 */
export async function checkOwnerOpVariant(original: Decoded, actual: Decoded, owner: string): Promise<number> {
  try { return await checkSolflareOwnerOp(original, actual, owner); } catch { /* not Solflare's shape */ }
  try { return checkWalletGuards(original.m, actual.m, owner); } catch { return invalid(); }
}

async function checkSolflareOwnerOp(original: Decoded, actual: Decoded, owner: string): Promise<number> {
  const a = original.m, b = actual.m;
  const added = b.instructions.length - a.instructions.length;
  if (a.staticAccounts[0] !== owner || b.staticAccounts[0] !== owner || a.lifetimeToken !== b.lifetimeToken ||
      a.staticAccounts.includes(lighthouse) || a.instructions.length < 2 || added < 1 || added > 3) invalid();
  const payer = address(owner);
  const tokenTargets: string[] = [await getAssociatedTokenAccountAddress(payer, phoenixMint),
    await getAssociatedTokenAccountAddress(payer, USDC_MINT_ADDRESS as MintAddress)];
  // Keys: every original key keeps its signer and writable class; the only new keys are Lighthouse and the guarded
  // token accounts, read-only and unsigned.
  const writableEnd = (m: typeof a) => m.staticAccounts.length - m.header.numReadonlyNonSignerAccounts;
  const signers = (m: typeof a) => m.header.numSignerAccounts;
  if (signers(b) !== signers(a) || b.header.numReadonlySignerAccounts !== a.header.numReadonlySignerAccounts) invalid();
  for (const [i, key] of a.staticAccounts.entries()) {
    const j = b.staticAccounts.indexOf(key);
    if (j < 0 || (i < signers(a)) !== (j < signers(b)) || (i < writableEnd(a)) !== (j < writableEnd(b))) invalid();
  }
  const newKeys = b.staticAccounts.filter((k) => !a.staticAccounts.includes(k));
  if (!newKeys.includes(lighthouse) || newKeys.some((k) => k !== lighthouse && !tokenTargets.includes(k)) ||
      b.staticAccounts.length !== a.staticAccounts.length + newKeys.length ||
      b.header.numReadonlyNonSignerAccounts !== a.header.numReadonlyNonSignerAccounts + newKeys.length ||
      newKeys.some((k) => b.staticAccounts.indexOf(k) < writableEnd(b))) invalid();
  // Instructions: the same programs, accounts and data, except the compute unit limit (+20,000 per assertion).
  const key = (m: typeof a, n: number) => m.staticAccounts[n] ?? invalid();
  for (const [i, before] of a.instructions.entries()) {
    const after = b.instructions[i]!;
    const keys = (before.accountIndices ?? []).map((n) => key(a, n)), returned = (after.accountIndices ?? []).map((n) => key(b, n));
    if (key(a, before.programAddressIndex) !== key(b, after.programAddressIndex) || keys.length !== returned.length ||
        keys.some((k, j) => k !== returned[j])) invalid();
    const old = Buffer.from(before.data ?? []), next = Buffer.from(after.data ?? []);
    if (i === 0) {
      if (key(a, before.programAddressIndex) !== computeBudget || keys.length || old.length !== 5 || old[0] !== 2 ||
          next.length !== 5 || next[0] !== 2 || next.readUInt32LE(1) !== old.readUInt32LE(1) + OWNER_OP_GUARD_UNITS * added ||
          next.readUInt32LE(1) > 1_400_000) invalid();
      continue;
    }
    if (i === 1 && (key(a, before.programAddressIndex) !== computeBudget || keys.length || old.length !== 9 || old[0] !== 3 ||
        old.readBigUInt64LE(1) !== UNIT_PRICE)) invalid();
    if (!same(old, next)) invalid();
  }
  // Assertions: Lighthouse on exactly one guarded account each, each account at most once, the wallet always guarded.
  const ownerBytes = getAddressEncoder().encode(payer);
  const guarded = new Set<string>();
  for (const ix of b.instructions.slice(a.instructions.length)) {
    if (key(b, ix.programAddressIndex) !== lighthouse || ix.accountIndices?.length !== 1 || !ix.data) invalid();
    const target = key(b, ix.accountIndices[0]!);
    if (guarded.has(target)) invalid();
    guarded.add(target);
    if (target === payer) checkSolGuard(ix.data);
    else if (tokenTargets.includes(target)) checkTokenGuard(ix.data, ownerBytes);
    else invalid();
  }
  if (!guarded.has(payer)) invalid();
  return added;
}
