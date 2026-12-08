// The independent semantic check of an owner transaction (docs/specs/deploy-builder.md v0.7 section 3.1). It checks
// the FINAL compiled message against the operation's intent without the builder's output: it derives every account
// itself (Rise SDK address helpers only, never its instruction builders), encodes every data byte itself, and
// requires the message to contain exactly the variant's instruction sequence. Exchange-level accounts the SDK reads
// from its exchange snapshot are pinned below to the values recorded at gates G2 and G7.
import { createHash } from 'node:crypto';
import { getAssociatedTokenAccountAddress, getPhoenixTraderSubaccountAddress, type Authority, type MintAddress } from '@ellipsis-labs/rise';
import { AccountRole, address, type Instruction } from '@solana/kit';
import { compileV0Message, decodeMessage, resolveMessage } from '../../../chain/transactions.ts';

export const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';
export const SYSTEM_PROGRAM = '11111111111111111111111111111111';
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const PHOENIX_PROGRAM = 'EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih';
/** SDK getPhoenixLogAuthorityAddress. */
export const PHOENIX_LOG_AUTHORITY = 'GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS';
/** SDK getPhoenixGlobalConfigurationAddress. */
export const PHOENIX_GLOBAL_CONFIGURATION = '2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ';
export const EMBER_PROGRAM = 'EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy';
/** SDK getEmberStateAddress (Ember PDA [phoenix program, "state"]): the Token Approve delegate on withdraw. */
export const EMBER_STATE = '6ur7v6AXNpnHeEb6xuk7PyezvZ1i5GrgYyWZkNCpzbRz';
/** SDK getEmberVaultAddress (Ember PDA [phoenix program, "vault"]). */
export const EMBER_VAULT = 'FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq';
/** Exchange snapshot `canonicalMint`: the Phoenix USD token Ember mints for USDC (G2, G7). */
export const PHOENIX_CANONICAL_MINT = 'PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A';
/** Exchange snapshot `globalVault`; equals SDK getPhoenixGlobalVaultAddress(canonical mint). */
export const PHOENIX_GLOBAL_VAULT = 'csZXgw2G58hbiWc9ndxaxrQVYVvqdXgQzYLuznEzHJu';
/** Exchange snapshot `perpAssetMap` (withdraw only; G7). */
export const PHOENIX_PERP_ASSET_MAP = '2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC';
/** Exchange snapshot `withdrawQueue` (withdraw only; G7). */
export const PHOENIX_WITHDRAW_QUEUE = '3c3NTwpg7yW91FxijkHBXwVH1xUifun3Z8TC5eW5Si3K';
/** Exchange snapshot arena arrays, pinned for deposit and withdraw only (G2, G7). */
export const PHOENIX_GLOBAL_TRADER_INDEX: readonly string[] = ['HCrPXLByGqRh2szQi3gj7oRdRVBNi1gccAyn4CQCT3HK'];
export const PHOENIX_ACTIVE_TRADER_BUFFER: readonly string[] = ['2U32rSzzrQS3eVmGHsnbw5kcqKF3wQXpHGd3hMq5YJok'];

/** Anchor-style discriminators: the first 8 bytes of sha256("global:<name>"), as recorded at G2 and G7. */
const disc = (name: string) => new Uint8Array(createHash('sha256').update('global:' + name).digest().subarray(0, 8));
export const DISCRIMINATORS = Object.freeze({
  depositFunds: disc('deposit_funds'),
  withdrawFunds: disc('withdraw_funds'),
  delegateTrader: disc('delegate_trader'),
  updateTraderPreferenceBits: disc('update_trader_preference_bits'),
  emberDeposit: disc('deposit'),
  emberWithdraw: disc('withdraw'),
});
/** UpdateTraderPreferenceBits toggle target (SDK TraderPreferenceToggleTarget.PositionAuthoritySwap). */
const POSITION_AUTHORITY_SWAP = 1;
const MAX_UNIT_LIMIT = 1_400_000;
/** Pinned here, not taken from the builder: the owner pays at most limit x price (audit finding 6). */
export const MAX_OWNER_UNIT_LIMIT = 600_000;
export const MAX_OWNER_UNIT_PRICE_MICRO_LAMPORTS = 200_000n;
const U64_LIMIT = 1n << 64n;

