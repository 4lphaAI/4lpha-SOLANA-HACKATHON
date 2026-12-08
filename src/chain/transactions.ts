// Transaction helpers on @solana/kit only (no Rise, no Privy): compile a v0 message, hash it, decode it with its
// lookup tables resolved, and assemble a wire transaction from verified signatures. Nothing here signs or sends.
import { createHash } from 'node:crypto';
import {
  AccountRole,
  type Address,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  decompileTransactionMessage,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getTransactionEncoder,
  type Instruction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type SignatureBytes,
  type Transaction,
} from '@solana/kit';
import type { InspectableMessage, ResolvedInstruction } from '../signer/privy/types.ts';

export const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';
export const SYSTEM_PROGRAM = '11111111111111111111111111111111';
export const TX_SIZE_LIMIT = 1232;

export interface Lifetime {
  readonly blockhash: string;
  readonly lastValidBlockHeight: bigint;
}

/** Used only to size and simulate (the RPC replaces it); never signed. */
export const PLACEHOLDER_LIFETIME: Lifetime = { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 0n };

/** ComputeBudget SetComputeUnitLimit (2, u32) and SetComputeUnitPrice (3, u64 micro-lamports per unit). */
export function computeBudgetInstructions(unitLimit: number, unitPriceMicroLamports: bigint): Instruction[] {
  if (!Number.isInteger(unitLimit) || unitLimit <= 0 || unitLimit > 1_400_000) throw new RangeError('compute unit limit out of range');
  if (unitPriceMicroLamports < 0n || unitPriceMicroLamports >= 1n << 64n) throw new RangeError('compute unit price out of range');
  const limit = Buffer.alloc(5);
  limit.writeUInt8(2, 0);
  limit.writeUInt32LE(unitLimit, 1);
  const price = Buffer.alloc(9);
  price.writeUInt8(3, 0);
  price.writeBigUInt64LE(unitPriceMicroLamports, 1);
  return [
    { programAddress: address(COMPUTE_BUDGET_PROGRAM), accounts: [], data: new Uint8Array(limit) },
    { programAddress: address(COMPUTE_BUDGET_PROGRAM), accounts: [], data: new Uint8Array(price) },
  ];
}

export interface CompiledMessage {
  readonly messageBytes: Uint8Array;
  readonly lifetime: Lifetime;
  readonly size: number;
}

