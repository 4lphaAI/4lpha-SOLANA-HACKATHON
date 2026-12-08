// Build-only instruction wrappers, offline (exchange metadata replayed from the recorded snapshot).
// Nothing is signed or sent; the addresses are fixed test values that hold nothing.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Authority } from '@ellipsis-labs/rise';
import { AccountRole, address, type Instruction } from '@solana/kit';
import { createMainAccountBuilders, MAIN_ACCOUNT } from '../src/venue/phoenix/builders.ts';
import { createReadClient } from '../src/venue/phoenix/reader.ts';
import { FIXTURE_API_URL, installReplay, recordedBody, type ReplayHandle } from './helpers/replay.ts';

const OWNER = address('7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU');
const AGENT = address('4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T');
const snapshot = recordedBody('/v1/exchange/snapshot') as { exchange: { programId: string } };
const PHOENIX_PROGRAM = snapshot.exchange.programId;
const EMBER_PROGRAM = 'EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

const isSigner = (role: AccountRole) => role === AccountRole.READONLY_SIGNER || role === AccountRole.WRITABLE_SIGNER;

// An offline stand-in for the RPC: answers getAccountInfo with "no such account" (a new Phoenix user) and
// refuses every other RPC method, so a test can never reach a real node.
const FAKE_RPC = 'https://rpc.offline.test';
const rpcMethods: string[] = [];

function fakeRpc(init: RequestInit | undefined): Response {
  const req = JSON.parse(String(init?.body ?? '{}')) as { id?: unknown; method?: string };
  rpcMethods.push(req.method ?? '?');
  if (req.method !== 'getAccountInfo') throw new Error(`offline test: unexpected RPC method ${req.method}`);
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { context: { slot: 1 }, value: null } }), {
    headers: { 'content-type': 'application/json' },
  });
}

