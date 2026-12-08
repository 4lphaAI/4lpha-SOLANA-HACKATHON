// Server side of the owner-signed swap check (Arbitrage). Independent of the plane: the agent is read with the
// caller's session, the lookup tables come from the web app's own RPC, every address is derived here, the fair price
// comes from Phoenix's public mark, and a simulation on the web RPC bounds what the owner's wallet can lose. Then the
// exact signed bytes are broadcast once. Nothing here signs.
import { getAssociatedTokenAccountAddress, getPhoenixTraderSubaccountAddress, getPhoenixTraderWalletAddress, type Authority, type MintAddress } from '@ellipsis-labs/rise';
import { address, getBase58Decoder, getPublicKeyFromAddress, getTransactionDecoder, getTransactionEncoder, verifySignature, type SignatureBytes } from '@solana/kit';
import { checkSwapVariant, decodeSwapWire } from '@4lpha/phoenix-manual/solflare-swap';
import { fail, OwnerCheckError, PHOENIX_CANONICAL_MINT, sameBytes, USDC_MINT } from './message';
import {
  checkSwapMessage, isSwapMarket, swapAmountCap, swapDirection, swapLookupTableAddresses, swapPhaseOk, SWAP_ASSETS, USDC_DECIMALS,
  type LookupTables, type SwapKind, type SwapMarket,
} from './swap';
import type { AgentView } from './types';

export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
/** The web's own floor against Phoenix's mark: wider than the plane's 200 bps (another read, another moment). */
export const SERVER_FLOOR_BPS = 300n;
/** A mark older than this is not used for the floor (fail closed). */
export const MARK_MAX_AGE_MS = 120_000;
/** The owner's lamports may drop by the fee, the priority fee and at most this much rent (Phoenix's custody account). */
export const OWNER_RENT_TOLERANCE_LAMPORTS = 3_000_000n;
const SIGNATURE_FEE_LAMPORTS = 5_000n;
const MAX_WIRE = 1644;

export class SwapRefusal extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string) {
    super(message);
  }
}

export interface SwapIntent {
  readonly kind: SwapKind;
  readonly owner: string;
  readonly agentId: string;
}

/** One account as the RPC returns it (null: absent). Token amount read from the SPL layout when it is a token account. */
export interface AccountState {
  readonly lamports: bigint;
  readonly tokenAmount: bigint | null;
}

export interface SwapRpc {
  /** Each lookup table's addresses at confirmed, from the web RPC. */
  lookupTables(addresses: readonly string[]): Promise<LookupTables>;
  /** The accounts now, at confirmed. */
  accounts(addresses: readonly string[]): Promise<readonly (AccountState | null)[]>;
  /** Simulates the exact wire (no blockhash replacement) and returns the same accounts after it. */
  simulateWithAccounts(wire: string, addresses: readonly string[]): Promise<{ err: unknown; accounts: readonly (AccountState | null)[] }>;
  send(wire: string): Promise<string>;
}

export interface SwapDeps {
  readonly rpc: SwapRpc;
  /** The agent, read from the plane with the caller's own session (null: not the caller's or unknown). */
  readAgent(agentId: string): Promise<AgentView | null>;
  /** Phoenix's mark for the market, with its time (ms). */
  mark(market: SwapMarket): Promise<{ price: number; timestampMs: number } | null>;
  now(): number;
  /** Hands a Solflare-changed swap to the plane, which binds it and relays it once (ruling 12, as for owner actions). */
  submit?: (operationId: string, signedWire: string) => Promise<{ signature: string }>;
}

function fromBase64(s: string): Uint8Array {
  return new Uint8Array(Buffer.from(s, 'base64'));
}

function decodeWire(wire: unknown) {
  if (typeof wire !== 'string' || !wire.length || wire.length > MAX_WIRE || !/^[A-Za-z0-9+/]*={0,2}$/.test(wire)) throw new SwapRefusal('Invalid request.');
  try { return getTransactionDecoder().decode(fromBase64(wire)); } catch { throw new SwapRefusal('Invalid transaction.'); }
}

/** Fair output for the input at the mark, in atoms of the output (USDC micro for a sale). */
export function fairOut(direction: 'buy' | 'sell', market: SwapMarket, amountInAtoms: bigint, markPrice: number): bigint {
  if (!Number.isFinite(markPrice) || markPrice <= 0) return fail('no usable mark');
  const decimals = SWAP_ASSETS[market].decimals;
  // The mark in micro-USD per whole token, as an integer (6 decimals are enough for every pinned market).
  const microUsd = BigInt(Math.round(markPrice * 1e6));
  if (microUsd <= 0n) return fail('no usable mark');
  return direction === 'buy'
    ? (amountInAtoms * 10n ** BigInt(decimals)) / microUsd
    : (amountInAtoms * microUsd) / 10n ** BigInt(decimals) / 10n ** BigInt(6 - USDC_DECIMALS);
}

