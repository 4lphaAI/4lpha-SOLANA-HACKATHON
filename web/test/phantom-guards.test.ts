// The wallet-neutral guard grammar on the web side (packages/phoenix-manual/wallet-guards.ts,
// docs/specs/phantom-wallet-guards.md): Phantom's real order capture through the order check, and Phantom-style variants
// of the captured owner-signed swaps (owner assertions before the swap, a lamport floor after, compute budget unchanged).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getAddressEncoder, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder, getTransactionDecoder, getTransactionEncoder, type Address } from '@solana/kit';
import { checkOrderVariant, decodeOwnerWire } from '@4lpha/phoenix-manual/solflare-order';
import { checkSwapVariant, SwapVariantError } from '@4lpha/phoenix-manual/solflare-swap';
import { checkWalletGuards, LIGHTHOUSE_PROGRAM, MAX_WALLET_GUARDS } from '@4lpha/phoenix-manual/wallet-guards';
import { walletChangeReasons, WalletChangedOrder } from '../lib/manual/client';

const decoder = getCompiledTransactionMessageDecoder(), encoder = getCompiledTransactionMessageEncoder();
const PHOENIX = 'EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih';
const hexBytes = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
const u64 = (v: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); return b; };
const ownerAssertion = () => Uint8Array.from([...hexBytes('06040102'), ...getAddressEncoder().encode(PHOENIX as Address), 0]);
const lamportFloor = (floor: bigint) => Uint8Array.from([...hexBytes('06040300'), ...u64(floor), ...hexBytes('0403000001000000000000000000')]);
const unsignedWire = (owner: string, message: Uint8Array) =>
  Buffer.from(getTransactionEncoder().encode({ messageBytes: message as never, signatures: { [owner]: null } as never })).toString('base64');

describe('Phantom order capture (2026-12-07)', () => {
  const f = JSON.parse(readFileSync(join(__dirname, '..', '..', 'test', 'fixtures', 'phoenix', 'phantom-first-order.json'), 'utf8')) as
    { owner: string; preparedMessageBase64: string; walletMessageBase64: string };
  const prepared = Uint8Array.from(Buffer.from(f.preparedMessageBase64, 'base64')), wallet = Uint8Array.from(Buffer.from(f.walletMessageBase64, 'base64'));
  const order = (bytes: Uint8Array) => decodeOwnerWire(unsignedWire(f.owner, bytes), f.owner, false);

  it('passes the order check the web route runs, with nine assertions and the compute budget untouched', () => {
    checkOrderVariant(order(prepared), order(wallet), f.owner);
    expect(checkWalletGuards(decoder.decode(prepared), decoder.decode(wallet), f.owner)).toBe(9);
    expect(walletChangeReasons(prepared, wallet)).toEqual(['Lighthouse']);
  });

  it('is refused once an assertion becomes a Lighthouse memory write, and the refusal copy names no wallet brand', () => {
    const m = decoder.decode(wallet) as unknown as { staticAccounts: string[]; instructions: { programAddressIndex: number; data?: Uint8Array }[] };
    const i = m.instructions.findIndex((ix) => m.staticAccounts[ix.programAddressIndex] === LIGHTHOUSE_PROGRAM);
    for (const discriminator of [0, 1, 18]) {
      const data = Uint8Array.from(m.instructions[i]!.data!);
      data[0] = discriminator;
      const next = { ...m, instructions: m.instructions.map((ix, j) => (j === i ? { ...ix, data } : ix)) };
      expect(() => checkOrderVariant(order(prepared), order(new Uint8Array(encoder.encode(next as never))), f.owner)).toThrow(/Unsupported wallet order message/);
    }
    const refusal = new WalletChangedOrder('manual_x', f.owner, null, prepared, wallet);
    expect(refusal.message).toBe('Your wallet changed this order (Lighthouse), so it was refused. Nothing was sent.');
    expect(refusal.sample.walletMessageBase64).toBe(f.walletMessageBase64);
  });
});

