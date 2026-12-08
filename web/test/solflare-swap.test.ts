// Solflare's Lighthouse variant of an owner-signed swap (packages/phoenix-manual/solflare-swap.ts), on the real G5
// captures: the variant Solflare would return (the Lighthouse key appended to the read-only keys, so every lookup-table
// index shifts by one; one SOL floor assertion on the owner, or one more on a token account; +20,000 compute units each)
// is accepted, and every other change is refused.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getAddressEncoder, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder, getTransactionDecoder, getTransactionEncoder, type Address } from '@solana/kit';
import { getAssociatedTokenAccountAddress, type MintAddress } from '@ellipsis-labs/rise';
import { checkSwapVariant, decodeSwapWire, SwapVariantError } from '@4lpha/phoenix-manual/solflare-swap';

interface Fixture { readonly owner: string; readonly market: string; readonly payload: { readonly transaction: string }; readonly lookupTables: Record<string, string[]> }
const load = (n: string): Fixture => JSON.parse(readFileSync(join(__dirname, 'fixtures', 'swap', n), 'utf8'));
const SOL_BUY = load('sol-usdc-to-spot-owner-signs.json');
const HYPE_BUY = load('hype-usdc-to-spot-owner-signs.json');
const ETH_SELL = load('eth-spot-to-usdc-owner-signs-layout.json');
const MINT: Record<string, string | null> = { SOL: null, HYPE: '98sMhvDwXj1RQi5c5Mndm3vPe9cBqPrbLaufMXFNMh5g', ETH: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs' };
const LIGHTHOUSE = 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95';

const messageOf = (f: Fixture) => new Uint8Array(getTransactionDecoder().decode(Buffer.from(f.payload.transaction, 'base64')).messageBytes);
type Compiled = { staticAccounts: string[]; header: { numReadonlyNonSignerAccounts: number }; lifetimeToken: string;
  instructions: { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array }[] };
const hexBytes = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
const u64 = (v: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); return b; };
const solGuard = (floor: bigint) => Uint8Array.from([...hexBytes('06050300'), ...u64(floor), ...hexBytes('0403000001000000000000000000')]);
const tokenGuard = (owner: string, floor: bigint) =>
  Uint8Array.from([...hexBytes('0a05060802'), ...u64(floor), ...hexBytes('040300000600000000000000000001'), ...getAddressEncoder().encode(owner as Address), ...hexBytes('00070000')]);

/** Builds the variant: new read-only static keys appended, every index at or past the old static length shifted. */
function variant(f: Fixture, opts: { tokenAccount?: string; extraUnits?: number; mutate?: (m: Compiled & Record<string, unknown>) => void } = {}): Uint8Array {
  const m = getCompiledTransactionMessageDecoder().decode(messageOf(f)) as unknown as Compiled & Record<string, unknown>;
  const staticLen = m.staticAccounts.length;
  const added = [LIGHTHOUSE, ...(opts.tokenAccount ? [opts.tokenAccount] : [])];
  const shift = (n: number) => (n >= staticLen ? n + added.length : n);
  const instructions = m.instructions.map((ix) => ({ ...ix, programAddressIndex: shift(ix.programAddressIndex), accountIndices: ix.accountIndices?.map(shift) }));
  const lh = staticLen;
  const guards = [{ programAddressIndex: lh, accountIndices: [0], data: solGuard(10_000_000n) },
    ...(opts.tokenAccount ? [{ programAddressIndex: lh, accountIndices: [staticLen + 1], data: tokenGuard(f.owner, 5_000_000n) }] : [])];
  const limit = new DataView(instructions[0]!.data!.buffer, instructions[0]!.data!.byteOffset, 5).getUint32(1, true);
  const cu = new Uint8Array(5); cu[0] = 2; new DataView(cu.buffer).setUint32(1, limit + (opts.extraUnits ?? 20_000 * guards.length), true);
  instructions[0] = { ...instructions[0]!, data: cu };
  const next = { ...m, staticAccounts: [...m.staticAccounts, ...added] as never, header: { ...m.header, numReadonlyNonSignerAccounts: m.header.numReadonlyNonSignerAccounts + added.length },
    instructions: [...instructions, ...guards] } as Compiled & Record<string, unknown>;
  opts.mutate?.(next);
  return new Uint8Array(getCompiledTransactionMessageEncoder().encode(next as never));
}
const refuses = async (p: Promise<unknown>, text?: RegExp) => {
  await expect(p).rejects.toBeInstanceOf(SwapVariantError);
  if (text) await expect(p).rejects.toThrow(text);
};

