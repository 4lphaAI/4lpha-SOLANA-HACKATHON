// The web app's independent check of an owner transaction (deploy, withdraw, revoke) before the wallet signs and
// before the signed bytes are broadcast. It derives every account itself (Rise SDK address helpers only, never its
// instruction builders), encodes every data byte itself and requires the message to be exactly the variant's
// instruction sequence: fee payer and only signer the owner, no lookup tables. Exchange-level accounts are pinned to
// the values recorded at gates G2 and G7 (the plane pins the same values in src/venue/phoenix/owner-ops/verify.ts).
import { getAssociatedTokenAccountAddress, getPhoenixTraderSubaccountAddress, type Authority, type MintAddress } from '@ellipsis-labs/rise';
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Blockhash,
  type Instruction,
} from '@solana/kit';
import {
  ATA_PROGRAM, COMPUTE_BUDGET_PROGRAM, decodeOwnerMessage, DISCRIMINATORS, EMBER_PROGRAM, EMBER_STATE, EMBER_VAULT, fail, OWNER_PROGRAMS,
  PHOENIX_ACTIVE_TRADER_BUFFER, PHOENIX_CANONICAL_MINT, PHOENIX_GLOBAL_CONFIGURATION, PHOENIX_GLOBAL_TRADER_INDEX, PHOENIX_GLOBAL_VAULT,
  PHOENIX_LOG_AUTHORITY, PHOENIX_PERP_ASSET_MAP, PHOENIX_PROGRAM, PHOENIX_WITHDRAW_QUEUE, readComputeBudget, sameBytes, SYSTEM_PROGRAM,
  POSITION_AUTHORITY_SWAP, TOKEN_PROGRAM, U64_LIMIT, USDC_MINT, type ExpectedIx, type Meta,
} from './message';
export * from './message';

export type OwnerIntent =
  | { readonly kind: 'deploy'; readonly owner: string; readonly agentKey: string; readonly depositMicro: bigint; readonly swapsEnabled: boolean }
  | { readonly kind: 'withdraw' | 'manual_withdraw'; readonly owner: string; readonly withdrawMicro: bigint }
  | { readonly kind: 'revoke'; readonly owner: string };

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
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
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
function createAta(owner: string, ata: string, mint: string, label: string): ExpectedIx {
  return { label, programId: ATA_PROGRAM, accounts: [ws(owner), w(ata), ro(owner), ro(mint), ro(SYSTEM_PROGRAM), ro(TOKEN_PROGRAM)], data: new Uint8Array([1]) };
}
function emberDeposit(owner: string, usdcAta: string, phoenixAta: string, amount: bigint): ExpectedIx {
  return {
    label: 'emberDeposit', programId: EMBER_PROGRAM,
    accounts: [ros(owner), ro(EMBER_STATE), ro(USDC_MINT), w(PHOENIX_CANONICAL_MINT), w(usdcAta), w(phoenixAta), w(EMBER_VAULT), ro(TOKEN_PROGRAM)],
    data: concat(DISCRIMINATORS.emberDeposit, u64le(amount)),
  };
}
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
function tokenApprove(phoenixAta: string, owner: string, amount: bigint): ExpectedIx {
  return { label: 'tokenApprove', programId: TOKEN_PROGRAM, accounts: [w(phoenixAta), ro(EMBER_STATE), ros(owner)], data: concat(new Uint8Array([4]), u64le(amount)) };
}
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

const isAddress = (s: string) => {
  try {
    address(s);
    return true;
  } catch {
    return false;
  }
};

/** The exact instruction sequence the intent allows, every account and byte derived here. */
export async function expectedOwnerInstructions(intent: OwnerIntent, unitLimit: number, unitPrice: bigint): Promise<readonly ExpectedIx[]> {
  const owner = intent.owner;
  if (!isAddress(owner)) fail('owner');
  if (intent.kind === 'deploy') {
    if (!isAddress(intent.agentKey) || intent.agentKey === owner) fail('agent key');
    if (intent.depositMicro < 0n || intent.depositMicro >= U64_LIMIT) fail('deposit amount');
  }
  if ('withdrawMicro' in intent && (intent.withdrawMicro <= 0n || intent.withdrawMicro >= U64_LIMIT)) fail('withdraw amount');
  const trader = String(await getPhoenixTraderSubaccountAddress({ authority: owner as Authority, traderPdaIndex: 0, subaccountIndex: 0 }));
  const budget = [computeLimit(unitLimit), computePrice(unitPrice)];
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
  return [...budget, ...deposit, preference(owner, trader, intent.swapsEnabled), delegateTrader(owner, trader, intent.agentKey)];
}