export type VerifyIntent =
  | { readonly kind: 'manual_deposit'; readonly owner: string; readonly depositMicro: bigint;
      readonly unitLimit: number; readonly unitPriceMicroLamports: bigint }
  | {
      readonly kind: 'deploy';
      readonly owner: string;
      readonly agentKey: string;
      /** 0 means the start has no deposit. */
      readonly depositMicro: bigint;
      readonly swapsEnabled: boolean;
      readonly unitLimit: number;
      readonly unitPriceMicroLamports: bigint;
    }
  | (({ readonly kind: 'withdraw' } | { readonly kind: 'manual_withdraw' }) & {
      readonly owner: string;
      readonly withdrawMicro: bigint;
      readonly unitLimit: number;
      readonly unitPriceMicroLamports: bigint;
    })
  | {
      readonly kind: 'revoke';
      readonly owner: string;
      readonly unitLimit: number;
      readonly unitPriceMicroLamports: bigint;
    };

export type SemanticCheckReason =
  | 'intent'
  | 'fee_payer'
  | 'signers'
  | 'lookup_tables'
  | 'sequence'
  | 'data'
  | 'accounts'
  | 'account'
  | 'role'
  | 'compiled';

export class SemanticCheckError extends Error {
  override readonly name = 'SemanticCheckError';
  readonly reason: SemanticCheckReason;
  constructor(reason: SemanticCheckReason, detail: string) {
    super(`${reason}: ${detail}`);
    this.reason = reason;
  }
}

const fail = (reason: SemanticCheckReason, detail: string): never => {
  throw new SemanticCheckError(reason, detail);
};

interface Meta {
  readonly address: string;
  readonly signer: boolean;
  readonly writable: boolean;
}

interface ExpectedIx {
  readonly label: string;
  readonly programId: string;
  readonly accounts: readonly Meta[];
  readonly data: Uint8Array;
}

const ro = (a: string): Meta => ({ address: a, signer: false, writable: false });
const w = (a: string): Meta => ({ address: a, signer: false, writable: true });
const ros = (a: string): Meta => ({ address: a, signer: true, writable: false });
const ws = (a: string): Meta => ({ address: a, signer: true, writable: true });

function u64le(v: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, true);
  return b;
}

const concat = (...parts: readonly Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
};

function computeLimit(units: number): ExpectedIx {
  const d = new Uint8Array(5);
  d[0] = 2;
  new DataView(d.buffer).setUint32(1, units, true);
  return { label: 'setComputeUnitLimit', programId: COMPUTE_BUDGET_PROGRAM, accounts: [], data: d };
}

function computePrice(price: bigint): ExpectedIx {
  return { label: 'setComputeUnitPrice', programId: COMPUTE_BUDGET_PROGRAM, accounts: [], data: concat(new Uint8Array([3]), u64le(price)) };
}

/** Associated Token Account program, CreateIdempotent (data [1]); payer and wallet are the owner. */
function createAta(owner: string, ata: string, mint: string, label: string): ExpectedIx {
  return { label, programId: ATA_PROGRAM, accounts: [ws(owner), w(ata), ro(owner), ro(mint), ro(SYSTEM_PROGRAM), ro(TOKEN_PROGRAM)], data: new Uint8Array([1]) };
}

/** Ember deposit: USDC in, the Phoenix USD token out (SDK EmberDeposit account order). */
function emberDeposit(owner: string, usdcAta: string, phoenixAta: string, amount: bigint): ExpectedIx {
  return {
    label: 'emberDeposit', programId: EMBER_PROGRAM,
    accounts: [ros(owner), ro(EMBER_STATE), ro(USDC_MINT), w(PHOENIX_CANONICAL_MINT), w(usdcAta), w(phoenixAta), w(EMBER_VAULT), ro(TOKEN_PROGRAM)],
    data: concat(DISCRIMINATORS.emberDeposit, u64le(amount)),
  };
}

/** Ember withdraw: the Phoenix USD token in, USDC out; Option<u64> Some(amount) (SDK EmberWithdraw codec). */
function emberWithdraw(owner: string, usdcAta: string, phoenixAta: string, amount: bigint): ExpectedIx {
  return {
    label: 'emberWithdraw', programId: EMBER_PROGRAM,
    accounts: [ros(owner), ro(EMBER_STATE), ro(USDC_MINT), w(PHOENIX_CANONICAL_MINT), w(usdcAta), w(phoenixAta), w(EMBER_VAULT), ro(TOKEN_PROGRAM)],
    data: concat(DISCRIMINATORS.emberWithdraw, new Uint8Array([1]), u64le(amount)),
  };
}

const logGroup = (): Meta[] => [ro(PHOENIX_PROGRAM), ro(PHOENIX_LOG_AUTHORITY)];
const arenas = (): Meta[] => [...PHOENIX_GLOBAL_TRADER_INDEX.map(w), ...PHOENIX_ACTIVE_TRADER_BUFFER.map(w)];

