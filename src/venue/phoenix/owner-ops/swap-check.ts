// The checks an owner-signed swap must pass before its message reaches the owner (docs/specs/owner-swaps.md v0.5
// section 3.4), pinned from the G5 --owner-signs fixtures of 2026-12-06 (test/fixtures/phoenix/swap/). Phoenix
// builds the transaction; every check here runs on the bytes it returned, lookup tables resolved through the plane
// RPC, and on the simulated effects of exactly those bytes. Nothing here signs or sends.
//
// Shape of a swap as Phoenix builds it for an owner signer (all four markets, both directions):
//   compute budget (one limit, one price) ; Parrot create_temp_account for the PhUSD staging account and, on SPL
//   markets, the spot staging account ; on an SPL buy, an idempotent create of the custody account (trader wallet +
//   mint) ; ONE Phoenix swap_native (SOL) or swap_spot_with_usdc (SPL) ; a Token CloseAccount of each staging account
//   back to the owner. Inside the Phoenix instruction, after its fixed accounts, comes the route (Ember, Jupiter and
//   its venues) with the owner as its authority.
import { createHash } from 'node:crypto';
import { CollateralSwapPlanError, fetchCollateralSwapPlan, getAssociatedTokenAccountAddress, getPhoenixTraderWalletAddress, type MintAddress } from '@ellipsis-labs/rise';
import { address } from '@solana/kit';
import type { Market } from '../../../domain/markets.ts';
import { decodeMessage, lookupFreeWireBase64, resolveMessage, type LookupTableContents } from '../../../chain/transactions.ts';
import {
  ATA_PROGRAM, COMPUTE_BUDGET_PROGRAM, PHOENIX_ACTIVE_TRADER_BUFFER, PHOENIX_CANONICAL_MINT, PHOENIX_GLOBAL_CONFIGURATION, PHOENIX_GLOBAL_TRADER_INDEX,
  PHOENIX_GLOBAL_VAULT, PHOENIX_LOG_AUTHORITY, PHOENIX_PERP_ASSET_MAP, PHOENIX_PROGRAM, PHOENIX_WITHDRAW_QUEUE, SYSTEM_PROGRAM, TOKEN_PROGRAM, USDC_MINT,
} from './verify.ts';
import {
  checkMarkAgreement, checkMinOut, checkSwapBudget, fairOut, microUsdPerUnit, RECEIPT_UPPER_BPS, SWAP_ASSETS, SwapPriceError, type ChainMark,
} from './swap-price.ts';
import type { ownerSwapRequest } from './swap-request.ts';

/** Phoenix's temp token account program (Rise SDK swapPlan.ts PARROT_PROGRAM_ADDRESS). */
export const PARROT_PROGRAM = 'PrtuqNtGg3ssmMP3mwj4cqzCm1yM69qdjexfgUQTqkL';
/** The account at index 7 of every swap_native instruction in the owner-signed fixtures (read-only). */
export const PHOENIX_NATIVE_SOL_ACCOUNT = 'HDCYsq3HdhhRUuxiVBTQD1Bvp3EwdFHAeiyXgjSMtbJ6';
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const anchor = (name: string) => createHash('sha256').update('global:' + name).digest().subarray(0, 8);
export const SWAP_DISCRIMINATORS = Object.freeze({
  swapNative: anchor('swap_native'),
  swapSpotWithUsdc: anchor('swap_spot_with_usdc'),
  parrotCreateTempAccount: anchor('create_temp_account'),
});
/** Owner lamports may drop by the fee, the priority fee and at most this much rent (section 3.4 check 6, proposed). */
export const OWNER_RENT_TOLERANCE_LAMPORTS = 3_000_000n;
const SIGNATURE_FEE_LAMPORTS = 5_000n;

export type SwapCheckReason =
  | 'payload' | 'fee_payer' | 'signers' | 'lookup_tables' | 'sdk' | 'sequence' | 'shape' | 'header' | 'accounts' | 'route'
  | 'floor' | 'budget' | 'mark' | 'effects';

export class SwapCheckError extends Error {
  override readonly name = 'SwapCheckError';
  readonly reason: SwapCheckReason;
  constructor(reason: SwapCheckReason, detail: string) {
    super(`${reason}: ${detail}`);
    this.reason = reason;
  }
}
const fail = (reason: SwapCheckReason, detail: string): never => { throw new SwapCheckError(reason, detail); };