/** The owner's own token accounts the swap must never debit, and the derived trader addresses. */
export async function ownerSwapAddresses(owner: string, market: SwapMarket) {
  const trader = String(await getPhoenixTraderSubaccountAddress({ authority: owner as Authority, traderPdaIndex: 0, subaccountIndex: 0 }));
  const mint = SWAP_ASSETS[market].mint;
  const traderWallet = mint ? String(await getPhoenixTraderWalletAddress(trader as Parameters<typeof getPhoenixTraderWalletAddress>[0])) : null;
  const ata = async (wallet: string, m: string) => String(await getAssociatedTokenAccountAddress(address(wallet), m as MintAddress));
  const ownerAtas = [await ata(owner, USDC_MINT), await ata(owner, WSOL_MINT), await ata(owner, PHOENIX_CANONICAL_MINT), ...(mint ? [await ata(owner, mint)] : [])];
  return { trader, traderWallet, custody: traderWallet && mint ? await ata(traderWallet, mint) : null, ownerAtas };
}

/** The independent check of one swap message; returns the facts. Throws OwnerCheckError or SwapRefusal. */
export async function checkSwapOnServer(intent: SwapIntent, messageBytes: Uint8Array, wire: string, d: SwapDeps) {
  const agent = await d.readAgent(intent.agentId);
  if (!agent || agent.owner !== intent.owner || agent.agentId !== intent.agentId) throw new SwapRefusal('Sign in with this wallet first.', 401, 'unauthorized');
  if (!isSwapMarket(agent.market)) return fail('unknown market');
  if (!swapPhaseOk(agent, intent.kind)) return fail(intent.kind === 'swap_in' ? 'the agent is not waiting for the swap in' : 'the agent is not waiting for the swap back');
  const market = agent.market;
  const direction = swapDirection(intent.kind);
  const tables = await d.rpc.lookupTables(swapLookupTableAddresses(messageBytes));
  const facts = checkSwapMessage(messageBytes, tables, { owner: intent.owner, direction, market });
  if (facts.amountInAtoms > swapAmountCap(agent, intent.kind)) fail(intent.kind === 'swap_in' ? 'the swap is larger than your deposit' : 'the swap sells more than the agent bought');
  const derived = await ownerSwapAddresses(intent.owner, market);
  if (facts.traderAccount !== derived.trader) fail('the swap is not on your main Phoenix account');
  if (facts.traderWallet !== derived.traderWallet || facts.custody !== derived.custody) fail('the custody account differs');
  if (facts.staging.some((s) => derived.ownerAtas.includes(s))) fail('a staging account is one of your token accounts');
  // The floor, against Phoenix's own mark.
  const mark = await d.mark(market);
  if (!mark || d.now() - mark.timestampMs > MARK_MAX_AGE_MS) throw new SwapRefusal('Phoenix prices are out of date right now. Try again shortly.', 503);
  const fair = fairOut(direction, market, facts.amountInAtoms, mark.price);
  if (facts.minOutAtoms * 10_000n < fair * (10_000n - SERVER_FLOOR_BPS)) fail('the minimum out is below the price floor');
  // What the owner's wallet may lose: the fee, the priority fee and the custody rent; never a token balance.
  const watch = [intent.owner, ...derived.ownerAtas];
  const before = await d.rpc.accounts(watch);
  const sim = await d.rpc.simulateWithAccounts(wire, watch);
  if (sim.err !== null && sim.err !== undefined) throw new SwapRefusal('The swap failed its simulation on the network. Review it again.');
  if (sim.accounts.length !== watch.length || before.length !== watch.length) fail('the simulation did not report every account');
  const priority = (BigInt(facts.unitLimit) * facts.unitPrice + 999_999n) / 1_000_000n;
  const ownerBefore = before[0]?.lamports ?? fail('owner account missing');
  const ownerAfter = sim.accounts[0]?.lamports ?? fail('owner account missing');
  if (ownerBefore - ownerAfter > SIGNATURE_FEE_LAMPORTS + priority + OWNER_RENT_TOLERANCE_LAMPORTS) fail('the swap takes more SOL from your wallet than its fees');
  watch.slice(1).forEach((_, i) => {
    const pre = before[i + 1], post = sim.accounts[i + 1];
    if (pre?.tokenAmount != null && (post?.tokenAmount ?? 0n) < pre.tokenAmount) fail('the swap moves tokens out of your wallet');
  });
  return { facts, market, direction, fair, tables };
}

