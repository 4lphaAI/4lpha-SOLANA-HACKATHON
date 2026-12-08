// The web app's own check of an owner-signed collateral swap (Arbitrage: Neutral Carry, docs/specs/owner-swaps.md on
// the plane). Phoenix builds the swap and the plane checks it first; this module checks it again in the browser and on
// the web server, Rise-free, before the wallet is asked and before the signed bytes are broadcast:
//   the fee payer and only signer are the owner; the lookup tables resolve; the instruction sequence is exactly
//   compute budget, Phoenix's staging accounts (Parrot), on an SPL buy the custody account, ONE Phoenix swap, and the
//   staging accounts closed back to the owner; the swap's direction, amount in and minimum out are the reviewed ones.
// The server adds what needs the chain: derived addresses, the lookup tables from its own RPC, a fair price from
// Phoenix's mark, and a simulation that bounds what the owner's wallet can lose (lib/agent/swap-server.ts).
import { AccountRole, decompileTransactionMessage, getCompiledTransactionMessageDecoder, getTransactionDecoder, type Address, type Instruction } from '@solana/kit';
import {
  ATA_PROGRAM, COMPUTE_BUDGET_PROGRAM, fail, PHOENIX_ACTIVE_TRADER_BUFFER, PHOENIX_CANONICAL_MINT, PHOENIX_GLOBAL_CONFIGURATION, PHOENIX_GLOBAL_TRADER_INDEX,
  PHOENIX_GLOBAL_VAULT, PHOENIX_LOG_AUTHORITY, PHOENIX_PERP_ASSET_MAP, PHOENIX_PROGRAM, PHOENIX_WITHDRAW_QUEUE, sameBytes, SYSTEM_PROGRAM,
  TOKEN_PROGRAM, type ResolvedIx,
} from './message';
import type { AgentView, PreparedOperation } from './types';

export const PARROT_PROGRAM = 'PrtuqNtGg3ssmMP3mwj4cqzCm1yM69qdjexfgUQTqkL';
/** Read-only account 7 of every swap_native in the owner-signed captures of 2026-12-06. */
export const PHOENIX_NATIVE_SOL_ACCOUNT = 'HDCYsq3HdhhRUuxiVBTQD1Bvp3EwdFHAeiyXgjSMtbJ6';
/** Every top-level program a swap may contain. Pinned here: the plane's `expected.programs` is never trusted alone. */
export const SWAP_PROGRAMS: readonly string[] = [COMPUTE_BUDGET_PROGRAM, PARROT_PROGRAM, ATA_PROGRAM, PHOENIX_PROGRAM, TOKEN_PROGRAM];

const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map((b) => parseInt(b, 16)));
/** sha256("global:<name>")[0..8], re-derived by the tests. */
export const SWAP_DISCRIMINATORS = Object.freeze({
  swapNative: hex('5893b1ba81eaefe7'),
  swapSpotWithUsdc: hex('777960886f00d7df'),
  parrotCreateTempAccount: hex('1274d8bc8389eb44'),
});