function mergedRoles(feePayer: string, ixs: readonly ExpectedIx[]) {
  const roles = new Map<string, { signer: boolean; writable: boolean }>([[feePayer, { signer: true, writable: true }]]);
  for (const ix of ixs) {
    for (const a of ix.accounts) {
      const r = roles.get(a.address) ?? { signer: false, writable: false };
      roles.set(a.address, { signer: r.signer || a.signer, writable: r.writable || a.writable });
    }
  }
  return roles;
}

const toInstruction = (ix: ExpectedIx): Instruction => ({
  programAddress: address(ix.programId),
  accounts: ix.accounts.map((m) => ({
    address: address(m.address),
    role: m.signer ? (m.writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : m.writable ? AccountRole.WRITABLE : AccountRole.READONLY,
  })),
  data: ix.data,
});

/** Compiles instructions into v0 message bytes (fee payer first), as the plane's builder does. */
export function compileOwnerMessage(feePayer: string, instructions: readonly ExpectedIx[], blockhash: string): Uint8Array {
  const message = appendTransactionMessageInstructions(
    instructions.map(toInstruction),
    setTransactionMessageLifetimeUsingBlockhash(
      { blockhash: blockhash as Blockhash, lastValidBlockHeight: 0n },
      setTransactionMessageFeePayer(address(feePayer), createTransactionMessage({ version: 0 })),
    ),
  );
  return new Uint8Array(compileTransaction(message).messageBytes);
}

/**
 * Throws OwnerCheckError unless `messageBytes` is exactly the transaction the intent allows. Returns the compute
 * budget it found (within the owner caps).
 */
export async function verifyOwnerMessage(messageBytes: Uint8Array, intent: OwnerIntent): Promise<{ unitLimit: number; unitPrice: bigint }> {
  const m = decodeOwnerMessage(messageBytes);
  if (m.feePayer !== intent.owner) fail('the fee payer must be the owner');
  if (m.signers.length !== 1 || m.signers[0] !== intent.owner) fail('the owner must be the only signer');
  for (const ix of m.instructions) if (!OWNER_PROGRAMS.includes(ix.programAddress)) fail('unexpected program ' + ix.programAddress);
  const budget = readComputeBudget(m.instructions);
  const expected = await expectedOwnerInstructions(intent, budget.unitLimit, budget.unitPrice);
  if (m.instructions.length !== expected.length) fail(`expected ${expected.length} instructions, found ${m.instructions.length}`);
  const roles = mergedRoles(intent.owner, expected);
  expected.forEach((want, i) => {
    const got = m.instructions[i]!;
    if (got.programAddress !== want.programId) fail(`instruction ${i} (${want.label}) has the wrong program`);
    if (!sameBytes(got.data, want.data)) fail(`instruction ${i} (${want.label}) data differs`);
    if (got.accounts.length !== want.accounts.length) fail(`instruction ${i} (${want.label}) account count differs`);
    want.accounts.forEach((meta, j) => {
      const a = got.accounts[j];
      const role = roles.get(meta.address);
      if (!a || a.address !== meta.address) return fail(`instruction ${i} (${want.label}) account ${j} differs`);
      if (!role || a.signer !== role.signer || a.writable !== role.writable) fail(`instruction ${i} (${want.label}) account ${j} role differs`);
    });
  });
  // Recompiling the expected list with the message's blockhash must give the same bytes.
  if (!sameBytes(compileOwnerMessage(intent.owner, expected, m.blockhash), messageBytes)) fail('the message differs from the expected compilation');
  return budget;
}
