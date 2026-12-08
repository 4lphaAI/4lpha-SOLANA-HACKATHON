// Rise-free helpers shared by the browser check (template.ts) and the server check (verify.ts): pinned program ids and
// exchange accounts, instruction discriminators and the v0 message decoder. Nothing here signs or sends.
import { AccountRole, decompileTransactionMessage, getCompiledTransactionMessageDecoder, type Instruction } from '@solana/kit';

export const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';
export const SYSTEM_PROGRAM = '11111111111111111111111111111111';
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const PHOENIX_PROGRAM = 'EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih';
export const PHOENIX_LOG_AUTHORITY = 'GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS';
export const PHOENIX_GLOBAL_CONFIGURATION = '2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ';
export const EMBER_PROGRAM = 'EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy';
export const EMBER_STATE = '6ur7v6AXNpnHeEb6xuk7PyezvZ1i5GrgYyWZkNCpzbRz';
export const EMBER_VAULT = 'FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq';
export const PHOENIX_CANONICAL_MINT = 'PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A';
export const PHOENIX_GLOBAL_VAULT = 'csZXgw2G58hbiWc9ndxaxrQVYVvqdXgQzYLuznEzHJu';
export const PHOENIX_PERP_ASSET_MAP = '2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC';
export const PHOENIX_WITHDRAW_QUEUE = '3c3NTwpg7yW91FxijkHBXwVH1xUifun3Z8TC5eW5Si3K';
export const PHOENIX_GLOBAL_TRADER_INDEX: readonly string[] = ['HCrPXLByGqRh2szQi3gj7oRdRVBNi1gccAyn4CQCT3HK'];
export const PHOENIX_ACTIVE_TRADER_BUFFER: readonly string[] = ['2U32rSzzrQS3eVmGHsnbw5kcqKF3wQXpHGd3hMq5YJok'];

/** Every program an owner transaction may contain. Pinned here: the plane's `expected.programs` is never trusted. */
export const OWNER_PROGRAMS: readonly string[] = [COMPUTE_BUDGET_PROGRAM, ATA_PROGRAM, TOKEN_PROGRAM, EMBER_PROGRAM, PHOENIX_PROGRAM];

const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map((b) => parseInt(b, 16)));
/** The first 8 bytes of sha256("global:<name>"), recorded at G2 and G7 and re-derived by the tests. */
export const DISCRIMINATORS = Object.freeze({
  depositFunds: hex('ca2734d33514fa58'),
  withdrawFunds: hex('f1241d6fd01f68d9'),
  delegateTrader: hex('03a4c06a775b7ae0'),
  updateTraderPreferenceBits: hex('03f9759eed1f5a99'),
  emberDeposit: hex('f223c68952e1f2b6'),
  emberWithdraw: hex('b712469c946da122'),
});
export const POSITION_AUTHORITY_SWAP = 1;
/** The owner pays at most limit x price; the same caps the plane pins. */
export const MAX_OWNER_UNIT_LIMIT = 600_000;
export const MAX_OWNER_UNIT_PRICE_MICRO_LAMPORTS = 200_000n;
export const U64_LIMIT = 1n << 64n;

export class OwnerCheckError extends Error {
  override readonly name = 'OwnerCheckError';
}
export const fail = (detail: string): never => {
  throw new OwnerCheckError(detail);
};

export interface Meta {
  readonly address: string;
  readonly signer: boolean;
  readonly writable: boolean;
}
export interface ExpectedIx {
  readonly label: string;
  readonly programId: string;
  readonly accounts: readonly Meta[];
  readonly data: Uint8Array;
}
export interface ResolvedIx {
  readonly programAddress: string;
  readonly accounts: readonly Meta[];
  readonly data: Uint8Array;
}

export const sameBytes = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

/** The message's compute budget: two instructions first, limit then price, each within the owner caps. */
export function readComputeBudget(instructions: readonly ResolvedIx[]): { unitLimit: number; unitPrice: bigint } {
  const [a, b] = instructions;
  if (!a || !b || a.programAddress !== COMPUTE_BUDGET_PROGRAM || b.programAddress !== COMPUTE_BUDGET_PROGRAM) return fail('compute budget missing');
  if (a.accounts.length || b.accounts.length || a.data.length !== 5 || a.data[0] !== 2 || b.data.length !== 9 || b.data[0] !== 3) return fail('compute budget malformed');
  const unitLimit = new DataView(a.data.buffer, a.data.byteOffset, 5).getUint32(1, true);
  const unitPrice = new DataView(b.data.buffer, b.data.byteOffset, 9).getBigUint64(1, true);
  if (unitLimit <= 0 || unitLimit > MAX_OWNER_UNIT_LIMIT) fail('compute unit limit above the owner cap');
  if (unitPrice > MAX_OWNER_UNIT_PRICE_MICRO_LAMPORTS) fail('compute unit price above the owner cap');
  return { unitLimit, unitPrice };
}

export interface DecodedOwnerMessage {
  readonly feePayer: string;
  readonly signers: readonly string[];
  readonly blockhash: string;
  readonly lookupTables: number;
  readonly instructions: readonly ResolvedIx[];
}

/** Decodes a v0 message without lookup tables into resolved instructions. Throws OwnerCheckError on anything else. */
export function decodeOwnerMessage(messageBytes: Uint8Array): DecodedOwnerMessage {
  let c;
  try {
    c = getCompiledTransactionMessageDecoder().decode(messageBytes);
  } catch {
    return fail('undecodable message');
  }
  if (c.version !== 0) fail('not a v0 message');
  const lookups = 'addressTableLookups' in c && Array.isArray(c.addressTableLookups) ? c.addressTableLookups.length : 0;
  if (lookups) fail('address lookup tables are not allowed');
  const signers = c.staticAccounts.slice(0, c.header.numSignerAccounts).map(String);
  const feePayer = signers[0] ?? fail('no fee payer');
  const message = decompileTransactionMessage(c);
  const instructions = (message.instructions as readonly Instruction[]).map((ix) => ({
    programAddress: String(ix.programAddress),
    accounts: (ix.accounts ?? []).map((a) => ({
      address: String(a.address),
      signer: a.role === AccountRole.READONLY_SIGNER || a.role === AccountRole.WRITABLE_SIGNER,
      writable: a.role === AccountRole.WRITABLE || a.role === AccountRole.WRITABLE_SIGNER,
    })),
    data: new Uint8Array(ix.data ?? new Uint8Array()),
  }));
  return { feePayer, signers, blockhash: String(c.lifetimeToken), lookupTables: lookups, instructions };
}