/** One account read before and after the simulation (the G5 fixture shape). A missing entry fails coverage. */
export interface AccountView {
  readonly lamports: string;
  readonly owner: string;
  readonly dataLength: number;
  readonly token?: {
    readonly mint: string; readonly owner: string; readonly amount: string; readonly delegate: string | null; readonly state: number;
    readonly isNative: string | null; readonly delegatedAmount: string; readonly closeAuthority: string | null;
  };
  readonly trader?: { readonly quoteLotCollateral: string; readonly spot: readonly { readonly assetIndex: number; readonly balance: string }[]; readonly positionAuthority: string } | 'undecodable';
  /** For an account of another program: its data contains the owner's address (a stake account, a position...). */
  readonly namesOwner?: boolean;
}
export interface SwapEffects {
  readonly ok: boolean;
  readonly replacedBlockhash: boolean;
  readonly accounts: readonly { readonly address: string; readonly before: AccountView | null | 'missing'; readonly after: AccountView | null | 'missing' }[];
}

export interface SwapCheckInput {
  readonly owner: string;
  readonly traderAccount: string;
  readonly market: Market;
  readonly direction: 'buy' | 'sell';
  readonly request: ReturnType<typeof ownerSwapRequest>;
  /** Phoenix's response, as returned. */
  readonly payload: Readonly<Record<string, unknown>>;
  /** Every lookup table of the message, resolved at confirmed through the plane RPC. */
  readonly lookupTables: LookupTableContents;
  readonly chainMark: ChainMark;
  readonly apiMarkUsd: string;
  readonly requestedUnitPrice: bigint;
  /** The simulation of the exact message with Phoenix's blockhash (see swapWatchList). */
  readonly effects: SwapEffects;
}

export interface CheckedSwap {
  readonly messageBytes: Uint8Array;
  readonly blockhash: string;
  readonly lastValidBlockHeight: bigint;
  readonly amountInAtoms: bigint;
  readonly minOutAtoms: bigint;
  readonly expectedOutAtoms: bigint | null;
  readonly fairOutAtoms: bigint;
  readonly upperBoundAtoms: bigint;
  readonly programs: readonly string[];
  readonly receiptAccount: string;
  readonly receiptKind: 'token' | 'lamports';
  readonly unitLimit: number;
  readonly unitPrice: bigint | null;
}

const big = (v: unknown, what: string): bigint => {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === 'string' && /^[0-9]{1,30}$/.test(v)) return BigInt(v);
  return fail('payload', what);
};
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** The addresses the plane derives itself (SDK address helpers only, never its instruction builders). */
export async function swapAddresses(owner: string, traderAccount: string, market: Market) {
  const asset = SWAP_ASSETS[market];
  const traderWallet = String(await getPhoenixTraderWalletAddress(traderAccount as Parameters<typeof getPhoenixTraderWalletAddress>[0]));
  const ata = async (wallet: string, mint: string) => String(await getAssociatedTokenAccountAddress(address(wallet), mint as MintAddress));
  const ownerAtas = [await ata(owner, USDC_MINT), await ata(owner, WSOL_MINT), await ata(owner, PHOENIX_CANONICAL_MINT)];
  if (asset.mint) ownerAtas.push(await ata(owner, asset.mint));
  return { traderWallet, custody: asset.mint ? await ata(traderWallet, asset.mint) : null, ownerAtas };
}

/** The accounts the simulation must report: the owner, the trader, its wallet and custody, the owner's token accounts, every writable account. */
export async function swapWatchList(owner: string, traderAccount: string, market: Market, messageBytes: Uint8Array, tables: LookupTableContents): Promise<string[]> {
  const a = await swapAddresses(owner, traderAccount, market);
  const set = new Set<string>([owner, traderAccount, a.traderWallet, ...(a.custody ? [a.custody] : []), ...a.ownerAtas]);
  for (const ix of resolveMessage(messageBytes, tables).instructions) for (const acc of ix.accounts) if (acc.writable) set.add(acc.address);
  return [...set];
}

/** Section 3.4 check 1: the SDK's own plan validation, on the lookup-free form of the same message. */
async function sdkValidation(request: SwapCheckInput['request'], payload: SwapCheckInput['payload'], lookupFreeWire: string): Promise<void> {
  const body = JSON.stringify({ ...payload, transaction: lookupFreeWire });
  const replay = { async fetch() { return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }); } };
  try {
    await fetchCollateralSwapPlan(request, replay);
  } catch (e) {
    if (e instanceof CollateralSwapPlanError && e.reason === 'missing_attestation') return;
    fail('sdk', e instanceof CollateralSwapPlanError ? e.reason : 'plan validation failed');
  }
}

