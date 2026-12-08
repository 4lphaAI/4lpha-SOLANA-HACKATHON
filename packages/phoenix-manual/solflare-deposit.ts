import {
  address, getAddressEncoder, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder,
  getTransactionDecoder, getTransactionEncoder, type ReadonlyUint8Array,
} from '@solana/kit';
import { getAssociatedTokenAccountAddress, USDC_MINT_ADDRESS, type MintAddress } from '@ellipsis-labs/rise';
import { checkWalletGuards } from './wallet-guards.ts';

const lighthouse = address('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95');
const computeBudget = address('ComputeBudget111111111111111111111111111111');
const phoenixMint = address('PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A') as MintAddress;
function invalid(): never { throw new Error('Unsupported wallet deposit message.'); }
const same = (a: ArrayLike<number>, b: ArrayLike<number>) => a.length === b.length && Array.from(a).every((v,i) => v === b[i]);
const hex = (b: ArrayLike<number>) => Buffer.from(Array.from(b)).toString('hex');

/** Server-side only. Check both envelopes before using their bytes for hashes, simulation or relay. */
export function decodeDepositWire(wire: string, owner: string, signed: boolean) {
  if (typeof wire !== 'string' || !wire.length || wire.length > 1644) return invalid();
  const raw = Buffer.from(wire, 'base64');
  if (raw.length > 1232 || raw.toString('base64') !== wire) return invalid();
  const tx = getTransactionDecoder().decode(raw);
  const m = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  if (m.version !== 0 || m.addressTableLookups?.length || m.header.numSignerAccounts !== 1 ||
      m.header.numReadonlySignerAccounts !== 0 || m.staticAccounts[0] !== owner ||
      m.header.numReadonlyNonSignerAccounts > m.staticAccounts.length - 1 ||
      new Set(m.staticAccounts).size !== m.staticAccounts.length || Object.keys(tx.signatures).length !== 1 ||
      Boolean(tx.signatures[address(owner)]) !== signed ||
      !same(getCompiledTransactionMessageEncoder().encode(m), tx.messageBytes) ||
      !same(getTransactionEncoder().encode(tx), raw)) return invalid();
  const used = new Set([0]);
  for (const ix of m.instructions) {
    for (const n of [ix.programAddressIndex, ...(ix.accountIndices ?? [])]) {
      if (n >= m.staticAccounts.length) return invalid();
      used.add(n);
    }
  }
  if (used.size !== m.staticAccounts.length) return invalid();
  return { tx, m, wire: Buffer.from(getTransactionEncoder().encode(tx)).toString('base64') };
}
type Decoded = ReturnType<typeof decodeDepositWire>;

function checkGuardData(data: ReadonlyUint8Array, index: number, ownerBytes: ReadonlyUint8Array) {
  // Pinned IDL 9590da87, operator fixture. The only variable bytes below encode the u64 balance floor.
  if (index === 0) {
    if (data.length !== 26 || hex(data.slice(0,4)) !== '06050300' ||
        hex(data.slice(12)) !== '0403000001000000000000000000') invalid();
  } else if (data.length !== 64 || hex(data.slice(0,5)) !== '0a05060802' ||
      hex(data.slice(13,28)) !== '040300000600000000000000000001' ||
      !same(data.slice(28,60), ownerBytes) || hex(data.slice(60)) !== '00070000') invalid();
}

/**
 * Match against a trusted deposit template, never a baseline supplied by a submitting client: Solflare's exact shape
 * below, or the wallet-neutral guard grammar (Phantom, docs/specs/phantom-wallet-guards.md).
 */
export async function checkDepositVariant(original: Decoded, actual: Decoded, owner: string) {
  try { await checkSolflareDeposit(original, actual, owner); return; } catch { /* not Solflare's shape */ }
  try { checkWalletGuards(original.m, actual.m, owner); } catch { invalid(); }
}

async function checkSolflareDeposit(original: Decoded, actual: Decoded, owner: string) {
  const a = original.m, b = actual.m;
  if (a.staticAccounts[0] !== owner || b.staticAccounts[0] !== owner || a.lifetimeToken !== b.lifetimeToken ||
      a.staticAccounts.includes(lighthouse) || b.staticAccounts.length !== a.staticAccounts.length + 1 ||
      b.instructions.length !== a.instructions.length + 3) invalid();
  const writableEnd = (m: typeof a) => m.staticAccounts.length - m.header.numReadonlyNonSignerAccounts;
  for (const [i,key] of a.staticAccounts.entries()) {
    const j = b.staticAccounts.indexOf(key);
    if (j < 0 || (i < writableEnd(a)) !== (j < writableEnd(b))) invalid();
  }
  if (b.staticAccounts.indexOf(lighthouse) < writableEnd(b)) invalid();
  for (const [i, before] of a.instructions.entries()) {
    const after = b.instructions[i]!;
    const keys = before.accountIndices ?? [], returned = after.accountIndices ?? [];
    if (a.staticAccounts[before.programAddressIndex] !== b.staticAccounts[after.programAddressIndex] ||
        keys.length !== returned.length || keys.some((n,j) => a.staticAccounts[n] !== b.staticAccounts[returned[j]!])) invalid();
    const old = Buffer.from(before.data ?? []), next = Buffer.from(after.data ?? []);
    if (i === 0) {
      if (a.staticAccounts[before.programAddressIndex] !== computeBudget || keys.length ||
          old.length !== 5 || old[0] !== 2 || next.length !== 5 || next[0] !== 2 ||
          next.readUInt32LE(1) !== old.readUInt32LE(1) + 60_000 || next.readUInt32LE(1) > 1_400_000) invalid();
    } else {
      if (i === 1 && (a.staticAccounts[before.programAddressIndex] !== computeBudget || keys.length ||
        old.length !== 9 || old[0] !== 3 || old.readBigUInt64LE(1) !== 100_000n)) invalid();
      if (!same(old, next)) invalid();
    }
  }
  const payer = address(owner);
  const targets = [payer, await getAssociatedTokenAccountAddress(payer, phoenixMint),
    await getAssociatedTokenAccountAddress(payer, USDC_MINT_ADDRESS as MintAddress)];
  const ownerBytes = getAddressEncoder().encode(payer);
  for (const [i,ix] of b.instructions.slice(a.instructions.length).entries()) {
    if (b.staticAccounts[ix.programAddressIndex] !== lighthouse || ix.accountIndices?.length !== 1 ||
        b.staticAccounts[ix.accountIndices[0]!] !== targets[i] || !ix.data) return invalid();
    checkGuardData(ix.data, i, ownerBytes);
  }
}
