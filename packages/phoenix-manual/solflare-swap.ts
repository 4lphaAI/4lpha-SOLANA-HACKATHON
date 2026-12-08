import { getAddressEncoder, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder, getTransactionDecoder, getTransactionEncoder, type ReadonlyUint8Array, address } from '@solana/kit';
import { getAssociatedTokenAccountAddress, type MintAddress } from '@ellipsis-labs/rise';
import { checkWalletGuards } from './wallet-guards.ts';

// Owner-signed collateral swaps (Arbitrage) as Solflare returns them. As for the agent path's owner actions
// (solflare-owner-op.ts, ruling 12) Solflare signs a recompiled message with Lighthouse assertions added at the end: one
// on the owner's SOL balance, and around token movements also one on each of the owner's token accounts it saw move,
// plus 20,000 compute units per assertion. A swap reads most accounts from address lookup tables, and Solflare's
// recompile moves some of them into the static keys and reorders the keys (seen live on 2026-12-06). So the comparison
// works on resolved addresses: every account of either message is resolved through the plane-built swap's own lookup
// tables (contents from the plane's prepare or the web's RPC, never from the wallet), and every account keeps its
// address, signer and writable flags. An assertion can only make the transaction fail; nothing else may change.
// Server and the independent web check share this grammar. Built at the operator's request without the full-chain
// process (Arbitrage, 2026-12-06).
const LIGHTHOUSE = 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95';
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';
/** Compute units Solflare adds per assertion. */
export const SWAP_GUARD_UNITS = 20_000;
const MAX_UNITS = 1_400_000;
/** The owner's token accounts a guard may sit on: USDC, PhUSD, wrapped SOL and the market's spot asset. */
const BASE_MINTS = ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A', 'So11111111111111111111111111111111111111112'];

/** Lookup table contents by table address, in index order. */
export type SwapLookupTables = Readonly<Record<string, readonly string[]>>;

export class SwapVariantError extends Error {
  override readonly name = 'SwapVariantError';
}
function invalid(detail: string): never { throw new SwapVariantError('Unsupported wallet swap: ' + detail); }
const same = (a: ArrayLike<number>, b: ArrayLike<number>) => a.length === b.length && Array.from(a).every((v, i) => v === b[i]);
const hex = (b: ArrayLike<number>) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const u32 = (b: ReadonlyUint8Array, at: number) => new DataView(b.buffer, b.byteOffset + at, 4).getUint32(0, true);

type Compiled = ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>['decode']>;
type Lookup = { readonly lookupTableAddress: string; readonly writableIndexes: readonly number[]; readonly readonlyIndexes: readonly number[] };
type Account = { readonly address: string; readonly signer: boolean; readonly writable: boolean };
type Ix = { readonly programAddressIndex: number; readonly accountIndices?: readonly number[]; readonly data?: ReadonlyUint8Array };

/**
 * A strict decode of an owner-signed swap wire: at most 1,232 bytes, canonical encodings, v0, unique static keys, the
 * owner the fee payer and only signer; signed or not. Check both envelopes before using their bytes.
 */
export function decodeSwapWire(wire: string, owner: string, signed: boolean) {
  if (typeof wire !== 'string' || !wire.length || wire.length > 1644) return invalid('size');
  let raw: Uint8Array, tx, m: Compiled;
  try {
    raw = base64Bytes(wire);
    tx = getTransactionDecoder().decode(raw);
    m = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  } catch {
    return invalid('format');
  }
  if (raw.length > 1232 || !same(getTransactionEncoder().encode(tx), raw) || !same(getCompiledTransactionMessageEncoder().encode(m), tx.messageBytes)) invalid('encoding');
  if (m.version !== 0 || m.header.numSignerAccounts !== 1 || m.header.numReadonlySignerAccounts !== 0 || String(m.staticAccounts[0]) !== owner ||
      new Set(m.staticAccounts.map(String)).size !== m.staticAccounts.length) invalid('signer');
  const keys = Object.keys(tx.signatures);
  const sig = tx.signatures[owner as keyof typeof tx.signatures];
  if (keys.length !== 1 || keys[0] !== owner || (signed ? !sig : !!sig)) invalid('signature');
  return { tx, m, wire, messageBytes: new Uint8Array(tx.messageBytes) };
}