interface Ix { readonly programAddress: string; readonly accounts: readonly { readonly address: string; readonly signer: boolean; readonly writable: boolean }[]; readonly data: Uint8Array }

/** Section 3.4: every check. Throws SwapCheckError; returns the facts the operation freezes. */
export async function checkOwnerSwap(i: SwapCheckInput): Promise<CheckedSwap> {
  const asset = SWAP_ASSETS[i.market];
  const native = asset.mint === null;
  const p = i.payload;
  if (typeof p.transaction !== 'string' || p.transaction.length === 0) return fail('payload', 'transaction');
  const wire = new Uint8Array(Buffer.from(p.transaction, 'base64'));
  // Wire: compact signature count, empty signature slots, then the message.
  const sigCount = wire[0] ?? 0;
  if (sigCount !== 1 || wire.length < 1 + 64) return fail('signers', 'one signature slot expected');
  if (wire.subarray(1, 65).some((b) => b !== 0)) return fail('payload', 'the transaction is already signed');
  const messageBytes = wire.subarray(65);
  const lastValidBlockHeight = big(p.lastValidBlockHeight, 'lastValidBlockHeight');
  const amountIn = big(p.swapNativeAmountInAtoms, 'swapNativeAmountInAtoms');
  if (big(p.amountInAtoms, 'amountInAtoms') !== amountIn || amountIn !== BigInt(i.request.amountAtoms)) return fail('header', 'amount in differs from the request');
  const minOut = big(p.minAmountOutAtoms, 'minAmountOutAtoms');
  const expectedOut = p.expectedAmountOutAtoms === undefined || p.expectedAmountOutAtoms === null ? null : big(p.expectedAmountOutAtoms, 'expectedAmountOutAtoms');

  // Check 7: signers; check 8: lookup tables resolved and declared.
  let header;
  try { header = decodeMessage(messageBytes); } catch { return fail('payload', 'undecodable message'); }
  if (header.feePayer !== i.owner) fail('fee_payer', 'the owner must pay');
  if (header.signers.length !== 1 || header.signers[0] !== i.owner) fail('signers', 'the owner must be the only signer');
  const declared = Array.isArray(p.addressLookupTableAddresses) ? p.addressLookupTableAddresses.map(String) : [];
  if (header.lookupTables.length !== declared.length || header.lookupTables.some((t) => !declared.includes(t) || !i.lookupTables[t])) fail('lookup_tables', 'unresolved or undeclared lookup table');
  const ixs: readonly Ix[] = resolveMessage(messageBytes, i.lookupTables).instructions;

  // Check 1: the SDK's validation on the same instructions, every account inline.
  await sdkValidation(i.request, p, lookupFreeWireBase64(messageBytes, i.lookupTables));

  // Checks 2, 3 and 5: the sequence and the fixed accounts.
  const a = await swapAddresses(i.owner, i.traderAccount, i.market);
  const phxAt = ixs.findIndex((x) => x.programAddress === PHOENIX_PROGRAM);
  if (phxAt < 0 || ixs.filter((x) => x.programAddress === PHOENIX_PROGRAM).length !== 1) fail('sequence', 'exactly one Phoenix instruction');
  const phx = ixs[phxAt]!;
  const disc = native ? SWAP_DISCRIMINATORS.swapNative : SWAP_DISCRIMINATORS.swapSpotWithUsdc;
  if (phx.data.length < 25 || !same(phx.data.subarray(0, 8), disc)) fail('sequence', native ? 'not swap_native' : 'not swap_spot_with_usdc');
  const view = new DataView(phx.data.buffer, phx.data.byteOffset, phx.data.byteLength);
  if (phx.data[8] !== (i.direction === 'buy' ? 1 : 0)) fail('header', 'direction');
  if (view.getBigUint64(9, true) !== amountIn) fail('header', 'amount in');
  if (view.getBigUint64(17, true) !== minOut || minOut <= 0n) fail('header', 'min out');
  const phusdTemp = phx.accounts[9]?.address ?? fail('accounts', 'staging');
  const spotTemp = native ? null : (phx.accounts[10]?.address ?? fail('accounts', 'staging'));
  type Want = readonly [string, boolean, boolean];
  const prefix: readonly Want[] = native
    ? [[PHOENIX_PROGRAM, false, false], [PHOENIX_LOG_AUTHORITY, false, false], [PHOENIX_GLOBAL_CONFIGURATION, false, true], [PHOENIX_PERP_ASSET_MAP, false, true],
      [PHOENIX_GLOBAL_VAULT, false, true], [TOKEN_PROGRAM, false, false], [SYSTEM_PROGRAM, false, false], [PHOENIX_NATIVE_SOL_ACCOUNT, false, false],
      [i.owner, true, true], [phusdTemp, false, true], [i.traderAccount, false, true], [PHOENIX_WITHDRAW_QUEUE, false, true],
      [PHOENIX_GLOBAL_TRADER_INDEX[0]!, false, true], [PHOENIX_ACTIVE_TRADER_BUFFER[0]!, false, true]]
    : [[PHOENIX_PROGRAM, false, false], [PHOENIX_LOG_AUTHORITY, false, false], [PHOENIX_GLOBAL_CONFIGURATION, false, true], [PHOENIX_PERP_ASSET_MAP, false, true],
      [asset.mint!, false, false], [PHOENIX_GLOBAL_VAULT, false, true], [TOKEN_PROGRAM, false, false], [a.traderWallet, false, false],
      [i.owner, true, true], [phusdTemp, false, true], [spotTemp!, false, true], [i.traderAccount, false, true], [PHOENIX_WITHDRAW_QUEUE, false, true],
      [a.custody!, false, true], [PHOENIX_GLOBAL_TRADER_INDEX[0]!, false, true], [PHOENIX_ACTIVE_TRADER_BUFFER[0]!, false, true]];
  prefix.forEach(([addr, signer, writable], k) => {
    const got = phx.accounts[k];
    if (!got || got.address !== addr) fail('accounts', `Phoenix account ${k}`);
    if (got!.signer !== signer || got!.writable !== writable) fail('accounts', `Phoenix account ${k} role`);
  });
  // The route after the fixed accounts: never Phoenix itself, the trader or its wallet, nor a fixed staging role.
  for (const acc of phx.accounts.slice(prefix.length)) {
    if (acc.address === PHOENIX_PROGRAM || acc.address === i.traderAccount || acc.address === a.traderWallet || (a.custody && acc.address === a.custody)) fail('route', 'the route names a Phoenix account');
  }
  const temps = native ? [phusdTemp] : [phusdTemp, spotTemp!];
  if (new Set([...temps, i.owner, i.traderAccount]).size !== temps.length + 2) fail('accounts', 'staging accounts must be distinct');
  // A staging account is never one of the owner's own token accounts (it must be created in this transaction).
  if (temps.some((t) => a.ownerAtas.includes(t) || t === a.traderWallet || t === a.custody)) fail('accounts', 'a staging account is an existing account');

  // Every other instruction has an allowed shape, in its place.
  const budget: Ix[] = [];
  const created = new Set<string>();
  const closed = new Set<string>();
  let custodyCreates = 0;
  ixs.forEach((x, k) => {
    if (k === phxAt) return;
    if (x.programAddress === COMPUTE_BUDGET_PROGRAM) {
      if (k > phxAt || x.accounts.length) fail('shape', 'compute budget');
      budget.push(x);
      return;
    }
    if (x.programAddress === PARROT_PROGRAM) {
      const [payer, temp, mint, sys, tok, ...rest] = x.accounts;
      const mintOk = mint && (mint.address === PHOENIX_CANONICAL_MINT ? temp?.address === phusdTemp : !native && mint.address === asset.mint && temp?.address === spotTemp);
      if (k > phxAt || rest.length || !same(x.data, SWAP_DISCRIMINATORS.parrotCreateTempAccount) || payer?.address !== i.owner || !payer.signer || !payer.writable ||
        !temp?.writable || !mintOk || sys?.address !== SYSTEM_PROGRAM || tok?.address !== TOKEN_PROGRAM || created.has(temp.address)) fail('shape', 'Parrot temp account');
      created.add(temp!.address);
      return;
    }
    if (x.programAddress === ATA_PROGRAM) {
      // Only on an SPL buy: the custody account, as the SDK validates it.
      const [payer, ata, wallet, mint, sys, tok, ...rest] = x.accounts;
      if (native || i.direction !== 'buy' || k > phxAt || rest.length || x.data.length !== 1 || x.data[0] !== 1 || payer?.address !== i.owner || !payer.signer ||
        ata?.address !== a.custody || !ata.writable || wallet?.address !== a.traderWallet || mint?.address !== asset.mint || sys?.address !== SYSTEM_PROGRAM ||
        tok?.address !== TOKEN_PROGRAM || custodyCreates++ > 0) fail('shape', 'custody account create');
      return;
    }
    if (x.programAddress === TOKEN_PROGRAM) {
      // CloseAccount of a staging account back to the owner, after the swap.
      const [acc, dest, auth, ...rest] = x.accounts;
      if (k < phxAt || rest.length || x.data.length !== 1 || x.data[0] !== 9 || !acc || !temps.includes(acc.address) || dest?.address !== i.owner ||
        auth?.address !== i.owner || !auth.signer || closed.has(acc.address)) fail('shape', 'staging close');
      closed.add(acc!.address);
      return;
    }
    fail('shape', 'an instruction of another program');
  });
  if (temps.some((t) => !created.has(t) || !closed.has(t))) fail('shape', 'each staging account is created and closed once');
  if (!native && i.direction === 'buy' && custodyCreates !== 1) fail('shape', 'the custody create is missing');

  // Check 4: the floor from the chain mark.
  let fair: bigint;
  try {
    const perUnit = microUsdPerUnit(i.chainMark);
    checkMarkAgreement(perUnit, i.apiMarkUsd);
    fair = fairOut(i.direction, amountIn, perUnit, asset.decimals);
    checkMinOut(minOut, fair, expectedOut);
  } catch (e) {
    if (e instanceof SwapPriceError) return fail(e.reason === 'floor' || e.reason === 'slippage' ? 'floor' : 'mark', e.message);
    throw e;
  }
  // A receipt above fair x 1.03 is not credited (section 3.5): a min out above that bound could never settle.
  if (minOut > (fair * RECEIPT_UPPER_BPS) / 10_000n) fail('floor', 'min out is above the receipt bound');
  // Check 5 (budget).
  let limits;
  try { limits = checkSwapBudget(budget, i.requestedUnitPrice); } catch (e) {
    if (e instanceof SwapPriceError) return fail('budget', e.message);
    throw e;
  }

  // Check 6: the simulated effects of exactly these bytes, covering every writable account of the message.
  const receiptAccount = native ? i.traderAccount : a.custody!;
  const writable = [...new Set(ixs.flatMap((x) => x.accounts.filter((acc) => acc.writable).map((acc) => acc.address)))];
  checkEffects(i, { amountIn, minOut, receiptAccount, native, ownerSpend: BigInt(limits.unitLimit) * (limits.unitPrice ?? 0n) / 1_000_000n + SIGNATURE_FEE_LAMPORTS + OWNER_RENT_TOLERANCE_LAMPORTS, temps, custody: a.custody,
    // A transaction can change only the accounts it names: every writable one, plus the owner and the trader, is complete.
    required: [...new Set([...writable, i.owner, i.traderAccount])] });

  return {
    messageBytes: new Uint8Array(messageBytes), blockhash: header.blockhash, lastValidBlockHeight, amountInAtoms: amountIn, minOutAtoms: minOut,
    expectedOutAtoms: expectedOut, fairOutAtoms: fair, upperBoundAtoms: (fair * RECEIPT_UPPER_BPS) / 10_000n,
    programs: [...new Set(ixs.map((x) => x.programAddress))], receiptAccount, receiptKind: native ? 'lamports' : 'token',
    unitLimit: limits.unitLimit, unitPrice: limits.unitPrice,
  };
}

