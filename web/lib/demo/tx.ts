// Demo transactions: real v0 wire bytes, so the app's own review, browser checks and wallet step run unchanged, but
// never sendable. Every demo message uses DEMO_BLOCKHASH (a fixed placeholder that is no recent blockhash), the demo
// owner (no key exists for it) as fee payer and only signer, and is only ever "signed" with the demo wallet's digest
// placeholder, which is not an Ed25519 signature. Agent owner operations are built by the web's own transaction check
// (web/lib/agent/verify.ts expectedOwnerInstructions and compileOwnerMessage), so they are exactly the instructions the
// browser check (web/lib/agent/template.ts) and the server check accept; their template is taken from the decoded
// message, as the plane does. Owner swaps follow web/lib/agent/swap.ts checkSwapMessage, without lookup tables.
import {
  AccountRole, address, appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, getTransactionDecoder,
  getTransactionEncoder, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, type Blockhash, type Instruction,
} from "@solana/kit";
import { createHash } from "node:crypto";
import {
  COMPUTE_BUDGET_PROGRAM, decodeOwnerMessage, PHOENIX_ACTIVE_TRADER_BUFFER, PHOENIX_CANONICAL_MINT, PHOENIX_GLOBAL_CONFIGURATION,
  PHOENIX_GLOBAL_TRADER_INDEX, PHOENIX_GLOBAL_VAULT, PHOENIX_LOG_AUTHORITY, PHOENIX_PERP_ASSET_MAP, PHOENIX_PROGRAM, PHOENIX_WITHDRAW_QUEUE,
  SYSTEM_PROGRAM, TOKEN_PROGRAM, type Meta,
} from "../agent/message";
import { compileOwnerMessage, expectedOwnerInstructions, type OwnerIntent } from "../agent/verify";
import { PARROT_PROGRAM, PHOENIX_NATIVE_SOL_ACCOUNT, SWAP_ASSETS, SWAP_DISCRIMINATORS, type SwapMarket } from "../agent/swap";
import { base58 } from "./address";

/** base58 of the 32 ASCII bytes "4lpha-demo-blockhash-not-recent!": shaped like a blockhash, never a recent one. */
export const DEMO_BLOCKHASH = base58(Uint8Array.from(Buffer.from("4lpha-demo-blockhash-not-recent!", "utf8")));
export const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const OWNER_UNIT_LIMIT = 200_000;
const OWNER_UNIT_PRICE = 100_000n;
const SWAP_UNIT_LIMIT = 1_000_000;
const SWAP_UNIT_PRICE = 500_000n;

export interface DemoIx {
  readonly label: string;
  readonly programId: string;
  readonly accounts: readonly Meta[];
  readonly data: Uint8Array;
}

/** A deterministic placeholder account for a role in an operation (32 bytes of a hash; no key is held for it). */
export function placeholder(seed: string): string {
  return base58(Uint8Array.from(createHash("sha256").update("4lpha-demo-account:" + seed).digest()));
}

const ro = (a: string): Meta => ({ address: a, signer: false, writable: false });
const rw = (a: string): Meta => ({ address: a, signer: false, writable: true });
const signer = (a: string): Meta => ({ address: a, signer: true, writable: true });

function u32le(n: number) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}
function u64le(n: bigint) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
}
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

function budget(limit: number, price: bigint): DemoIx[] {
  return [
    { label: "compute unit limit", programId: COMPUTE_BUDGET_PROGRAM, accounts: [], data: cat(Uint8Array.of(2), u32le(limit)) },
    { label: "compute unit price", programId: COMPUTE_BUDGET_PROGRAM, accounts: [], data: cat(Uint8Array.of(3), u64le(price)) },
  ];
}

