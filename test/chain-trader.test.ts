// The chain trader reader on real public mainnet bytes (captured by scripts/probe-chain-trader.ts from the gate
// burner owner after G7: delegation returned, flat, the G3 conditional orders account with no active stop).
// Offline: the RPC is a stand-in that serves only the captured accounts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getConditionalOrderCollectionDecoder, Side } from '@ellipsis-labs/rise';
import { after, before, describe, it } from 'node:test';
import { createAgentBuilders } from '../src/venue/phoenix/agent-builders.ts';
import { createAccountRpc, createChainTraderReader } from '../src/venue/phoenix/chain-trader.ts';
import { installPhoenixReplay, phoenixClient } from './helpers/agent.ts';
import { installReplay, type ReplayHandle } from './helpers/replay.ts';

interface Fixture {
  readonly owner: string;
  readonly traderAddress: string;
  readonly conditionalOrdersAddress: string;
  readonly accounts: Readonly<Record<string, string | null>>;
}
const FIX = JSON.parse(readFileSync(new URL('./fixtures/phoenix/chain-trader.json', import.meta.url), 'utf8')) as Fixture;

describe('chain trader reader (real account bytes)', () => {
  let replay: ReplayHandle;
  before(() => { replay = installPhoenixReplay(); });
  after(() => replay.restore());

  const rpc = (override: Partial<Record<string, string | null>> = {}) => ({
    async getAccountBase64(addr: string) {
      const all = { ...FIX.accounts, ...override };
      if (!(addr in all)) throw new Error(`offline test: unexpected account ${addr}`);
      const b64 = all[addr];
      return b64 ? new Uint8Array(Buffer.from(b64, 'base64')) : null;
    },
  });

  it('derives the same trader and conditional orders addresses and decodes both accounts', async () => {
    const s = await createChainTraderReader(phoenixClient(), rpc()).read(FIX.owner);
    assert.equal(s.traderAddress, FIX.traderAddress);
    assert.equal(s.conditionalOrdersAddress, FIX.conditionalOrdersAddress);
    assert.equal(s.exists, true);
    assert.equal(s.authority, FIX.owner);
    assert.equal(s.positionAuthority, FIX.owner, 'G7 returned the delegation to the owner');
    assert.equal(s.conditionalOrdersExists, true);
    assert.equal(s.positions.size, 0);
    assert.deepEqual(s.occupiedConditionalOrderIndices, []);
    assert.equal(s.stops.size, 0);
  });

  it('reports a missing trader without failing, and fails closed on an undecodable conditional orders account', async () => {
    const none = await createChainTraderReader(phoenixClient(), rpc({ [FIX.traderAddress]: null })).read(FIX.owner);
    assert.equal(none.exists, false);
    const garbage = Buffer.from([1, 2, 3, 4]).toString('base64');
    await assert.rejects(createChainTraderReader(phoenixClient(), rpc({ [FIX.conditionalOrdersAddress]: garbage })).read(FIX.owner));
  });
});

// The active-stop mapping (executor spec section 3, the audit's open point). The fixture is written by
// scripts/executor-smoke.ts --live right after its open_short, and only when its own probe passed.
const ACTIVE_URL = new URL('./fixtures/phoenix/chain-trader-active-stop.json', import.meta.url);

describe('chain trader reader, active stop (real account bytes from the live smoke)', () => {
  let replay: ReplayHandle;
  before(() => { replay = installPhoenixReplay(); });
  after(() => replay.restore());

  it('decodes the one-lot short and maps its one stop to the SOL market, with the trigger the run sent', async () => {
    const fix = JSON.parse(readFileSync(ACTIVE_URL, 'utf8')) as Fixture & {
      readonly privyWallet: string; readonly market: string; readonly lots: string; readonly sentTriggerTicks: string; readonly sentExecutionTicks: string;
    };
    const accounts = { async getAccountBase64(addr: string) {
      if (!(addr in fix.accounts)) throw new Error(`offline test: unexpected account ${addr}`);
      const b64 = fix.accounts[addr];
      return b64 ? new Uint8Array(Buffer.from(b64, 'base64')) : null;
    } };
    const s = await createChainTraderReader(phoenixClient(), accounts).read(fix.owner);
    const sol = await createAgentBuilders(phoenixClient()).market('SOL');
    assert.equal(fix.market, 'SOL');
    assert.equal(s.authority, fix.owner);
    assert.equal(s.positionAuthority, fix.privyWallet, 'delegated to the Privy wallet during the smoke');
    assert.deepEqual([...s.positions], [[sol.assetId, BigInt(fix.lots)]]);
    assert.equal(s.occupiedConditionalOrderIndices.length, 1);
    const index = s.occupiedConditionalOrderIndices[0] as number;
    assert.equal(s.stops.get(index), sol.assetId);
    assert.deepEqual(s.stopDetails?.get(index), { valid: true, triggerTicks: 8358n, executionTicks: 8442n });
    // SOL's asset id is 0, which an empty slot also decodes to: the order must carry what the run sent.
    const raw = fix.accounts[fix.conditionalOrdersAddress] as string;
    const order = getConditionalOrderCollectionDecoder().decode(Buffer.from(raw, 'base64')).orders[index];
    assert.ok(order);
    assert.equal(order.isActive, true, 'a cancelled slot keeps its old contents, so activity is checked too');
    assert.equal(order.greaterTriggerOrder.isActive, true);
    assert.equal(order.lessTriggerOrder.isActive, false);
    assert.equal(Number(order.greaterTriggerOrder.tradeSide), Side.Bid);
    assert.equal(order.usePercent, true);
    assert.equal(Number(order.percent), 100);
    assert.equal(BigInt(order.greaterTriggerOrder.triggerPrice), BigInt(fix.sentTriggerTicks));
    assert.equal(BigInt(order.greaterTriggerOrder.executionPrice), BigInt(fix.sentExecutionTicks));
  });
});
it('coherent pair retries two minimum-context-slot responses before decoding', async t => {
  let reads = 0;
  const replay = installReplay((_url, init) => {
    const req = JSON.parse(String(init?.body)) as { id: number; method: string; params: [string[], { minContextSlot: number }] };
    assert.equal(req.method, 'getMultipleAccounts');
    assert.equal(req.params[1].minContextSlot, 150);
    const prefix = { jsonrpc: '2.0', id: req.id };
    return Response.json(++reads < 3 ? { ...prefix, error: { code: -32016, message: 'Minimum context slot has not been reached' } } :
      { ...prefix, result: { context: { slot: 151 }, value: [null, null] } });
  });
  t.after(() => replay.restore());
  const result = await createAccountRpc('https://offline.invalid', true).getPair!([FIX.traderAddress, FIX.conditionalOrdersAddress], 150n);
  assert.equal(reads, 3); assert.deepEqual(result, { data: null, cond: null, slot: 151n });
});