function checkEffects(i: SwapCheckInput, f: { amountIn: bigint; minOut: bigint; receiptAccount: string; native: boolean; ownerSpend: bigint; temps: readonly string[]; custody: string | null;
  required: readonly string[] }): void {
  const e = i.effects;
  if (!e.ok) fail('effects', 'the simulation failed');
  if (e.replacedBlockhash) fail('effects', 'the simulation replaced the blockhash');
  const by = new Map(e.accounts.map((x) => [x.address, x]));
  // The check asserts its own coverage: every writable account of the message, the owner and the trader, each read
  // before and after.
  for (const addr of f.required) {
    const x = by.get(addr);
    if (!x || x.before === 'missing' || x.after === 'missing') fail('effects', 'the simulation does not cover every account the swap can write');
  }
  const get = (addr: string) => {
    const x = by.get(addr);
    if (!x || x.before === 'missing' || x.after === 'missing') return fail('effects', 'an account is missing from the simulation');
    return x as { before: AccountView | null; after: AccountView | null };
  };
  for (const x of e.accounts) if (x.before === 'missing' || x.after === 'missing') fail('effects', 'incomplete simulation');
  // The owner pays the fees and at most the rent tolerance; the wallet stays a plain system account.
  const o = get(i.owner);
  if (!o.before || !o.after || o.after.owner !== SYSTEM_PROGRAM || o.after.dataLength !== 0) fail('effects', 'owner wallet');
  if (BigInt(o.before!.lamports) - BigInt(o.after!.lamports) > f.ownerSpend) fail('effects', 'the owner would pay more than fees and rent');
  // Every token account the owner holds keeps its authorities and loses no balance; staging accounts end closed.
  // An account of another program whose data names the owner (a stake account, a position) may not be written at
  // all (Fable audit H1): its value cannot be read here, and the route carries the owner's signature.
  const pinned = new Set([PHOENIX_GLOBAL_CONFIGURATION, PHOENIX_PERP_ASSET_MAP, PHOENIX_GLOBAL_VAULT, PHOENIX_WITHDRAW_QUEUE,
    PHOENIX_GLOBAL_TRADER_INDEX[0]!, PHOENIX_ACTIVE_TRADER_BUFFER[0]!, i.traderAccount]);
  for (const x of e.accounts) {
    const b = x.before as AccountView | null;
    const af = x.after as AccountView | null;
    // Any program, the token programs and System included: a mint the owner governs or a nonce account names the owner
    // too (Fable re-check R1).
    if (b && !b.token && !pinned.has(x.address) && b.namesOwner === true) {
      fail('effects', 'the swap writes an account that names the owner and is not a token account');
    }
    if (f.temps.includes(x.address)) {
      // Created in this transaction (absent before) and closed by its end.
      if (b !== null && (BigInt(b.lamports) !== 0n || b.token)) fail('effects', 'a staging account existed before the swap');
      if (af !== null && BigInt(af.lamports) !== 0n) fail('effects', 'a staging account stays open');
      continue;
    }
    const held = b?.token?.owner === i.owner || af?.token?.owner === i.owner;
    if (!held) continue;
    if (!b?.token || !af?.token) fail('effects', 'an owner token account is created or closed');
    const t0 = b!.token!; const t1 = af!.token!;
    if (t0.mint !== t1.mint || t0.owner !== t1.owner || t0.delegate !== t1.delegate || t0.delegatedAmount !== t1.delegatedAmount || t0.closeAuthority !== t1.closeAuthority || t0.state !== t1.state) {
      fail('effects', 'an owner token account changes authority');
    }
    if (BigInt(t1.amount) < BigInt(t0.amount)) fail('effects', 'an owner token balance drops');
  }
  // The trader: the quote and spot move exactly as the swap says; the receipt account carries the same delta.
  const t = get(i.traderAccount);
  const tb = t.before?.trader; const ta = t.after?.trader;
  if (!tb || !ta || tb === 'undecodable' || ta === 'undecodable') return fail('effects', 'the trader did not decode');
  const assetIndex = SWAP_ASSETS[i.market].assetIndex;
  const spot = (v: { spot: readonly { assetIndex: number; balance: string }[] }) => BigInt(v.spot.find((s) => s.assetIndex === assetIndex)?.balance ?? '0');
  const dSpot = spot(ta) - spot(tb);
  const dQuote = BigInt(ta.quoteLotCollateral) - BigInt(tb.quoteLotCollateral);
  if (tb.positionAuthority !== ta.positionAuthority) fail('effects', 'the position authority changes');
  if (i.direction === 'buy' ? (dQuote !== -f.amountIn || dSpot < f.minOut) : (dSpot !== -f.amountIn || dQuote < f.minOut)) fail('effects', 'the trader does not move as the swap says');
  const r = get(f.receiptAccount);
  const receipt = f.native
    ? BigInt(r.after?.lamports ?? '0') - BigInt(r.before?.lamports ?? '0')
    : BigInt(r.after?.token?.amount ?? '0') - BigInt(r.before?.token?.amount ?? '0');
  if (receipt !== dSpot) fail('effects', 'the receipt account does not carry the spot change');
}