function toInstruction(ix: DemoIx): Instruction {
  return {
    programAddress: address(ix.programId),
    accounts: ix.accounts.map((m) => ({
      address: address(m.address),
      role: m.signer ? (m.writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : m.writable ? AccountRole.WRITABLE : AccountRole.READONLY,
    })),
    data: ix.data,
  } as Instruction;
}

function wireOf(owner: string, messageBytes: Uint8Array): string {
  type Tx = Parameters<ReturnType<typeof getTransactionEncoder>["encode"]>[0];
  const wire = getTransactionEncoder().encode({ messageBytes, signatures: { [owner]: null } } as unknown as Tx);
  return Buffer.from(wire).toString("base64");
}

export interface DemoTx {
  wireBase64: string;
  messageBase64: string;
  messageBytes: Uint8Array;
}

/** Compiles instructions to an unsigned v0 wire transaction (one empty signature slot, the owner's). */
export function compile(owner: string, ixs: readonly DemoIx[]): DemoTx {
  const message = appendTransactionMessageInstructions(
    ixs.map(toInstruction),
    setTransactionMessageLifetimeUsingBlockhash({ blockhash: DEMO_BLOCKHASH as Blockhash, lastValidBlockHeight: 0n }, setTransactionMessageFeePayer(address(owner), createTransactionMessage({ version: 0 }))),
  );
  const messageBytes = new Uint8Array(compileTransaction(message).messageBytes);
  return { wireBase64: wireOf(owner, messageBytes), messageBase64: Buffer.from(messageBytes).toString("base64"), messageBytes };
}

/** A manual order, deposit or withdrawal: compute budget plus a memo naming the demo operation. */
export function manualTx(owner: string, operationId: string, summary: string): DemoTx {
  return compile(owner, [
    ...budget(OWNER_UNIT_LIMIT, OWNER_UNIT_PRICE),
    { label: "demo memo", programId: MEMO_PROGRAM, accounts: [signer(owner)], data: new TextEncoder().encode("4lpha demo " + operationId + ": " + summary.slice(0, 120)) },
  ]);
}

export interface OwnerOpTx extends DemoTx {
  /** expected.instructions[txId], from the decoded message (merged roles), as the plane's template. */
  template: { programId: string; accounts: Meta[]; dataBase64: string; kind: string; named: Record<string, string> }[];
}

/** Deploy, withdraw or revoke, built exactly as the web's own check derives it for this intent. */
export async function ownerOpTx(intent: OwnerIntent): Promise<OwnerOpTx> {
  const ixs = await expectedOwnerInstructions(intent, OWNER_UNIT_LIMIT, OWNER_UNIT_PRICE);
  const messageBytes = compileOwnerMessage(intent.owner, ixs, DEMO_BLOCKHASH);
  const decoded = decodeOwnerMessage(messageBytes);
  const template = decoded.instructions.map((ix, i) => ({
    programId: ix.programAddress,
    accounts: ix.accounts.map((a) => ({ ...a })),
    dataBase64: Buffer.from(ix.data).toString("base64"),
    kind: ixs[i]?.label ?? "instruction",
    named: {},
  }));
  return { wireBase64: wireOf(intent.owner, messageBytes), messageBase64: Buffer.from(messageBytes).toString("base64"), messageBytes, template };
}

function trader(owner: string) {
  return placeholder("trader:" + owner);
}

/** Owner-signed swap (Arbitrage): the layout web/lib/agent/swap.ts checkSwapMessage requires, without lookup tables. */
export function swapTx(owner: string, operationId: string, market: SwapMarket, direction: "buy" | "sell", amountInAtoms: bigint, minOutAtoms: bigint): DemoTx {
  const asset = SWAP_ASSETS[market];
  const native = asset.mint === null;
  const stagingCanonical = placeholder("staging-canonical:" + operationId);
  const stagingSpot = placeholder("staging-spot:" + operationId);
  const traderAccount = trader(owner);
  const staging = native ? [stagingCanonical] : [stagingCanonical, stagingSpot];
  const mintOf: Record<string, string> = { [stagingCanonical]: PHOENIX_CANONICAL_MINT, ...(native ? {} : { [stagingSpot]: asset.mint! }) };
  const parrots: DemoIx[] = staging.map((t) => ({
    label: "Parrot create temp account",
    programId: PARROT_PROGRAM,
    accounts: [signer(owner), rw(t), ro(mintOf[t]!), ro(SYSTEM_PROGRAM), ro(TOKEN_PROGRAM)],
    data: SWAP_DISCRIMINATORS.parrotCreateTempAccount,
  }));
  const data = cat(native ? SWAP_DISCRIMINATORS.swapNative : SWAP_DISCRIMINATORS.swapSpotWithUsdc, Uint8Array.of(direction === "buy" ? 1 : 0), u64le(amountInAtoms), u64le(minOutAtoms));
  const accounts: Meta[] = native
    ? [ro(PHOENIX_PROGRAM), ro(PHOENIX_LOG_AUTHORITY), ro(PHOENIX_GLOBAL_CONFIGURATION), ro(PHOENIX_PERP_ASSET_MAP), rw(PHOENIX_GLOBAL_VAULT), ro(TOKEN_PROGRAM), ro(SYSTEM_PROGRAM), rw(PHOENIX_NATIVE_SOL_ACCOUNT), signer(owner), rw(stagingCanonical), rw(traderAccount), rw(PHOENIX_WITHDRAW_QUEUE), rw(PHOENIX_GLOBAL_TRADER_INDEX[0]!), rw(PHOENIX_ACTIVE_TRADER_BUFFER[0]!)]
    : [ro(PHOENIX_PROGRAM), ro(PHOENIX_LOG_AUTHORITY), ro(PHOENIX_GLOBAL_CONFIGURATION), ro(PHOENIX_PERP_ASSET_MAP), ro(asset.mint!), rw(PHOENIX_GLOBAL_VAULT), ro(TOKEN_PROGRAM), ro(placeholder("trader-wallet:" + owner)), signer(owner), rw(stagingCanonical), rw(stagingSpot), rw(traderAccount), rw(PHOENIX_WITHDRAW_QUEUE), rw(placeholder("custody:" + owner)), rw(PHOENIX_GLOBAL_TRADER_INDEX[0]!), rw(PHOENIX_ACTIVE_TRADER_BUFFER[0]!)];
  const phx: DemoIx = { label: native ? "swap_native" : "swap_spot_with_usdc", programId: PHOENIX_PROGRAM, accounts, data };
  const closes: DemoIx[] = staging.map((t) => ({ label: "Close staging account", programId: TOKEN_PROGRAM, accounts: [rw(t), rw(owner), signer(owner)], data: Uint8Array.of(9) }));
  return compile(owner, [...budget(SWAP_UNIT_LIMIT, SWAP_UNIT_PRICE), ...parrots, phx, ...closes]);
}

/** The message bytes of a signed wire, or null when it does not decode. */
export function messageOfWire(wireBase64: string): Uint8Array | null {
  try {
    return new Uint8Array(getTransactionDecoder().decode(Uint8Array.from(Buffer.from(wireBase64, "base64"))).messageBytes);
  } catch {
    return null;
  }
}

/** The signature slots of a signed wire (address to 64 bytes or null). */
export function signaturesOfWire(wireBase64: string): Record<string, Uint8Array | null> | null {
  try {
    const tx = getTransactionDecoder().decode(Uint8Array.from(Buffer.from(wireBase64, "base64")));
    return Object.fromEntries(Object.entries(tx.signatures).map(([k, v]) => [k, v ? new Uint8Array(v) : null]));
  } catch {
    return null;
  }
}

/** The digest the demo wallet puts in place of a signature (web/lib/demo/wallet.ts demoSignature). */
export function demoSignatureOf(messageBytes: Uint8Array): Uint8Array {
  return Uint8Array.from(createHash("sha512").update(Buffer.concat([Buffer.from("4lpha demo signature, not valid on Solana\n", "utf8"), Buffer.from(messageBytes)])).digest());
}