export type SwapMarket = 'SOL' | 'BTC' | 'ETH' | 'HYPE';
/** The spot collateral of each market (Phoenix's registry, pinned as the plane pins it). SOL is native. */
export const SWAP_ASSETS: Readonly<Record<SwapMarket, { readonly symbol: string; readonly decimals: number; readonly mint: string | null }>> = Object.freeze({
  SOL: { symbol: 'SOL', decimals: 9, mint: null },
  BTC: { symbol: 'cbBTC', decimals: 8, mint: 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij' },
  ETH: { symbol: 'wETH', decimals: 8, mint: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs' },
  HYPE: { symbol: 'wHYPE', decimals: 9, mint: '98sMhvDwXj1RQi5c5Mndm3vPe9cBqPrbLaufMXFNMh5g' },
});
export const USDC_DECIMALS = 6;
/** Phoenix sets about 1.2M units for a swap; the owner pays at most this priority (limit x price), as the plane caps it. */
export const MAX_SWAP_UNIT_LIMIT = 1_400_000;
export const MAX_SWAP_PRIORITY_LAMPORTS = 1_000_000n;
/** The plane's floor is fair value minus 200 bps; the browser holds it to that against the plane's fair value. */
export const SWAP_FLOOR_BPS = 200n;

export type SwapKind = 'swap_in' | 'swap_out';
export const isSwapKind = (k: unknown): k is SwapKind => k === 'swap_in' || k === 'swap_out';
export const swapDirection = (k: SwapKind): 'buy' | 'sell' => (k === 'swap_in' ? 'buy' : 'sell');
export const isSwapMarket = (m: unknown): m is SwapMarket => m === 'SOL' || m === 'BTC' || m === 'ETH' || m === 'HYPE';

export type LookupTables = Readonly<Record<string, readonly string[]>>;

export interface DecodedSwapMessage {
  readonly feePayer: string;
  readonly signers: readonly string[];
  readonly blockhash: string;
  readonly lookupTables: readonly string[];
  readonly instructions: readonly ResolvedIx[];
}

/** Lookup table addresses a v0 message reads, without resolving them. */
export function swapLookupTableAddresses(messageBytes: Uint8Array): string[] {
  let c;
  try { c = getCompiledTransactionMessageDecoder().decode(messageBytes); } catch { return fail('undecodable message'); }
  const lookups = 'addressTableLookups' in c && Array.isArray(c.addressTableLookups) ? c.addressTableLookups : [];
  return lookups.map((l) => String(l.lookupTableAddress));
}

/** Decodes a v0 message and resolves its lookup tables from `tables`. Throws OwnerCheckError. */
export function decodeSwapMessage(messageBytes: Uint8Array, tables: LookupTables): DecodedSwapMessage {
  let c;
  try { c = getCompiledTransactionMessageDecoder().decode(messageBytes); } catch { return fail('undecodable message'); }
  if (c.version !== 0) fail('not a v0 message');
  const signers = c.staticAccounts.slice(0, c.header.numSignerAccounts).map(String);
  const feePayer = signers[0] ?? fail('no fee payer');
  const used = swapLookupTableAddresses(messageBytes);
  const byTable: Record<string, Address[]> = {};
  for (const t of used) {
    const list = tables[t];
    if (!Array.isArray(list) || !list.length) fail('a lookup table is not resolved');
    byTable[t] = list!.map((a) => a as Address);
  }
  let message;
  try {
    message = decompileTransactionMessage(c as Parameters<typeof decompileTransactionMessage>[0] & { version: 0 }, { addressesByLookupTableAddress: byTable });
  } catch {
    return fail('the lookup tables do not match the message');
  }
  const instructions = (message.instructions as readonly Instruction[]).map((ix) => ({
    programAddress: String(ix.programAddress),
    accounts: (ix.accounts ?? []).map((a) => ({
      address: String(a.address),
      signer: a.role === AccountRole.READONLY_SIGNER || a.role === AccountRole.WRITABLE_SIGNER,
      writable: a.role === AccountRole.WRITABLE || a.role === AccountRole.WRITABLE_SIGNER,
    })),
    data: new Uint8Array(ix.data ?? new Uint8Array()),
  }));
  return { feePayer, signers, blockhash: String(c.lifetimeToken), lookupTables: used, instructions };
}

const u64At = (data: Uint8Array, offset: number) => new DataView(data.buffer, data.byteOffset + offset, 8).getBigUint64(0, true);

export interface SwapWant {
  readonly owner: string;
  readonly direction: 'buy' | 'sell';
  readonly market: SwapMarket;
  /** The reviewed amounts; when absent (the server's first pass) they are read from the message and returned. */
  readonly amountInAtoms?: bigint;
  readonly minOutAtoms?: bigint;
}

export interface SwapFacts {
  readonly blockhash: string;
  readonly lookupTables: readonly string[];
  readonly unitLimit: number;
  readonly unitPrice: bigint;
  readonly amountInAtoms: bigint;
  readonly minOutAtoms: bigint;
  /** The owner's trader account the swap moves collateral in (the server compares it with its own derivation). */
  readonly traderAccount: string;
  /** SPL markets: the trader's wallet and its custody token account (derived again on the server). */
  readonly traderWallet: string | null;
  readonly custody: string | null;
  /** Phoenix's staging accounts, created and closed inside the transaction. */
  readonly staging: readonly string[];
}

/** Throws OwnerCheckError unless the message is exactly an owner-signed swap of the wanted direction and amounts. */
export function checkSwapMessage(messageBytes: Uint8Array, tables: LookupTables, want: SwapWant): SwapFacts {
  const asset = SWAP_ASSETS[want.market] ?? fail('unknown market');
  const native = asset.mint === null;
  const m = decodeSwapMessage(messageBytes, tables);
  if (m.feePayer !== want.owner) fail('the fee payer must be the owner');
  if (m.signers.length !== 1 || m.signers[0] !== want.owner) fail('the owner must be the only signer');
  const ixs = m.instructions;
  for (const ix of ixs) if (!SWAP_PROGRAMS.includes(ix.programAddress)) fail('unexpected program ' + ix.programAddress);

  // Compute budget: one limit, one price, first, within the swap caps.
  const [a, b] = ixs;
  if (!a || !b || a.programAddress !== COMPUTE_BUDGET_PROGRAM || b.programAddress !== COMPUTE_BUDGET_PROGRAM || a.accounts.length || b.accounts.length ||
      a.data.length !== 5 || a.data[0] !== 2 || b.data.length !== 9 || b.data[0] !== 3) fail('compute budget malformed');
  const unitLimit = new DataView(a!.data.buffer, a!.data.byteOffset, 5).getUint32(1, true);
  const unitPrice = u64At(b!.data, 1);
  if (unitLimit <= 0 || unitLimit > MAX_SWAP_UNIT_LIMIT) fail('compute unit limit above the swap cap');
  if ((BigInt(unitLimit) * unitPrice) / 1_000_000n > MAX_SWAP_PRIORITY_LAMPORTS) fail('priority fee above the swap cap');

  // The exact sequence after the budget.
  const temps = native ? 1 : 2;
  const body = ixs.slice(2);
  const ata = !native && want.direction === 'buy' && body[temps]?.programAddress === ATA_PROGRAM ? 1 : 0;
  const wantPrograms = [...Array<string>(temps).fill(PARROT_PROGRAM), ...Array<string>(ata).fill(ATA_PROGRAM), PHOENIX_PROGRAM, ...Array<string>(temps).fill(TOKEN_PROGRAM)];
  if (body.length !== wantPrograms.length || body.some((ix, i) => ix.programAddress !== wantPrograms[i])) fail('unexpected instruction sequence');
  const parrots = body.slice(0, temps);
  const phx = body[temps + ata]!;
  const closes = body.slice(temps + ata + 1);

  // The Phoenix swap: discriminator, direction, amount in, minimum out.
  const disc = native ? SWAP_DISCRIMINATORS.swapNative : SWAP_DISCRIMINATORS.swapSpotWithUsdc;
  if (phx.data.length < 25 || !sameBytes(phx.data.subarray(0, 8), disc)) fail(native ? 'not swap_native' : 'not swap_spot_with_usdc');
  if (phx.data[8] !== (want.direction === 'buy' ? 1 : 0)) fail('the swap direction differs');
  const amountInAtoms = u64At(phx.data, 9);
  const minOutAtoms = u64At(phx.data, 17);
  if (amountInAtoms <= 0n || minOutAtoms <= 0n) fail('zero amount');
  if (want.amountInAtoms !== undefined && amountInAtoms !== want.amountInAtoms) fail('the amount in differs from the review');
  if (want.minOutAtoms !== undefined && minOutAtoms !== want.minOutAtoms) fail('the minimum out differs from the review');

  // Its fixed accounts (the captured layout; the route after them is bounded by the server's simulation).
  const at = (i: number) => phx.accounts[i]?.address ?? fail('swap account ' + i + ' missing');
  const pinned: readonly (readonly [number, string])[] = native
    ? [[0, PHOENIX_PROGRAM], [1, PHOENIX_LOG_AUTHORITY], [2, PHOENIX_GLOBAL_CONFIGURATION], [3, PHOENIX_PERP_ASSET_MAP], [4, PHOENIX_GLOBAL_VAULT],
      [5, TOKEN_PROGRAM], [6, SYSTEM_PROGRAM], [7, PHOENIX_NATIVE_SOL_ACCOUNT], [8, want.owner], [11, PHOENIX_WITHDRAW_QUEUE],
      [12, PHOENIX_GLOBAL_TRADER_INDEX[0]!], [13, PHOENIX_ACTIVE_TRADER_BUFFER[0]!]]
    : [[0, PHOENIX_PROGRAM], [1, PHOENIX_LOG_AUTHORITY], [2, PHOENIX_GLOBAL_CONFIGURATION], [3, PHOENIX_PERP_ASSET_MAP], [4, asset.mint!],
      [5, PHOENIX_GLOBAL_VAULT], [6, TOKEN_PROGRAM], [8, want.owner], [12, PHOENIX_WITHDRAW_QUEUE],
      [14, PHOENIX_GLOBAL_TRADER_INDEX[0]!], [15, PHOENIX_ACTIVE_TRADER_BUFFER[0]!]];
  for (const [i, addr] of pinned) if (at(i) !== addr) fail('swap account ' + i + ' differs');
  if (!phx.accounts[8]!.signer || !phx.accounts[8]!.writable) fail('the owner must sign the swap');
  const staging = native ? [at(9)] : [at(9), at(10)];
  const traderAccount = native ? at(10) : at(11);
  const traderWallet = native ? null : at(7);
  const custody = native ? null : at(13);
  const fixed = new Set([want.owner, traderAccount, ...(traderWallet ? [traderWallet] : []), ...(custody ? [custody] : [])]);
  if (new Set(staging).size !== staging.length || staging.some((s) => fixed.has(s))) fail('the staging accounts overlap');

  // Phoenix's staging accounts: created by Parrot for the owner (the input's first), each for its own mint (PhUSD for
  // account 9, the spot asset for account 10), then each closed back to the owner exactly once.
  const mintOf = new Map<string, string>([[staging[0]!, PHOENIX_CANONICAL_MINT], ...(native ? [] : [[staging[1]!, asset.mint!] as [string, string]])]);
  const created = new Set<string>();
  for (const ix of parrots) {
    if (!sameBytes(ix.data, SWAP_DISCRIMINATORS.parrotCreateTempAccount)) fail('unexpected staging instruction');
    const temp = ix.accounts[1]?.address ?? '';
    if (ix.accounts.length !== 5 || ix.accounts[0]!.address !== want.owner || !mintOf.has(temp) || created.has(temp) || ix.accounts[2]!.address !== mintOf.get(temp) ||
        ix.accounts[3]!.address !== SYSTEM_PROGRAM || ix.accounts[4]!.address !== TOKEN_PROGRAM) fail('unexpected staging accounts');
    created.add(temp);
  }
  const closed = new Set<string>();
  for (const ix of closes) {
    if (ix.data.length !== 1 || ix.data[0] !== 9) fail('only the staging accounts may be closed');
    const temp = ix.accounts[0]?.address ?? '';
    if (ix.accounts.length !== 3 || !mintOf.has(temp) || closed.has(temp) || ix.accounts[1]!.address !== want.owner ||
        ix.accounts[2]!.address !== want.owner) fail('a staging account must close back to the owner');
    closed.add(temp);
  }
  if (ata) {
    const ix = body[temps]!;
    if (ix.data.length !== 1 || ix.data[0] !== 1) fail('the custody account must be an idempotent create');
    if (ix.accounts.length !== 6 || ix.accounts[0]!.address !== want.owner || ix.accounts[1]!.address !== custody || ix.accounts[2]!.address !== traderWallet ||
        ix.accounts[3]!.address !== asset.mint || ix.accounts[4]!.address !== SYSTEM_PROGRAM || ix.accounts[5]!.address !== TOKEN_PROGRAM) {
      fail('unexpected custody account');
    }
  }
  return { blockhash: m.blockhash, lookupTables: m.lookupTables, unitLimit, unitPrice, amountInAtoms, minOutAtoms, traderAccount, traderWallet, custody, staging };
}

const ATOMS = /^(0|[1-9][0-9]{0,29})$/;
const atoms = (v: unknown, what: string) => (typeof v === 'string' && ATOMS.test(v) ? BigInt(v) : fail(what));
/** "1.25" with `decimals` places to atoms, exactly (no rounding). */
export function decimalToAtoms(v: string | null | undefined, decimals: number): bigint {
  const m = typeof v === 'string' ? /^(0|[1-9][0-9]{0,20})(?:\.([0-9]+))?$/.exec(v) : null;
  if (!m || (m[2] ?? '').length > decimals) return fail('amount format');
  return BigInt(m[1]! + (m[2] ?? '').padEnd(decimals, '0'));
}

/** The largest amount a swap may take: the approved deposit (swap in) or the agent's verified remaining spot (swap back). */
export function swapAmountCap(agent: AgentView, kind: SwapKind): bigint {
  if (!isSwapMarket(agent.market)) return fail('unknown market');
  if (kind === 'swap_in') return atoms(agent.depositedMicro, 'deposit');
  return decimalToAtoms(agent.swap?.remaining, SWAP_ASSETS[agent.market].decimals);
}

/** The phase the agent must be in for each swap. */
export function swapPhaseOk(agent: AgentView, kind: SwapKind): boolean {
  // Smart Switch's Arbitrage leg: the same phases and states (docs/specs/regime-switch-worker.md section 7).
  if ((agent.strategyId !== 'neutral-carry' && agent.strategyId !== 'regime') || !agent.swap) return false;
  return kind === 'swap_in' ? agent.swap.phase === 'awaiting_swap_in' && agent.state === 'held'
    : agent.swap.phase === 'awaiting_swap_out' && agent.state === 'stopping';
}

export interface CheckedSwap {
  readonly txId: string;
  readonly messageBytes: Uint8Array;
  readonly depositMicro: bigint;
  readonly withdrawMicro: bigint;
  readonly newPositionAuthority: string;
  readonly unitLimit: number;
  readonly unitPrice: bigint;
  readonly swap: SwapFacts & { readonly direction: 'buy' | 'sell'; readonly market: SwapMarket; readonly fairOutAtoms: bigint };
}

/** The browser's check of a prepared swap before the wallet is asked. Throws OwnerCheckError. */
export function checkSwapPrepared(p: PreparedOperation, review: { readonly kind: SwapKind; readonly owner: string; readonly agent: AgentView }): CheckedSwap {
  const { kind, owner, agent } = review;
  if (p.kind !== kind) fail('operation kind differs');
  if (p.agentId !== agent.agentId || agent.owner !== owner) fail('this is not your agent');
  if (!swapPhaseOk(agent, kind)) fail(kind === 'swap_in' ? 'the agent is not waiting for the swap in' : 'the agent is not waiting for the swap back');
  const txId = kind + '-1';
  const tx0 = p.transactions[0];
  if (p.transactions.length !== 1 || !tx0 || tx0.id !== txId) fail('unexpected transaction list');
  if (!Number.isFinite(Date.parse(p.expiresAt))) fail('missing expiry');
  let tx;
  try { tx = getTransactionDecoder().decode(fromB64(tx0!.base64)); } catch { return fail('undecodable transaction'); }
  if (Object.values(tx.signatures).some(Boolean)) fail('the transaction is already signed');
  const messageBytes = new Uint8Array(tx.messageBytes);
  if (!sameBytes(messageBytes, fromB64(p.expected.messageBase64))) fail('the transaction differs from the reviewed message');
  if (p.expected.feePayer !== owner || p.expected.signers.length !== 1 || p.expected.signers[0] !== owner) fail('your wallet must be the only signer');
  const s = p.expected.swap ?? fail('missing swap facts');
  const direction = swapDirection(kind);
  if (s.direction !== direction || s.market !== agent.market || !isSwapMarket(s.market)) fail('the swap differs from your agent');
  const amountInAtoms = atoms(s.amountInAtoms, 'amount in');
  const minOutAtoms = atoms(s.minOutAtoms, 'minimum out');
  const fairOutAtoms = atoms(s.fairOutAtoms, 'fair value');
  if (amountInAtoms > swapAmountCap(agent, kind)) fail(kind === 'swap_in' ? 'the swap is larger than your deposit' : 'the swap sells more than the agent bought');
  const tables = p.expected.lookupTables ?? fail('missing lookup tables');
  const facts = checkSwapMessage(messageBytes, tables, { owner, direction, market: s.market as SwapMarket, amountInAtoms, minOutAtoms });
  const programs = new Set(p.expected.programs);
  for (const prog of [COMPUTE_BUDGET_PROGRAM, PARROT_PROGRAM, PHOENIX_PROGRAM, TOKEN_PROGRAM]) if (!programs.has(prog)) fail('program list differs');
  if (minOutAtoms * 10_000n < fairOutAtoms * (10_000n - SWAP_FLOOR_BPS)) fail('the minimum out is below the price floor');
  return {
    txId, messageBytes, depositMicro: 0n, withdrawMicro: 0n, newPositionAuthority: '', unitLimit: facts.unitLimit, unitPrice: facts.unitPrice,
    swap: { ...facts, direction, market: s.market as SwapMarket, fairOutAtoms },
  };
}

/** Plain-language amounts for the review rows (display only). */
export function atomsText(v: bigint | string, decimals: number): string {
  const n = typeof v === 'bigint' ? v : BigInt(v);
  const whole = n / 10n ** BigInt(decimals);
  const frac = (n % 10n ** BigInt(decimals)).toString().padStart(decimals, '0').replace(/0+$/, '');
  return whole.toString() + (frac ? '.' + frac : '');
}

function fromB64(s: string): Uint8Array {
  if (typeof s !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return fail('not base64');
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