interface Fixture { readonly owner: string; readonly market: string; readonly payload: { readonly transaction: string }; readonly lookupTables: Record<string, string[]> }
const load = (n: string): Fixture => JSON.parse(readFileSync(join(__dirname, 'fixtures', 'swap', n), 'utf8'));
const SOL_BUY = load('sol-usdc-to-spot-owner-signs.json');
const HYPE_BUY = load('hype-usdc-to-spot-owner-signs.json');
const ETH_SELL = load('eth-spot-to-usdc-owner-signs-layout.json');
const MINT: Record<string, string | null> = { SOL: null, HYPE: '98sMhvDwXj1RQi5c5Mndm3vPe9cBqPrbLaufMXFNMh5g', ETH: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs' };
const messageOf = (f: Fixture) => new Uint8Array(getTransactionDecoder().decode(Buffer.from(f.payload.transaction, 'base64')).messageBytes);
type Ix = { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array };
type Lookup = { lookupTableAddress: string; writableIndexes: number[]; readonlyIndexes: number[] };
type Compiled = { staticAccounts: string[]; header: { numSignerAccounts: number; numReadonlySignerAccounts: number; numReadonlyNonSignerAccounts: number };
  lifetimeToken: string; instructions: Ix[]; addressTableLookups: Lookup[] };

/**
 * A captured swap as Phantom would return it: Lighthouse added to the read-only static keys (every lookup index shifts
 * by one), an owner assertion on writable static accounts after the compute budget, the lamport floor at the end, the
 * compute budget as it was. `moveFromTable` also moves the first read-only lookup entry into the static keys, as a
 * recompile may.
 */
function phantom(f: Fixture, opts: { ownerGuards?: number; moveFromTable?: boolean; mutate?: (m: Compiled) => void } = {}): Uint8Array {
  const m = decoder.decode(messageOf(f)) as unknown as Compiled;
  const t = f.lookupTables, n = m.staticAccounts.length, writableEnd = n - m.header.numReadonlyNonSignerAccounts;
  const all = [...m.staticAccounts.map(String),
    ...m.addressTableLookups.flatMap((l) => l.writableIndexes.map((i) => t[l.lookupTableAddress]![i]!)),
    ...m.addressTableLookups.flatMap((l) => l.readonlyIndexes.map((i) => t[l.lookupTableAddress]![i]!))];
  const first = m.addressTableLookups.find((l) => l.readonlyIndexes.length);
  const moved = opts.moveFromTable && first ? [t[first.lookupTableAddress]![first.readonlyIndexes[0]!]!] : [];
  const statics = [...m.staticAccounts.map(String), ...moved, LIGHTHOUSE_PROGRAM];
  const lookups = m.addressTableLookups.map((l) => (moved.length && l === first ? { ...l, readonlyIndexes: l.readonlyIndexes.slice(1) } : l))
    .filter((l) => l.writableIndexes.length + l.readonlyIndexes.length);
  const order = [...statics,
    ...lookups.flatMap((l) => l.writableIndexes.map((i) => t[l.lookupTableAddress]![i]!)),
    ...lookups.flatMap((l) => l.readonlyIndexes.map((i) => t[l.lookupTableAddress]![i]!))];
  const at = (i: number) => order.indexOf(all[i]!);
  const ixs: Ix[] = m.instructions.map((ix) => ({ ...ix, programAddressIndex: at(ix.programAddressIndex), accountIndices: (ix.accountIndices ?? []).map(at) }));
  const lh = statics.indexOf(LIGHTHOUSE_PROGRAM);
  const guards: Ix[] = Array.from({ length: Math.min(opts.ownerGuards ?? 2, writableEnd - 1) }, (_, i) => ({ programAddressIndex: lh, accountIndices: [1 + i], data: ownerAssertion() }));
  const next: Compiled = { ...m, staticAccounts: statics, addressTableLookups: lookups,
    header: { ...m.header, numReadonlyNonSignerAccounts: m.header.numReadonlyNonSignerAccounts + 1 + moved.length },
    instructions: [...ixs.slice(0, 2), ...guards, ...ixs.slice(2), { programAddressIndex: lh, accountIndices: [0], data: lamportFloor(10_000_000n) }] };
  opts.mutate?.(next);
  return new Uint8Array(encoder.encode(next as never));
}
const refuses = (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(SwapVariantError);

describe('Phantom-style swap variant', () => {
  it('accepts owner assertions before the swap and a lamport floor after, compute budget unchanged, on every captured swap', async () => {
    for (const f of [SOL_BUY, HYPE_BUY, ETH_SELL]) {
      expect(await checkSwapVariant(messageOf(f), phantom(f), f.owner, MINT[f.market]!, f.lookupTables)).toBe(3);
      expect(await checkSwapVariant(messageOf(f), phantom(f, { ownerGuards: 0 }), f.owner, MINT[f.market]!, f.lookupTables)).toBe(1);
      expect(await checkSwapVariant(messageOf(f), phantom(f, { moveFromTable: true }), f.owner, MINT[f.market]!, f.lookupTables)).toBe(3);
    }
  });

  it('refuses a memory write, an assertion on a new account, a raised compute limit, changed data, a reorder, another program, tables and blockhash', async () => {
    const f = HYPE_BUY, base = messageOf(f), mint = MINT.HYPE!;
    const check = (mutate: (m: Compiled) => void, tables = f.lookupTables) => checkSwapVariant(base, phantom(f, { mutate }), f.owner, mint, tables);
    const guardAt = 2, lhOf = (m: Compiled) => m.staticAccounts.indexOf(LIGHTHOUSE_PROGRAM);
    await refuses(check((m) => { m.instructions[guardAt] = { ...m.instructions[guardAt]!, data: new Uint8Array(37) }; }));
    await refuses(check((m) => { const d = ownerAssertion(); d[0] = 1; m.instructions[guardAt] = { ...m.instructions[guardAt]!, data: d }; }));
    // A new read-only key (inserted before Lighthouse so no other index moves) that only an assertion reads.
    await refuses(check((m) => {
      const lh = lhOf(m);
      m.staticAccounts = [...m.staticAccounts.slice(0, lh), 'SysvarRent111111111111111111111111111111111', ...m.staticAccounts.slice(lh)];
      m.header = { ...m.header, numReadonlyNonSignerAccounts: m.header.numReadonlyNonSignerAccounts + 1 };
      m.instructions = m.instructions.map((ix) => ({ ...ix, programAddressIndex: ix.programAddressIndex >= lh ? ix.programAddressIndex + 1 : ix.programAddressIndex,
        accountIndices: (ix.accountIndices ?? []).map((i) => (i >= lh ? i + 1 : i)) }));
      m.instructions[guardAt] = { ...m.instructions[guardAt]!, accountIndices: [lh] };
    }));
    // Solflare's compute rule in Phantom's shape.
    await refuses(check((m) => {
      const cu = Uint8Array.from(m.instructions[0]!.data!);
      new DataView(cu.buffer).setUint32(1, new DataView(cu.buffer).getUint32(1, true) + 60_000, true);
      m.instructions[0] = { ...m.instructions[0]!, data: cu };
    }));
    await refuses(check((m) => {
      const i = m.instructions.length - 2, d = Uint8Array.from(m.instructions[i]!.data!);
      d[d.length - 1] = d[d.length - 1]! ^ 1;
      m.instructions[i] = { ...m.instructions[i]!, data: d };
    }));
    await refuses(check((m) => { [m.instructions[0], m.instructions[1]] = [m.instructions[1]!, m.instructions[0]!]; }));
    await refuses(check((m) => { m.instructions.push({ programAddressIndex: m.instructions[0]!.programAddressIndex, accountIndices: [], data: Uint8Array.of(2, 0, 0, 0, 0) }); }));
    await refuses(check((m) => { m.instructions.splice(m.instructions.length - 2, 1); }));
    await refuses(check((m) => { m.header = { ...m.header, numReadonlyNonSignerAccounts: m.header.numReadonlyNonSignerAccounts - 1 }; }));
    await refuses(check((m) => { m.lifetimeToken = m.staticAccounts[1]!; }));
    await refuses(check((m) => { m.addressTableLookups = m.addressTableLookups.map((l) => ({ ...l, lookupTableAddress: f.owner })); }));
    await refuses(check((m) => { const l = m.addressTableLookups[0]!; m.addressTableLookups[0] = { ...l, readonlyIndexes: [...l.readonlyIndexes].reverse() }; }));
    await refuses(check(() => undefined, {}));
    await refuses(check((m) => {
      const clock: Ix = { programAddressIndex: lhOf(m), accountIndices: [], data: Uint8Array.of(15, 4, 0) };
      for (let i = 0; i < MAX_WALLET_GUARDS; i++) m.instructions.push(clock);
    }));
    await refuses(checkSwapVariant(base, base, f.owner, mint, f.lookupTables));
  });
});
