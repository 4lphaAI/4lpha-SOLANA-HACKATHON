// The independent semantic check (docs/specs/deploy-builder.md v0.7 section 3.1), offline. The accepted transactions
// are the G2 and G7 live templates (public chain data) recompiled; every mutation must be refused.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { randomBytes } from 'node:crypto';
import {
  getEmberStateAddress,
  getEmberVaultAddress,
  getPhoenixGlobalConfigurationAddress,
  getPhoenixGlobalVaultAddress,
  getPhoenixLogAuthorityAddress,
  getPhoenixTraderSubaccountAddress,
  type Authority,
  type MintAddress,
} from '@ellipsis-labs/rise';
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  getAddressDecoder,
  type Instruction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit';
import { compileV0Message } from '../src/chain/transactions.ts';
import {
  DISCRIMINATORS,
  EMBER_STATE,
  EMBER_VAULT,
  PHOENIX_CANONICAL_MINT,
  PHOENIX_GLOBAL_CONFIGURATION,
  PHOENIX_GLOBAL_VAULT,
  PHOENIX_LOG_AUTHORITY,
  SemanticCheckError,
  type SemanticCheckReason,
  TOKEN_PROGRAM,
  verifyOwnerMessage,
  type VerifyIntent,
} from '../src/venue/phoenix/owner-ops/verify.ts';

interface FixtureAccount { address: string; signer: boolean; writable: boolean }
interface FixtureIx { kind: string; programId: string; accounts: FixtureAccount[]; dataBase64: string; amountMicro?: string }
interface Fixture {
  owner: string;
  agent?: string;
  depositMicro?: string;
  withdrawMicro?: string;
  swapsEnabled?: boolean;
  unitLimit: number;
  unitPriceMicroLamports: string;
  instructions: FixtureIx[];
}