describe('Solflare swap variant', () => {
  it('accepts the Lighthouse variant of every captured swap (native SOL, SPL buy and sale, with lookup tables)', async () => {
    for (const f of [SOL_BUY, HYPE_BUY, ETH_SELL]) {
      expect(await checkSwapVariant(messageOf(f), variant(f), f.owner, MINT[f.market]!, f.lookupTables)).toBe(1);
    }
  });

  it('accepts a second assertion on one of the owner\'s own token accounts, with its 20,000 units', async () => {
    const usdc = String(await getAssociatedTokenAccountAddress(HYPE_BUY.owner as Address, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' as MintAddress));
    expect(await checkSwapVariant(messageOf(HYPE_BUY), variant(HYPE_BUY, { tokenAccount: usdc }), HYPE_BUY.owner, MINT.HYPE!, HYPE_BUY.lookupTables)).toBe(2);
  });

  it('refuses a wrong compute change, a guard on another account, a changed lookup table, changed data and an extra program', async () => {
    const f = SOL_BUY, base = messageOf(f), owner = f.owner;
    await refuses(checkSwapVariant(base, variant(f, { extraUnits: 40_000 }), owner, null, f.lookupTables), /compute limit/);
    await refuses(checkSwapVariant(base, variant(f, { tokenAccount: f.payload.transaction.length ? 'So11111111111111111111111111111111111111112' : '' }), owner, null, f.lookupTables), /new keys|duplicate account/);
    await refuses(checkSwapVariant(base, variant(f, { mutate: (m) => {
      const l = m.addressTableLookups as { readonlyIndexes: number[] }[];
      l[0] = { ...l[0]!, readonlyIndexes: [...l[0]!.readonlyIndexes].reverse() };
    } }), owner, null, f.lookupTables), /lookup tables|instruction/);
    await refuses(checkSwapVariant(base, variant(f, { mutate: (m) => {
      const ix = (m.instructions as { data?: Uint8Array }[])[3]!;
      const d = Uint8Array.from(ix.data!); d[9] = (d[9]! + 1) % 256; ix.data = d;
    } }), owner, null, f.lookupTables), /data/);
    await refuses(checkSwapVariant(base, variant(f, { mutate: (m) => {
      (m.instructions as unknown[]).push({ programAddressIndex: 0, accountIndices: [], data: new Uint8Array([1]) });
    } }), owner, null, f.lookupTables));
    await refuses(checkSwapVariant(base, variant(f, { mutate: (m) => { (m as { lifetimeToken: string }).lifetimeToken = String(m.staticAccounts[1]); } }), owner, null, f.lookupTables), /blockhash/);
    await refuses(checkSwapVariant(base, base, owner, null, f.lookupTables), /new keys|instruction count/);
    await refuses(checkSwapVariant(base, variant(f), String(messageOf(HYPE_BUY).length), null, f.lookupTables), /fee payer/);
  });

  it('decodes a swap wire strictly: one owner signature slot, canonical bytes', () => {
    const d = decodeSwapWire(SOL_BUY.payload.transaction, SOL_BUY.owner, false);
    expect(d.messageBytes.length).toBeGreaterThan(500);
    expect(() => decodeSwapWire(SOL_BUY.payload.transaction, SOL_BUY.owner, true)).toThrow(SwapVariantError);
    expect(() => decodeSwapWire(SOL_BUY.payload.transaction, HYPE_BUY.market, false)).toThrow(SwapVariantError);
    const signed = Buffer.from(getTransactionEncoder().encode({ messageBytes: d.messageBytes as never, signatures: { [SOL_BUY.owner]: new Uint8Array(64).fill(7) } as never })).toString('base64');
    expect(decodeSwapWire(signed, SOL_BUY.owner, true).wire).toBe(signed);
  });
});

/**
 * Solflare's recompile as seen live on 2026-12-06: the lookup-table entries it moves into the static keys (here every
 * writable one and the first read-only one), the static keys reordered, the rest left in their tables, then Lighthouse.
 */
function recompiled(f: Fixture, opts: { flip?: boolean; tables?: Record<string, string[]>; foreignTable?: string } = {}): Uint8Array {
  type Lk = { lookupTableAddress: string; writableIndexes: number[]; readonlyIndexes: number[] };
  const m = getCompiledTransactionMessageDecoder().decode(messageOf(f)) as unknown as Compiled & { addressTableLookups: Lk[]; header: Record<string, number> };
  const t = f.lookupTables, n = m.staticAccounts.length, h = m.header;
  const st = m.staticAccounts.map((k, i) => ({ address: String(k), writable: i < 1 || i < n - h.numReadonlyNonSignerAccounts! }));
  const w = m.addressTableLookups.flatMap((l) => l.writableIndexes.map((i) => ({ address: t[l.lookupTableAddress]![i]!, writable: true })));
  const r = m.addressTableLookups.flatMap((l) => l.readonlyIndexes.map((i) => ({ address: t[l.lookupTableAddress]![i]!, writable: false })));
  const all = [...st, ...w, ...r];
  const moved = r.slice(0, 1);
  const writable = [...st.slice(1).filter((x) => x.writable), ...w].reverse();
  const readonly = [...st.filter((x) => !x.writable), ...moved, { address: LIGHTHOUSE, writable: false }];
  if (opts.flip) readonly.unshift(writable.shift()!);
  const statics = [st[0]!, ...writable, ...readonly].map((x) => x.address);
  const lookups = m.addressTableLookups.map((l) => ({ lookupTableAddress: opts.foreignTable ?? l.lookupTableAddress, writableIndexes: [] as number[],
    readonlyIndexes: l.readonlyIndexes.filter((i) => !moved.some((x) => x.address === t[l.lookupTableAddress]![i])) })).filter((l) => l.readonlyIndexes.length);
  const order = [...statics, ...m.addressTableLookups.flatMap((l) => l.readonlyIndexes.map((i) => t[l.lookupTableAddress]![i]!)).filter((a) => !moved.some((x) => x.address === a))];
  const idx = (a: string) => order.indexOf(a);
  const instructions = m.instructions.map((ix) => ({ programAddressIndex: idx(all[ix.programAddressIndex]!.address), accountIndices: ix.accountIndices?.map((k) => idx(all[k]!.address)), data: ix.data }));
  const limit = new DataView(instructions[0]!.data!.buffer, instructions[0]!.data!.byteOffset, 5).getUint32(1, true);
  const cu = new Uint8Array(5); cu[0] = 2; new DataView(cu.buffer).setUint32(1, limit + 20_000, true);
  instructions[0] = { ...instructions[0]!, data: cu };
  instructions.push({ programAddressIndex: idx(LIGHTHOUSE), accountIndices: [0], data: solGuard(10_000_000n) });
  const next = { ...m, staticAccounts: statics, addressTableLookups: lookups, instructions,
    header: { numSignerAccounts: 1, numReadonlySignerAccounts: 0, numReadonlyNonSignerAccounts: readonly.length } };
  return new Uint8Array(getCompiledTransactionMessageEncoder().encode(next as never));
}

describe('Solflare swap variant, recompiled (lookup entries moved into static keys)', () => {
  it('accepts the recompiled variant of every captured swap: same accounts by address, flags and instructions', async () => {
    for (const f of [SOL_BUY, HYPE_BUY, ETH_SELL]) {
      const actual = recompiled(f);
      const staticCount = (getCompiledTransactionMessageDecoder().decode(actual) as unknown as Compiled).staticAccounts.length;
      expect(staticCount).toBeGreaterThan((getCompiledTransactionMessageDecoder().decode(messageOf(f)) as unknown as Compiled).staticAccounts.length + 1);
      expect(await checkSwapVariant(messageOf(f), actual, f.owner, MINT[f.market]!, f.lookupTables)).toBe(1);
    }
  });

  it('refuses a moved account that lost its writable flag, a table the swap does not use, and other table contents', async () => {
    const f = HYPE_BUY;
    await refuses(checkSwapVariant(messageOf(f), recompiled(f, { flip: true }), f.owner, MINT.HYPE!, f.lookupTables), /account flags/);
    await refuses(checkSwapVariant(messageOf(f), recompiled(f, { foreignTable: f.owner }), f.owner, MINT.HYPE!, f.lookupTables), /lookup table/);
    const [name, contents] = Object.entries(f.lookupTables)[0]!;
    const swapped = { ...f.lookupTables, [name]: [...contents].reverse() };
    await refuses(checkSwapVariant(messageOf(f), recompiled(f), f.owner, MINT.HYPE!, swapped));
    await refuses(checkSwapVariant(messageOf(f), recompiled(f), f.owner, MINT.HYPE!, {}), /lookup table/);
  });
});