function depositFunds(owner: string, phoenixAta: string, trader: string, amount: bigint): ExpectedIx {
  return {
    label: 'depositFunds', programId: PHOENIX_PROGRAM,
    accounts: [...logGroup(), w(PHOENIX_GLOBAL_CONFIGURATION), ros(owner), w(phoenixAta), w(trader), w(PHOENIX_GLOBAL_VAULT), ro(TOKEN_PROGRAM), ...arenas()],
    data: concat(DISCRIMINATORS.depositFunds, u64le(amount)),
  };
}

function withdrawFunds(owner: string, phoenixAta: string, trader: string, amount: bigint): ExpectedIx {
  return {
    label: 'withdrawFunds', programId: PHOENIX_PROGRAM,
    accounts: [...logGroup(), w(PHOENIX_GLOBAL_CONFIGURATION), ros(owner), w(trader), w(PHOENIX_PERP_ASSET_MAP), w(PHOENIX_GLOBAL_VAULT), w(phoenixAta),
      ro(TOKEN_PROGRAM), ...arenas(), w(PHOENIX_WITHDRAW_QUEUE)],
    data: concat(DISCRIMINATORS.withdrawFunds, u64le(amount)),
  };
}

/** Token Approve (instruction 4): the owner lets the Ember state burn exactly `amount` of its Phoenix USD token. */
function tokenApprove(phoenixAta: string, owner: string, amount: bigint): ExpectedIx {
  return { label: 'tokenApprove', programId: TOKEN_PROGRAM, accounts: [w(phoenixAta), ro(EMBER_STATE), ros(owner)], data: concat(new Uint8Array([4]), u64le(amount)) };
}

/** One toggle: PositionAuthoritySwap set to the target (borsh: u32 length 1, u8 target, bool set). */
function preference(owner: string, trader: string, swapsEnabled: boolean): ExpectedIx {
  return {
    label: 'updateTraderPreferenceBits', programId: PHOENIX_PROGRAM,
    accounts: [...logGroup(), ro(PHOENIX_GLOBAL_CONFIGURATION), ros(owner), ro(owner), w(trader)],
    data: concat(DISCRIMINATORS.updateTraderPreferenceBits, new Uint8Array([1, 0, 0, 0, POSITION_AUTHORITY_SWAP, swapsEnabled ? 1 : 0])),
  };
}

function delegateTrader(owner: string, trader: string, newAuthority: string): ExpectedIx {
  return {
    label: 'delegateTrader', programId: PHOENIX_PROGRAM,
    accounts: [...logGroup(), ro(PHOENIX_GLOBAL_CONFIGURATION), ros(owner), w(trader), ro(newAuthority)],
    data: DISCRIMINATORS.delegateTrader,
  };
}

function checkIntent(intent: VerifyIntent): void {
  const isAddr = (s: string) => { try { address(s); return true; } catch { return false; } };
  if (!isAddr(intent.owner)) fail('intent', 'owner');
  if (!Number.isInteger(intent.unitLimit) || intent.unitLimit <= 0 || intent.unitLimit > MAX_UNIT_LIMIT || intent.unitLimit > MAX_OWNER_UNIT_LIMIT) fail('intent', 'unit limit');
  if (intent.unitPriceMicroLamports < 0n || intent.unitPriceMicroLamports >= U64_LIMIT || intent.unitPriceMicroLamports > MAX_OWNER_UNIT_PRICE_MICRO_LAMPORTS) fail('intent', 'unit price');
  if (intent.kind === 'deploy') {
    if (!isAddr(intent.agentKey) || intent.agentKey === intent.owner) fail('intent', 'agent key');
    if (intent.depositMicro < 0n || intent.depositMicro >= U64_LIMIT) fail('intent', 'deposit amount');
  }
  if ('withdrawMicro' in intent && (intent.withdrawMicro <= 0n || intent.withdrawMicro >= U64_LIMIT)) fail('intent', 'withdraw amount');
  if (intent.kind === 'manual_deposit' && (intent.depositMicro <= 0n || intent.depositMicro >= U64_LIMIT)) fail('intent', 'deposit amount');
}