const load = (name: string): Fixture => JSON.parse(readFileSync(new URL(`./fixtures/phoenix/${name}`, import.meta.url), 'utf8')) as Fixture;
const G2 = load('g2-start-template.json');
const G7 = load('g7-withdraw-revoke-template.json');
const LIFETIME = { blockhash: 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi', lastValidBlockHeight: 100n };
const randomAddress = () => getAddressDecoder().decode(randomBytes(32));

const clone = (ixs: readonly FixtureIx[]): FixtureIx[] => structuredClone(ixs) as FixtureIx[];
const role = (a: FixtureAccount) =>
  a.signer ? (a.writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : a.writable ? AccountRole.WRITABLE : AccountRole.READONLY;
const toIx = (ix: FixtureIx): Instruction => ({
  programAddress: address(ix.programId),
  accounts: ix.accounts.map((a) => ({ address: address(a.address), role: role(a) })),
  data: new Uint8Array(Buffer.from(ix.dataBase64, 'base64')),
});
const compile = (ixs: readonly FixtureIx[], feePayer: string) => compileV0Message(feePayer, ixs.map(toIx), LIFETIME).messageBytes;
const ixOf = (ixs: FixtureIx[], kind: string): FixtureIx => {
  const ix = ixs.find((i) => i.kind === kind);
  if (!ix) throw new Error('fixture has no ' + kind);
  return ix;
};
const setData = (ix: FixtureIx, mutate: (b: Buffer) => void) => {
  const b = Buffer.from(ix.dataBase64, 'base64');
  mutate(b);
  ix.dataBase64 = b.toString('base64');
};
/** DelegateTrader and UpdateTraderPreferenceBits mark the global configuration readonly; deposit and withdraw mark it writable. */
const configReadonly = (ix: FixtureIx) => {
  ix.accounts = ix.accounts.map((a) => (a.address === PHOENIX_GLOBAL_CONFIGURATION ? { ...a, writable: false } : a));
  return ix;
};

const deployIntent = (over: Partial<Extract<VerifyIntent, { kind: 'deploy' }>> = {}): VerifyIntent => ({
  kind: 'deploy', owner: G2.owner, agentKey: G2.agent ?? '', depositMicro: BigInt(G2.depositMicro ?? '0'), swapsEnabled: G2.swapsEnabled ?? true,
  unitLimit: G2.unitLimit, unitPriceMicroLamports: BigInt(G2.unitPriceMicroLamports), ...over,
});
const withdrawIntent = (over: Partial<Extract<VerifyIntent, { kind: 'withdraw' }>> = {}): VerifyIntent => ({
  kind: 'withdraw', owner: G7.owner, withdrawMicro: BigInt(G7.withdrawMicro ?? '0'), unitLimit: G7.unitLimit,
  unitPriceMicroLamports: BigInt(G7.unitPriceMicroLamports), ...over,
});
const revokeInstructions = () => [...clone(G7.instructions).slice(0, 2), configReadonly(ixOf(clone(G7.instructions), 'delegateTrader'))];
const revokeIntent = (): VerifyIntent => ({ kind: 'revoke', owner: G7.owner, unitLimit: G7.unitLimit, unitPriceMicroLamports: BigInt(G7.unitPriceMicroLamports) });

async function refused(message: Uint8Array, intent: VerifyIntent, reason: SemanticCheckReason) {
  await assert.rejects(verifyOwnerMessage(message, intent), (err: unknown) => {
    assert.ok(err instanceof SemanticCheckError, String(err));
    assert.equal(err.reason, reason, err.message);
    return true;
  });
}

describe('semantic check: recorded transactions are accepted', () => {
  it('G2 start: deposit, enable swaps, delegate (Neutral Carry)', async () => {
    await verifyOwnerMessage(compile(G2.instructions, G2.owner), deployIntent());
  });

  it('G2 start for Grid: the preference sets swaps off', async () => {
    const ixs = clone(G2.instructions);
    setData(ixOf(ixs, 'enablePositionAuthoritySwap'), (b) => { b[b.length - 1] = 0; });
    await verifyOwnerMessage(compile(ixs, G2.owner), deployIntent({ swapsEnabled: false }));
  });

  it('G2 start without a deposit (USDC already in the account)', async () => {
    const ixs = clone(G2.instructions).filter((i) => !['createIdempotentAta', 'emberDeposit', 'depositFunds'].includes(i.kind)).map(configReadonly);
    await verifyOwnerMessage(compile(ixs, G2.owner), deployIntent({ depositMicro: 0n }));
  });

  it('G7 withdraw and revoke', async () => {
    await verifyOwnerMessage(compile(G7.instructions, G7.owner), withdrawIntent());
  });
  it('standalone withdrawal has the G7 payout only and rejects an authority change', async () => {
    const intent: VerifyIntent = { kind: 'manual_withdraw', owner: G7.owner, withdrawMicro: BigInt(G7.withdrawMicro!),
      unitLimit: G7.unitLimit, unitPriceMicroLamports: BigInt(G7.unitPriceMicroLamports) };
    const payout = G7.instructions.filter(ix => ix.kind !== 'delegateTrader');
    await verifyOwnerMessage(compile(payout, G7.owner), intent);
    await assert.rejects(verifyOwnerMessage(compile(G7.instructions, G7.owner), intent));
    await assert.rejects(verifyOwnerMessage(compile(payout, G7.owner), { ...intent, withdrawMicro: intent.withdrawMicro + 1n }));
  });

  it('revoke alone', async () => {
    await verifyOwnerMessage(compile(revokeInstructions(), G7.owner), revokeIntent());
  });

  it('pinned constants agree with the SDK address helpers and the recorded discriminators', async () => {
    assert.equal(String(await getEmberStateAddress()), EMBER_STATE);
    assert.equal(String(await getEmberVaultAddress()), EMBER_VAULT);
    assert.equal(String(await getPhoenixGlobalVaultAddress(PHOENIX_CANONICAL_MINT as MintAddress)), PHOENIX_GLOBAL_VAULT);
    assert.equal(String(await getPhoenixLogAuthorityAddress()), PHOENIX_LOG_AUTHORITY);
    assert.equal(String(await getPhoenixGlobalConfigurationAddress()), PHOENIX_GLOBAL_CONFIGURATION);
    const head = (kind: string, f: Fixture) => Buffer.from(ixOf(clone(f.instructions), kind).dataBase64, 'base64').subarray(0, 8).toString('hex');
    assert.equal(head('emberDeposit', G2), Buffer.from(DISCRIMINATORS.emberDeposit).toString('hex'));
    assert.equal(head('depositFunds', G2), Buffer.from(DISCRIMINATORS.depositFunds).toString('hex'));
    assert.equal(head('enablePositionAuthoritySwap', G2), Buffer.from(DISCRIMINATORS.updateTraderPreferenceBits).toString('hex'));
    assert.equal(head('delegateTrader', G2), Buffer.from(DISCRIMINATORS.delegateTrader).toString('hex'));
    assert.equal(head('withdrawFunds', G7), Buffer.from(DISCRIMINATORS.withdrawFunds).toString('hex'));
    assert.equal(head('emberWithdraw', G7), Buffer.from(DISCRIMINATORS.emberWithdraw).toString('hex'));
  });
});

describe('semantic check: every mutation is refused', () => {
  it('a different trader account in deposit_funds only', async () => {
    const other = String(await getPhoenixTraderSubaccountAddress({ authority: randomAddress() as Authority, traderPdaIndex: 0, subaccountIndex: 0 }));
    const ixs = clone(G2.instructions);
    // depositFunds account 5 is the trader account (SDK DepositFunds account order).
    ixOf(ixs, 'depositFunds').accounts[5] = { address: other, signer: false, writable: true };
    await refused(compile(ixs, G2.owner), deployIntent(), 'account');
  });

  it('any account changed: the Ember vault in the deposit', async () => {
    const ixs = clone(G2.instructions);
    ixOf(ixs, 'emberDeposit').accounts[6] = { address: randomAddress(), signer: false, writable: true };
    await refused(compile(ixs, G2.owner), deployIntent(), 'account');
  });

  it('accounts reordered', async () => {
    const ixs = clone(G2.instructions);
    const acc = ixOf(ixs, 'depositFunds').accounts;
    const [x, y] = [acc[4], acc[5]];
    if (!x || !y) throw new Error('fixture');
    acc[4] = y;
    acc[5] = x;
    await refused(compile(ixs, G2.owner), deployIntent(), 'account');
  });

  it('a role changed: the agent key made writable', async () => {
    const ixs = clone(G2.instructions);
    const del = ixOf(ixs, 'delegateTrader');
    del.accounts = del.accounts.map((a) => (a.address === G2.agent ? { ...a, writable: true } : a));
    await refused(compile(ixs, G2.owner), deployIntent(), 'role');
  });

  it('a wrong new position authority', async () => {
    const ixs = clone(G2.instructions);
    ixOf(ixs, 'delegateTrader').accounts[5] = { address: randomAddress(), signer: false, writable: false };
    await refused(compile(ixs, G2.owner), deployIntent(), 'account');
  });

  for (const kind of ['emberDeposit', 'depositFunds']) {
    it(`a changed amount in ${kind}`, async () => {
      const ixs = clone(G2.instructions);
      setData(ixOf(ixs, kind), (b) => { b.writeBigUInt64LE(b.readBigUInt64LE(8) + 1n, 8); });
      await refused(compile(ixs, G2.owner), deployIntent(), 'data');
    });
  }

  it('the intent amount differs from the message', async () => {
    await refused(compile(G2.instructions, G2.owner), deployIntent({ depositMicro: 10_000_001n }), 'data');
  });

  it('the preference differs from the strategy target', async () => {
    await refused(compile(G2.instructions, G2.owner), deployIntent({ swapsEnabled: false }), 'data');
  });

  for (const [kind, offset] of [['tokenApprove', 1], ['withdrawFunds', 8], ['emberWithdraw', 9]] as const) {
    it(`a changed amount in ${kind}`, async () => {
      const ixs = clone(G7.instructions);
      setData(ixOf(ixs, kind), (b) => { b.writeBigUInt64LE(b.readBigUInt64LE(offset) + 1n, offset); });
      await refused(compile(ixs, G7.owner), withdrawIntent(), 'data');
    });
  }

  it('the Token Approve delegate is not the Ember state', async () => {
    const ixs = clone(G7.instructions);
    ixOf(ixs, 'tokenApprove').accounts[1] = { address: randomAddress(), signer: false, writable: false };
    await refused(compile(ixs, G7.owner), withdrawIntent(), 'account');
  });

  it('an extra Token transfer', async () => {
    const ixs = clone(G7.instructions);
    const usdcAta = ixOf(ixs, 'createIdempotentUsdcAta').accounts[1]?.address ?? '';
    const data = Buffer.alloc(9);
    data[0] = 3;
    data.writeBigUInt64LE(1_000_000n, 1);
    ixs.push({ kind: 'transfer', programId: TOKEN_PROGRAM, dataBase64: data.toString('base64'), accounts: [
      { address: usdcAta, signer: false, writable: true }, { address: randomAddress(), signer: false, writable: true }, { address: G7.owner, signer: true, writable: false },
    ] });
    await refused(compile(ixs, G7.owner), withdrawIntent(), 'sequence');
  });

  it('a missing instruction: no preference', async () => {
    const ixs = clone(G2.instructions).filter((i) => i.kind !== 'enablePositionAuthoritySwap');
    await refused(compile(ixs, G2.owner), deployIntent(), 'sequence');
  });

  it('a withdraw checked as a revoke', async () => {
    await refused(compile(G7.instructions, G7.owner), revokeIntent(), 'sequence');
  });

  it('an extra signer: the agent key signs', async () => {
    const ixs = clone(G2.instructions);
    const del = ixOf(ixs, 'delegateTrader');
    del.accounts = del.accounts.map((a) => (a.address === G2.agent ? { ...a, signer: true } : a));
    await refused(compile(ixs, G2.owner), deployIntent(), 'signers');
  });

  it('a fee payer other than the owner', async () => {
    await refused(compile(G2.instructions, randomAddress()), deployIntent(), 'fee_payer');
  });

  it('a changed compute limit, in the intent and in the message', async () => {
    await refused(compile(G2.instructions, G2.owner), deployIntent({ unitLimit: G2.unitLimit + 1 }), 'data');
    const ixs = clone(G2.instructions);
    setData(ixOf(ixs, 'setComputeUnitPrice'), (b) => { b.writeBigUInt64LE(200_000n, 1); });
    await refused(compile(ixs, G2.owner), deployIntent(), 'data');
  });

  it('a lookup table', async () => {
    const ixs = clone(G2.instructions).map(toIx);
    const table = randomAddress();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(address(G2.owner), m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: LIFETIME.blockhash as Parameters<typeof setTransactionMessageLifetimeUsingBlockhash>[0]['blockhash'], lastValidBlockHeight: 100n }, m),
      (m) => appendTransactionMessageInstructions(ixs, m),
      (m) => compressTransactionMessageUsingAddressLookupTables(m, { [table]: [address(EMBER_VAULT)] }),
    );
    await refused(new Uint8Array(compileTransaction(message).messageBytes), deployIntent(), 'lookup_tables');
  });

  it('an intent whose agent key is the owner', async () => {
    await refused(compile(G2.instructions, G2.owner), deployIntent({ agentKey: G2.owner }), 'intent');
  });
});