describe('main-account instruction builders (build only)', () => {
  let replay: ReplayHandle;
  before(() => {
    replay = installReplay((url, init) => {
      if (url.origin === new URL(FAKE_RPC).origin) return fakeRpc(init);
      if (url.origin !== FIXTURE_API_URL) throw new Error(`offline test: unexpected request to ${url.origin}`);
      return undefined;
    });
  });
  after(() => replay.restore());

  const client = createReadClient({ apiUrl: FIXTURE_API_URL, rpcUrl: FAKE_RPC });
  const builders = createMainAccountBuilders(client);
  const traderAt = (subaccountIndex: number, traderPdaIndex = 0) =>
    client.pda.getTraderAddress({ authority: OWNER as Authority, traderPdaIndex, subaccountIndex });

  const AMOUNT = 12_345_678n;
  const amountLe = (n: bigint) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(n);
    return b.toString('hex');
  };
  const programs = (ixs: readonly Instruction[]) => ixs.map((i) => i.programAddress);
  const onlyOwnerSigns = (ixs: readonly Instruction[]) =>
    ixs.every((ix) => (ix.accounts ?? []).filter((a) => isSigner(a.role)).every((a) => a.address === OWNER));
  const dataHex = (ix: Instruction | undefined) => Buffer.from(ix?.data ?? []).toString('hex');
  const touches = (ix: Instruction | undefined, addr: string) => (ix?.accounts ?? []).some((a) => a.address === addr);

  it('builds the USDC deposit: Phoenix token account, Ember deposit, deposit_funds, for the exact amount', async () => {
    const ixs = await builders.depositUsdc(OWNER, AMOUNT);
    assert.deepEqual(programs(ixs), [ATA_PROGRAM, EMBER_PROGRAM, PHOENIX_PROGRAM]);
    assert.ok(onlyOwnerSigns(ixs));
    assert.equal(dataHex(ixs[0]), '01', 'idempotent associated token account creation');
    assert.ok(dataHex(ixs[1]).endsWith(amountLe(AMOUNT)), 'Ember deposit carries the amount');
    assert.ok(dataHex(ixs[2]).endsWith(amountLe(AMOUNT)), 'deposit_funds carries the amount');
    assert.ok(touches(ixs[2], await traderAt(0)), 'deposits into the main account');
    assert.ok(!touches(ixs[2], await traderAt(1)), 'never an isolated sub-account');
  });

  it('builds the USDC withdrawal: approve exactly the amount to Ember, withdraw_funds, Ember withdraw', async () => {
    const ixs = await builders.withdrawUsdc(OWNER, AMOUNT);
    assert.deepEqual(programs(ixs), [ATA_PROGRAM, TOKEN_PROGRAM, ATA_PROGRAM, PHOENIX_PROGRAM, EMBER_PROGRAM]);
    assert.ok(onlyOwnerSigns(ixs));
    assert.equal(dataHex(ixs[1]), '04' + amountLe(AMOUNT), 'Token Approve for exactly the amount');
    assert.ok(dataHex(ixs[3]).endsWith(amountLe(AMOUNT)), 'withdraw_funds carries the amount');
    assert.ok(dataHex(ixs[4]).endsWith(amountLe(AMOUNT)), 'Ember withdraw carries the amount');
    assert.ok(touches(ixs[3], await traderAt(0)), 'withdraws from the main account');
  });

  it('delegates on the main account, not a sub-account', async () => {
    const ix = await builders.setPositionAuthority(OWNER, AGENT);
    assert.ok(touches(ix, await traderAt(0)));
    assert.ok(!touches(ix, await traderAt(1)));
  });

  it('targets portfolio 0, sub-account 0 only (ruling 7)', () => {
    assert.deepEqual(MAIN_ACCOUNT, { portfolioIndex: 0, subaccountIndex: 0 });
    assert.ok(Object.isFrozen(MAIN_ACCOUNT));
  });

  it('builds DelegateTrader to the agent key, signed by the owner alone', async () => {
    const ix = await builders.setPositionAuthority(OWNER, AGENT);
    assert.equal(ix.programAddress, PHOENIX_PROGRAM);
    const accounts = ix.accounts ?? [];
    const signers = accounts.filter((a) => isSigner(a.role));
    assert.deepEqual(signers.map((a) => a.address), [OWNER]);
    assert.ok(!accounts.some((a) => a.address === AGENT && isSigner(a.role)), 'the agent never signs a delegation');
  });

  it('names the new position authority as an account: the agent key, or the owner on revoke', async () => {
    const toAgent = await builders.setPositionAuthority(OWNER, AGENT);
    const revoke = await builders.setPositionAuthority(OWNER, OWNER);
    assert.equal(revoke.programAddress, PHOENIX_PROGRAM);
    assert.ok((toAgent.accounts ?? []).some((a) => a.address === AGENT && !isSigner(a.role)));
    assert.ok(!(revoke.accounts ?? []).some((a) => a.address === AGENT), 'a revoke does not mention the agent key');
  });

  it('builds the main-account registration signed by the owner (checks the account on RPC first)', async () => {
    const ix = await builders.registerMainAccount(OWNER);
    assert.equal(ix.programAddress, PHOENIX_PROGRAM);
    assert.ok((ix.accounts ?? []).some((a) => a.address === OWNER && isSigner(a.role)));
    assert.ok(rpcMethods.every((m) => m === 'getAccountInfo'));
  });

  it('refuses non-positive amounts before building', async () => {
    await assert.rejects(builders.depositUsdc(OWNER, 0n), RangeError);
    await assert.rejects(builders.withdrawUsdc(OWNER, -1n), RangeError);
  });
});

describe('builder client', () => {
  it('requires the plane RPC (no public fallback)', async () => {
    const { createBuilderClient } = await import('../src/venue/phoenix/builders.ts');
    assert.throws(() => createBuilderClient({ apiUrl: FIXTURE_API_URL, rpcUrl: '' }), RangeError);
    assert.throws(() => createBuilderClient({ apiUrl: FIXTURE_API_URL, rpcUrl: 'http://insecure.example' }), RangeError);
  });
});