/** The exact instruction sequence the intent allows, every account and byte derived here. */
export async function expectedInstructions(intent: VerifyIntent): Promise<readonly ExpectedIx[]> {
  checkIntent(intent);
  const owner = intent.owner;
  const trader = String(await getPhoenixTraderSubaccountAddress({ authority: owner as Authority, traderPdaIndex: 0, subaccountIndex: 0 }));
  const budget = [computeLimit(intent.unitLimit), computePrice(intent.unitPriceMicroLamports)];
  if (intent.kind === 'revoke') return [...budget, delegateTrader(owner, trader, owner)];
  const phoenixAta = String(await getAssociatedTokenAccountAddress(address(owner), PHOENIX_CANONICAL_MINT as MintAddress));
  const usdcAta = String(await getAssociatedTokenAccountAddress(address(owner), USDC_MINT as MintAddress));
  if ('withdrawMicro' in intent) {
    const a = intent.withdrawMicro;
    return [...budget, createAta(owner, phoenixAta, PHOENIX_CANONICAL_MINT, 'createIdempotentAta'), tokenApprove(phoenixAta, owner, a),
      createAta(owner, usdcAta, USDC_MINT, 'createIdempotentUsdcAta'), withdrawFunds(owner, phoenixAta, trader, a),
      emberWithdraw(owner, usdcAta, phoenixAta, a), ...(intent.kind === 'withdraw' ? [delegateTrader(owner, trader, owner)] : [])];
  }
  const deposit = intent.depositMicro > 0n
    ? [createAta(owner, phoenixAta, PHOENIX_CANONICAL_MINT, 'createIdempotentAta'), emberDeposit(owner, usdcAta, phoenixAta, intent.depositMicro),
      depositFunds(owner, phoenixAta, trader, intent.depositMicro)]
    : [];
  if (intent.kind === 'manual_deposit') return [...budget, ...deposit];
  return [...budget, ...deposit, preference(owner, trader, intent.swapsEnabled), delegateTrader(owner, trader, intent.agentKey)];
}

/** Message-level roles, as a compiler merges them: the fee payer is a writable signer; otherwise the union. */
function mergedRoles(feePayer: string, ixs: readonly ExpectedIx[]): Map<string, { signer: boolean; writable: boolean }> {
  const roles = new Map<string, { signer: boolean; writable: boolean }>([[feePayer, { signer: true, writable: true }]]);
  for (const ix of ixs) {
    for (const a of ix.accounts) {
      const r = roles.get(a.address) ?? { signer: false, writable: false };
      roles.set(a.address, { signer: r.signer || a.signer, writable: r.writable || a.writable });
    }
  }
  return roles;
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

const toInstruction = (ix: ExpectedIx): Instruction => ({
  programAddress: address(ix.programId),
  accounts: ix.accounts.map((m) => ({
    address: address(m.address),
    role: m.signer ? (m.writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : m.writable ? AccountRole.WRITABLE : AccountRole.READONLY,
  })),
  data: ix.data,
});

/**
 * Throws SemanticCheckError unless `messageBytes` is exactly the transaction the intent allows: fee payer and only
 * signer the owner, no lookup tables, the variant's instruction sequence, every account with its role, every byte.
 */
export async function verifyOwnerMessage(messageBytes: Uint8Array, intent: VerifyIntent): Promise<void> {
  const expected = await expectedInstructions(intent);
  let header;
  try { header = decodeMessage(messageBytes); } catch { return fail('compiled', 'undecodable message'); }
  if (header.lookupTables.length !== 0) fail('lookup_tables', 'address lookup tables are not allowed');
  if (header.feePayer !== intent.owner) fail('fee_payer', 'the fee payer must be the owner');
  if (header.signers.length !== 1 || header.signers[0] !== intent.owner) fail('signers', 'the owner must be the only signer');
  const actual = resolveMessage(messageBytes, {}).instructions;
  if (actual.length !== expected.length) fail('sequence', `expected ${expected.length} instructions, found ${actual.length}`);
  const roles = mergedRoles(intent.owner, expected);
  expected.forEach((want, i) => {
    const got = actual[i];
    if (!got) return fail('sequence', `instruction ${i} missing`);
    if (got.programAddress !== want.programId) fail('sequence', `instruction ${i} (${want.label}) has the wrong program`);
    const discLen = Math.min(want.data.length, want.programId === PHOENIX_PROGRAM || want.programId === EMBER_PROGRAM ? 8 : 1);
    if (!sameBytes(got.data.subarray(0, discLen), want.data.subarray(0, discLen))) fail('sequence', `instruction ${i} is not ${want.label}`);
    if (!sameBytes(got.data, want.data)) fail('data', `instruction ${i} (${want.label}) data differs`);
    if (got.accounts.length !== want.accounts.length) fail('accounts', `instruction ${i} (${want.label}) account count differs`);
    want.accounts.forEach((m, j) => {
      const a = got.accounts[j];
      const role = roles.get(m.address);
      if (!a || a.address !== m.address) return fail('account', `instruction ${i} (${want.label}) account ${j} differs`);
      if (!role || a.signer !== role.signer || a.writable !== role.writable) fail('role', `instruction ${i} (${want.label}) account ${j} role differs`);
    });
  });
  // Belt and braces: recompiling the expected list with the message's blockhash must give the same bytes.
  const recompiled = compileV0Message(intent.owner, expected.map(toInstruction), { blockhash: header.blockhash, lastValidBlockHeight: 0n });
  if (!sameBytes(recompiled.messageBytes, messageBytes)) fail('compiled', 'the message differs from the expected compilation');
}