export async function checkSwapUnsigned(intent: SwapIntent, wire: unknown, d: SwapDeps) {
  const tx = decodeWire(wire);
  if (Object.values(tx.signatures).some(Boolean)) throw new SwapRefusal('The transaction is already signed.');
  await checkSwapOnServer(intent, new Uint8Array(tx.messageBytes), wire as string, d);
  return { ok: true as const, unitsConsumed: null };
}

/**
 * A swap Solflare changed (Lighthouse assertions and their compute units, as for owner actions under ruling 12):
 * the reviewed bytes pass the whole check, the returned message is exactly their Lighthouse variant, the owner signed
 * it and it simulates; then the plane binds it and relays it once (POST /v1/operations/:id/submit).
 */
async function checkChangedSwapAndSubmit(intent: SwapIntent, reviewed: Uint8Array, signedWire: string, d: SwapDeps, refusedCode: string,
  operationId: unknown, submit: SwapDeps['submit']) {
  if (!submit || typeof operationId !== 'string' || !/^op_[0-9a-f-]{36}$/.test(operationId)) {
    throw new SwapRefusal('Your wallet changed this swap and this server cannot relay it. Nothing was sent.', 400, refusedCode);
  }
  const unsigned = Buffer.from(getTransactionEncoder().encode({ messageBytes: reviewed as never, signatures: { [intent.owner]: null } as never })).toString('base64');
  const { market, tables } = await checkSwapOnServer(intent, reviewed, unsigned, d);
  let actual: ReturnType<typeof decodeSwapWire>;
  try {
    actual = decodeSwapWire(signedWire, intent.owner, true);
    await checkSwapVariant(reviewed, actual.messageBytes, intent.owner, SWAP_ASSETS[market].mint, tables);
  } catch {
    throw new SwapRefusal('Your wallet changed this swap in a way 4lpha does not accept. Nothing was sent.', 400, refusedCode);
  }
  const sig = actual.tx.signatures[intent.owner as keyof typeof actual.tx.signatures] as SignatureBytes | null | undefined;
  if (!sig || !(await verifySignature(await getPublicKeyFromAddress(address(intent.owner)), sig, actual.messageBytes))) {
    throw new SwapRefusal('The owner signature is invalid. Nothing was sent.', 400, refusedCode);
  }
  const sim = await d.rpc.simulateWithAccounts(signedWire, [intent.owner]);
  if (sim.err !== null && sim.err !== undefined) throw new SwapRefusal('The swap your wallet returned fails its simulation. Nothing was sent.', 400, refusedCode);
  const signature = getBase58Decoder().decode(sig);
  const r = await submit(operationId, signedWire);
  if (r.signature !== signature) throw new SwapRefusal('The server bound another signature. Check the swap before signing again.', 502);
  return { signature, submitted: true as const };
}

/** The signed swap: the reviewed bytes (or Solflare's checked variant of them), checked again, signed by the owner alone, sent once. */
export async function checkSwapSignedAndSend(intent: SwapIntent, reviewedMessageBase64: unknown, signedWire: unknown, d: SwapDeps, refusedCode: string,
  operationId?: unknown) {
  const tx = decodeWire(signedWire);
  if (typeof reviewedMessageBase64 !== 'string' || reviewedMessageBase64.length > MAX_WIRE) throw new SwapRefusal('Invalid request.');
  const messageBytes = new Uint8Array(tx.messageBytes);
  const reviewed = fromBase64(reviewedMessageBase64);
  if (!sameBytes(messageBytes, reviewed)) return checkChangedSwapAndSubmit(intent, reviewed, signedWire as string, d, refusedCode, operationId, d.submit);
  await checkSwapOnServer(intent, messageBytes, signedWire as string, d);
  const keys = Object.keys(tx.signatures);
  const sig = tx.signatures[intent.owner as keyof typeof tx.signatures] as SignatureBytes | null | undefined;
  if (keys.length !== 1 || keys[0] !== intent.owner || !sig) throw new SwapRefusal('The owner signature is missing. Nothing was sent.');
  if (!(await verifySignature(await getPublicKeyFromAddress(address(intent.owner)), sig, messageBytes))) {
    throw new SwapRefusal('The owner signature is invalid. Nothing was sent.');
  }
  const signature = getBase58Decoder().decode(sig);
  const sent = await d.rpc.send(signedWire as string);
  if (sent !== signature) throw new SwapRefusal('The network answered with another signature.', 502);
  return { signature };
}

export { OwnerCheckError };