function base64Bytes(s: string): Uint8Array {
  if (typeof s !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return invalid('base64');
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function lookupsOf(m: Compiled): Lookup[] {
  const l = 'addressTableLookups' in m && Array.isArray(m.addressTableLookups) ? m.addressTableLookups : [];
  return l.map((x) => ({ lookupTableAddress: String(x.lookupTableAddress), writableIndexes: [...x.writableIndexes], readonlyIndexes: [...x.readonlyIndexes] }));
}

/** The lookup table addresses a swap message reads (to fetch their contents). */
export function swapLookupAddresses(messageBytes: Uint8Array): string[] {
  try {
    return lookupsOf(getCompiledTransactionMessageDecoder().decode(messageBytes)).map((t) => t.lookupTableAddress);
  } catch {
    return invalid('format');
  }
}

/** Every account in message order (static keys, then each table's writable entries, then each table's readonly ones), resolved. */
function resolve(m: Compiled, tables: SwapLookupTables, allowed: ReadonlySet<string>): Account[] {
  const h = m.header, n = m.staticAccounts.length;
  const signers = h.numSignerAccounts, writableSigners = signers - h.numReadonlySignerAccounts, writableEnd = n - h.numReadonlyNonSignerAccounts;
  if (writableSigners < 0 || writableEnd < signers) invalid('header');
  const out: Account[] = m.staticAccounts.map((k, i) => ({ address: String(k), signer: i < signers, writable: i < signers ? i < writableSigners : i < writableEnd }));
  const lookups = lookupsOf(m);
  if (new Set(lookups.map((t) => t.lookupTableAddress)).size !== lookups.length) invalid('lookup tables');
  const entry = (t: Lookup, i: number) => {
    const contents = allowed.has(t.lookupTableAddress) ? tables[t.lookupTableAddress] : undefined;
    const a = contents?.[i];
    if (typeof a !== 'string') invalid('lookup table ' + t.lookupTableAddress);
    return a;
  };
  for (const t of lookups) for (const i of t.writableIndexes) out.push({ address: entry(t, i), signer: false, writable: true });
  for (const t of lookups) for (const i of t.readonlyIndexes) out.push({ address: entry(t, i), signer: false, writable: false });
  if (new Set(out.map((a) => a.address)).size !== out.length) invalid('duplicate account');
  return out;
}

/** The SOL balance floor on the owner's wallet: fixed bytes around the u64 floor (bytes 4 to 11). */
function checkSolGuard(data: ReadonlyUint8Array) {
  if (data.length !== 26 || hex(data.slice(0, 4)) !== '06050300' || hex(data.slice(12)) !== '0403000001000000000000000000') invalid('SOL guard');
}
/** The owner check on one of the owner's token accounts: fixed bytes, the owner key and the u64 floor. */
function checkTokenGuard(data: ReadonlyUint8Array, ownerBytes: ReadonlyUint8Array) {
  if (data.length !== 64 || hex(data.slice(0, 5)) !== '0a05060802' || hex(data.slice(13, 28)) !== '040300000600000000000000000001' ||
      !same(data.slice(28, 60), ownerBytes) || hex(data.slice(60)) !== '00070000') invalid('token guard');
}

/**
 * Matches a wallet-returned swap message against the plane-built one (never one a client supplies). `assetMint` is the
 * market's spot mint, or null for SOL. `tables` holds the contents of the plane-built swap's lookup tables; the wallet's
 * message may read only those tables. Returns the number of assertions added. Throws SwapVariantError on anything else.
 * Solflare's exact shape below, or the wallet-neutral guard grammar (Phantom, docs/specs/phantom-wallet-guards.md).
 */
export async function checkSwapVariant(original: Uint8Array, actual: Uint8Array, owner: string, assetMint: string | null, tables: SwapLookupTables): Promise<number> {
  try {
    return await checkSolflareSwap(original, actual, owner, assetMint, tables);
  } catch (solflare) {
    // Not Solflare's shape: the refusal names Solflare's reason unless the neutral grammar accepts the message.
    try {
      const decoder = getCompiledTransactionMessageDecoder();
      return checkWalletGuards(decoder.decode(original), decoder.decode(actual), owner, tables);
    } catch {
      throw solflare;
    }
  }
}

async function checkSolflareSwap(original: Uint8Array, actual: Uint8Array, owner: string, assetMint: string | null, tables: SwapLookupTables): Promise<number> {
  let a: Compiled, b: Compiled;
  try {
    a = getCompiledTransactionMessageDecoder().decode(original);
    b = getCompiledTransactionMessageDecoder().decode(actual);
  } catch {
    return invalid('format');
  }
  if (a.version !== 0 || b.version !== 0) invalid('version');
  if (String(a.staticAccounts[0]) !== owner || String(b.staticAccounts[0]) !== owner) invalid('fee payer');
  if (a.lifetimeToken !== b.lifetimeToken) invalid('blockhash');
  if (a.header.numSignerAccounts !== 1 || b.header.numSignerAccounts !== 1 || a.header.numReadonlySignerAccounts !== 0 || b.header.numReadonlySignerAccounts !== 0) invalid('signers');
  // Both messages resolve through the plane-built swap's own tables only.
  const allowed = new Set(lookupsOf(a).map((t) => t.lookupTableAddress));
  const ra = resolve(a, tables, allowed), rb = resolve(b, tables, allowed);
  if (ra.some((x) => x.address === LIGHTHOUSE)) invalid('baseline');
  // Accounts: every original account keeps its signer and writable flags; the only new accounts are Lighthouse and the
  // owner's guarded token accounts, read-only and unsigned.
  const byAddress = new Map(rb.map((x) => [x.address, x]));
  for (const x of ra) {
    const y = byAddress.get(x.address);
    if (!y || y.signer !== x.signer || y.writable !== x.writable) invalid('account flags');
  }
  const payer = address(owner);
  const mints = [...BASE_MINTS, ...(assetMint ? [assetMint] : [])];
  const tokenTargets = await Promise.all(mints.map(async (mint) => String(await getAssociatedTokenAccountAddress(payer, mint as MintAddress))));
  const known = new Set(ra.map((x) => x.address));
  const added = rb.filter((x) => !known.has(x.address));
  if (!added.some((x) => x.address === LIGHTHOUSE) || added.some((x) => (x.address !== LIGHTHOUSE && !tokenTargets.includes(x.address)) || x.signer || x.writable)) invalid('new keys');
  // Instructions: the same programs, accounts (by address) and data, except the compute unit limit.
  const ia = a.instructions as readonly Ix[], ib = b.instructions as readonly Ix[];
  const extra = ib.length - ia.length;
  if (extra < 1 || extra > 1 + tokenTargets.length || ia.length < 3) invalid('instruction count');
  const at = (list: Account[], n: number) => list[n]?.address ?? invalid('account index');
  for (const [i, before] of ia.entries()) {
    const after = ib[i]!;
    const prog = at(ra, before.programAddressIndex);
    const keysA = (before.accountIndices ?? []).map((n) => at(ra, n)), keysB = (after.accountIndices ?? []).map((n) => at(rb, n));
    if (prog !== at(rb, after.programAddressIndex) || keysA.length !== keysB.length || keysA.some((k, j) => k !== keysB[j])) invalid('instruction ' + i);
    const old = before.data ?? new Uint8Array(), next = after.data ?? new Uint8Array();
    if (i === 0) {
      if (prog !== COMPUTE_BUDGET || keysA.length || old.length !== 5 || old[0] !== 2 || next.length !== 5 || next[0] !== 2 ||
          u32(next, 1) !== u32(old, 1) + SWAP_GUARD_UNITS * extra || u32(next, 1) > MAX_UNITS) invalid('compute limit');
      continue;
    }
    if (i === 1 && (prog !== COMPUTE_BUDGET || keysA.length || old.length !== 9 || old[0] !== 3)) invalid('compute price');
    if (!same(old, next)) invalid('instruction ' + i + ' data');
  }
  // Assertions: Lighthouse on exactly one guarded account each, each at most once, the owner's wallet always guarded.
  const ownerBytes = getAddressEncoder().encode(payer);
  const guarded = new Set<string>();
  for (const ix of ib.slice(ia.length)) {
    if (at(rb, ix.programAddressIndex) !== LIGHTHOUSE || ix.accountIndices?.length !== 1 || !ix.data) invalid('assertion');
    const target = at(rb, ix.accountIndices[0]!);
    if (guarded.has(target)) invalid('assertion repeated');
    guarded.add(target);
    if (target === owner) checkSolGuard(ix.data);
    else if (tokenTargets.includes(target)) checkTokenGuard(ix.data, ownerBytes);
    else invalid('assertion target');
  }
  if (!guarded.has(owner)) invalid('owner guard');
  return extra;
}