/** A v0 message without lookup tables, fee payer first. */
export function compileV0Message(feePayer: string, instructions: readonly Instruction[], lifetime: Lifetime): CompiledMessage {
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(feePayer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(
      { blockhash: lifetime.blockhash as Parameters<typeof setTransactionMessageLifetimeUsingBlockhash>[0]['blockhash'], lastValidBlockHeight: lifetime.lastValidBlockHeight },
      m,
    ),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const tx = compileTransaction(message);
  const messageBytes = new Uint8Array(tx.messageBytes);
  return { messageBytes, lifetime, size: wireSize(messageBytes) };
}

export const messageHashHex = (messageBytes: Uint8Array): string => createHash('sha256').update(messageBytes).digest('hex');

export interface DecodedMessage {
  readonly feePayer: string;
  /** Required signers, fee payer first. */
  readonly signers: readonly string[];
  readonly blockhash: string;
  readonly lookupTables: readonly string[];
}

/** Decodes the header facts of a compiled message; throws on garbage. */
export function decodeMessage(messageBytes: Uint8Array): DecodedMessage {
  const c = getCompiledTransactionMessageDecoder().decode(messageBytes);
  const signers = c.staticAccounts.slice(0, c.header.numSignerAccounts).map(String);
  const feePayer = signers[0];
  if (feePayer === undefined) throw new Error('message has no fee payer');
  const lookups = 'addressTableLookups' in c && Array.isArray(c.addressTableLookups) ? c.addressTableLookups : [];
  return { feePayer, signers, blockhash: String(c.lifetimeToken), lookupTables: lookups.map((l) => String(l.lookupTableAddress)) };
}

/** Lookup tables resolved by the caller through the plane's RPC: table address to its addresses, in order. */
export type LookupTableContents = Readonly<Record<string, readonly string[]>>;

/** The message with every instruction account resolved (lookup tables included), for the inspector. */
export function resolveMessage(messageBytes: Uint8Array, tables: LookupTableContents): InspectableMessage {
  const c = getCompiledTransactionMessageDecoder().decode(messageBytes);
  const header = decodeMessage(messageBytes);
  const addressesByLookupTableAddress: Record<Address, Address[]> = {};
  for (const t of header.lookupTables) {
    const contents = tables[t];
    if (!contents) throw new Error('lookup table not resolved');
    addressesByLookupTableAddress[address(t)] = contents.map((a) => address(a));
  }
  const message = decompileTransactionMessage(c, { addressesByLookupTableAddress });
  const list: readonly Instruction[] = message.instructions;
  const instructions: ResolvedInstruction[] = list.map((ix: Instruction) => ({
    programAddress: String(ix.programAddress),
    accounts: (ix.accounts ?? []).map((a: { readonly address: Address; readonly role: AccountRole }) => ({
      address: String(a.address),
      signer: a.role === AccountRole.READONLY_SIGNER || a.role === AccountRole.WRITABLE_SIGNER,
      writable: a.role === AccountRole.WRITABLE || a.role === AccountRole.WRITABLE_SIGNER,
    })),
    data: new Uint8Array(ix.data ?? new Uint8Array()),
  }));
  return { feePayer: header.feePayer, signers: header.signers, instructions };
}

function transactionOf(messageBytes: Uint8Array, signatures: ReadonlyMap<string, SignatureBytes | null>): Transaction {
  const { signers } = decodeMessage(messageBytes);
  const sigs: Record<Address, SignatureBytes | null> = {};
  for (const s of signers) sigs[address(s)] = signatures.get(s) ?? null;
  return { messageBytes: messageBytes as unknown as Transaction['messageBytes'], signatures: sigs } as Transaction;
}

/**
 * The same message with every lookup-table account written inline (no lookup tables), as an unsigned wire
 * transaction, base64. For VALIDATION ONLY (docs/specs/owner-swaps.md section 3.4 check 1): the Rise SDK's plan
 * check reads instruction accounts from the static keys only, so it refuses an owner-signed swap whose mint and
 * System program come from a lookup table. The bytes the owner signs are never these.
 */
export function lookupFreeWireBase64(messageBytes: Uint8Array, tables: LookupTableContents): string {
  const resolved = resolveMessage(messageBytes, tables);
  const header = decodeMessage(messageBytes);
  const instructions: Instruction[] = resolved.instructions.map((ix) => ({
    programAddress: address(ix.programAddress),
    accounts: ix.accounts.map((a) => ({
      address: address(a.address),
      role: a.signer ? (a.writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : a.writable ? AccountRole.WRITABLE : AccountRole.READONLY,
    })),
    data: ix.data,
  }));
  const flat = compileV0Message(header.feePayer, instructions, { blockhash: header.blockhash, lastValidBlockHeight: 0n });
  return unsignedWireBase64(flat.messageBytes);
}

/** The unsigned wire transaction (empty signature slots), base64: what Privy is asked to sign. */
export function unsignedWireBase64(messageBytes: Uint8Array): string {
  return getBase64EncodedWireTransaction(transactionOf(messageBytes, new Map()));
}

/** The wire transaction from the local message and signatures keyed by signer address; every signer must sign. */
export function assembleWire(messageBytes: Uint8Array, signatures: ReadonlyMap<string, SignatureBytes>): Uint8Array {
  const { signers } = decodeMessage(messageBytes);
  for (const s of signers) if (!signatures.has(s)) throw new Error('missing signature');
  return new Uint8Array(getTransactionEncoder().encode(transactionOf(messageBytes, signatures)));
}

function wireSize(messageBytes: Uint8Array): number {
  return getTransactionEncoder().encode(transactionOf(messageBytes, new Map())).length;
}
