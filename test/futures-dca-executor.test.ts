// Futures DCA executor steps (docs/specs/futures-dca.md v0.4.1 sections 5.5 and 6), offline: the real Rise builders
// over the recorded exchange snapshot, a scriptable fake chain, a fake DCA chain view and a recording signer that only
// shapes the wire (the DCA signer's own checks are fork B1's and tested there).
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Direction, getPlaceMarketOrderDecoder, getPlacePositionConditionalOrderDecoder, OrderFlags, Side, StopLossOrderKind } from '@ellipsis-labs/rise';
import { getBase58Decoder, getCompiledTransactionMessageDecoder, getTransactionEncoder, type Instruction } from '@solana/kit';
import pg from 'pg';
import { resolveMessage } from '../src/chain/transactions.ts';
import { createAgentExecutor, type AgentExecutor, type DcaStepContext, type ExecutorDeps, type StepOutcome } from '../src/executor/executor.ts';
import { dcaJournalOutcome, dcaStepOutcome } from '../src/executor/dca-outcome.ts';
import { blockTransactionIndex } from '../src/venue/phoenix/dca-confirmation.ts';
import { unavailableSwapSource } from '../src/executor/swap.ts';
import type { AgentSignRequest, AgentSigner, SignedAgentTx } from '../src/signer/privy/types.ts';
import { createMemoryExecutionStore, type ExecutionStore, type TxAttempt } from '../src/store/execution.ts';
import { createPostgresExecutionStore } from '../src/store/execution-postgres.ts';
import { createMemoryStore, type MemoryStore } from '../src/store/memory.ts';
import type { DcaAction, DcaChainView, DcaConditionalView } from '../src/strategies/futures-dca/io.ts';
import { dcaUnitPrice } from '../src/strategies/futures-dca/config.ts';
import { type AgentBuilders, type AgentMarket, createAgentBuilders } from '../src/venue/phoenix/agent-builders.ts';
import { type FakeChain, fakeChain, installPhoenixReplay, newKey, phoenixClient } from './helpers/agent.ts';
import type { ReplayHandle } from './helpers/replay.ts';

const [owner, agentKey, feeKey] = await Promise.all([newKey(), newKey(), newKey()]);
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';
const BRACKET = { takeProfit: { triggerTicks: 10_150n, executionTicks: 10_125n }, stopLoss: { triggerTicks: 9_700n, executionTicks: 9_215n } };

/** Shapes a wire with fake signatures, unique per attempt (the journal enforces unique signatures). */
function fakeSign(req: AgentSignRequest): SignedAgentTx {
  const c = getCompiledTransactionMessageDecoder().decode(req.message);
  const signers = c.staticAccounts.slice(0, c.header.numSignerAccounts);
  const sigs: Record<string, Uint8Array> = {};
  signers.forEach((a, i) => {
    const s = new Uint8Array(64).fill(i + 1);
    s.set(Buffer.from(req.attemptKey.slice(0, 64), 'hex').subarray(0, 32), 0);
    sigs[a] = s;
  });
  const encodable = { messageBytes: req.message, signatures: sigs } as unknown as Parameters<ReturnType<typeof getTransactionEncoder>['encode']>[0];
  const wire = new Uint8Array(getTransactionEncoder().encode(encodable));
  return { wire, signature: getBase58Decoder().decode(sigs[signers[0]!]!), programs: [] };
}

const leg = (over: Partial<DcaConditionalView['greater']> = {}): DcaConditionalView['greater'] => ({
  active: false, kind: 'ioc', tradeSide: 'sell', direction: 'greater', triggerTicks: 1n, executionTicks: 1n, positionSequenceNumber: 1, ...over,
});

describe('Futures DCA executor steps', () => {
  let replay: ReplayHandle;
  let sol: AgentMarket;
  let store: MemoryStore;
  let journal: ExecutionStore;
  let chain: FakeChain;
  let view: { -readonly [K in keyof DcaChainView]: DcaChainView[K] };
  let requests: AgentSignRequest[];
  let kill: boolean;
  let flagCalls: boolean[];
  let builders: AgentBuilders;
  let deps: ExecutorDeps;
  let executor: AgentExecutor;
  let mark: { markPrice: string; oraclePrice: string; asOf: string };
  const client = phoenixClient();
  const realBuilders = createAgentBuilders(client);
  const parties = { owner: owner.address, agent: agentKey.address };

  before(async () => {
    replay = installPhoenixReplay();
    sol = await realBuilders.market('SOL');
  });
  after(() => replay.restore());

  /** A flag that answers `true` for the first `onFor` calls, then `false`. */
  const ctx = (onFor = Infinity): DcaStepContext => {
    flagCalls = [];
    return { deploymentId: 'dep-1', flagOn: () => {
      const on = flagCalls.length < onFor;
      flagCalls.push(on);
      return on;
    } };
  };

  async function setup(strategyId: 'futures-dca' | 'grid' = 'futures-dca', withDca = true) {
    store = createMemoryStore();
    journal = createMemoryExecutionStore();
    chain = fakeChain();
    requests = [];
    kill = false;
    builders = realBuilders;
    mark = { markPrice: '100', oraclePrice: '100.1', asOf: new Date().toISOString() };
    view = {
      observedSlot: 1_000n, position: { lots: 0n, sequence: null }, otherPositions: [], orders: [],
      conditionalAccountExists: false, conditionalCapacity: 32, conditionalOccupied: 0, conditionals: [],
      accountEquityMicro: 100_000_000n, bestBidTicks: 9_999n, bestAskTicks: 10_001n,
    };
    const t = new Date().toISOString();
    await store.insertAgent({
      agentId: 'd1', owner: owner.address, portfolioIndex: 0, subaccountIndex: 0, agentKey: agentKey.address, state: 'running', heldReason: null,
      strategyId, market: 'SOL', preset: 'ladder-3-15', params: {}, depositedMicro: 100_000_000n,
      createdAt: t, startedAt: t, stoppedAt: null, updatedAt: t,
    });
    await journal.insertAgentWallet({ owner: owner.address, walletId: 'wallet-1', address: agentKey.address });
    const signer: AgentSigner = {
      ensureAgentWallet: async () => { throw new Error('unused'); },
      async signAgentTransaction(req) {
        requests.push(req);
        return fakeSign(req);
      },
    };
    deps = {
      store, executionStore: journal, signer, chain, swaps: unavailableSwapSource,
      get builders() { return builders; },
      traders: { read: async () => ({ exists: true, traderAddress: 'unused', conditionalOrdersAddress: 'unused', conditionalOrdersExists: view.conditionalAccountExists,
        authority: owner.address, positionAuthority: agentKey.address, positions: new Map(), spotCollateral: new Map(), occupiedConditionalOrderIndices: [], stops: new Map() }) },
      marks: { read: async () => mark },
      feePayer: feeKey.address, computeUnitPrice: 100_000n, killSwitch: () => kill,
      wait: { pollMs: 1, timeoutMs: 15, sleep: async () => {} },
      allowMemoryStore: true,
      ...(withDca ? { dca: {
        chain: async () => ({ ...view }),
        placed: async () => [{ clientOrderId: 42n, orderSeq: 7_000n }],
        transactionIndex: async () => 7,
      } } : {}),
    };
    executor = createAgentExecutor(deps);
  }
  beforeEach(() => setup());

  /** The Phoenix instructions of the last signed message (after the two ComputeBudget instructions). */
  const lastIxs = () => {
    const ixs = resolveMessage(requests.at(-1)!.message, {}).instructions;
    assert.deepEqual(ixs.slice(0, 2).map((i) => i.programAddress), [COMPUTE_BUDGET, COMPUTE_BUDGET], 'the permitted ComputeBudget prefix');
    return ixs.slice(2);
  };
  const same = (got: { data?: Uint8Array | ArrayLike<number> }, want: Instruction) => assert.deepEqual(new Uint8Array(got.data ?? []), new Uint8Array(want.data ?? []));
  const attempts = () => journal.listAttempts({ agentId: 'd1', statuses: ['prepared', 'refused', 'sending', 'confirmed', 'failed_on_chain', 'expired', 'unknown', 'abandoned'] });

  const open = (over: Partial<Extract<DcaAction, { kind: 'dca_open' }>> = {}): DcaAction => ({
    kind: 'dca_open', actionId: 'open-1', roundNo: 1, side: 'buy', baseLots: 42n, limitTicks: 10_100n, anchorTicks: 10_000n, capitalMicro: 100_000_000n,
    bracket: BRACKET, ...over,
  });

  it('dca_open: create account, market IOC and the two-leg bracket in one transaction; journaled with its index', async () => {
    const r = await executor.runDcaStep('d1', open(), ctx());
    assert.equal(r.status, 'confirmed');
    assert.equal(r.status === 'confirmed' ? r.transactionIndex : null, 7);
    const ixs = lastIxs();
    assert.equal(ixs.length, 3);
    same(ixs[0]!, await realBuilders.createConditionalOrdersAccount({ ...parties, feePayer: feeKey.address }));
    same(ixs[1]!, await realBuilders.marketOrder({ ...parties, symbol: 'SOL', side: 'buy', lots: 42n, limitTicks: 10_100n, reduceOnly: false }));
    same(ixs[2]!, await realBuilders.positionBracket({ ...parties, feePayer: feeKey.address, symbol: 'SOL', positionSide: 'long', ...BRACKET }));
    const req = requests.at(-1)!;
    assert.equal(req.purpose, 'dca_open');
    assert.deepEqual(req.intent.dca, { deploymentId: 'dep-1', agentId: 'd1', action: open() });
    assert.equal(req.intent.intentId, 'open-1');
    const [a] = await attempts();
    assert.equal(a?.status, 'confirmed');
    assert.equal(a?.transactionIndex, 7);
  });

  it('the bracket: one position conditional, 100 %, both legs IOC, long and short directions', async () => {
    for (const positionSide of ['long', 'short'] as const) {
      const b = positionSide === 'long' ? BRACKET : { takeProfit: { triggerTicks: 9_850n, executionTicks: 9_874n }, stopLoss: { triggerTicks: 10_300n, executionTicks: 10_815n } };
      const ix = await realBuilders.positionBracket({ ...parties, feePayer: feeKey.address, symbol: 'SOL', positionSide, ...b });
      const p = getPlacePositionConditionalOrderDecoder().decode(new Uint8Array(ix.data ?? []));
      const g = p.greaterTriggerOrder;
      const l = p.lessTriggerOrder;
      assert.ok(g && l, 'both legs present');
      assert.equal(p.sizePercent, 100);
      assert.equal(p.sizeBaseLots, null);
      assert.equal(p.assetId, sol.assetId);
      const tradeSide = positionSide === 'long' ? Side.Ask : Side.Bid;
      for (const t of [g, l]) {
        assert.equal(t.orderKind, StopLossOrderKind.IOC);
        assert.equal(t.tradeSide, tradeSide);
      }
      assert.equal(g.triggerDirection, Direction.GreaterThan);
      assert.equal(l.triggerDirection, Direction.LessThan);
      const tp = positionSide === 'long' ? g : l;
      const sl = positionSide === 'long' ? l : g;
      assert.deepEqual([tp.triggerPrice, tp.executionPrice, sl.triggerPrice, sl.executionPrice].map(BigInt),
        [b.takeProfit.triggerTicks, b.takeProfit.executionTicks, b.stopLoss.triggerTicks, b.stopLoss.executionTicks]);
    }
    await assert.rejects(realBuilders.positionBracket({ ...parties, feePayer: feeKey.address, symbol: 'SOL', positionSide: 'long',
      takeProfit: BRACKET.stopLoss, stopLoss: BRACKET.takeProfit }), RangeError);
  });

  it('dca_open with an existing conditional account adds no create instruction', async () => {
    view.conditionalAccountExists = true;
    assert.equal((await executor.runDcaStep('d1', open(), ctx())).status, 'confirmed');
    assert.equal(lastIxs().length, 2);
  });

  it('dca_open is refused on a market that is not empty: position, live order, active leg; an expired order does not count', async () => {
    view.position = { lots: 5n, sequence: 3 };
    assert.deepEqual(await executor.runDcaStep('d1', open(), ctx()), { status: 'refused', reason: 'position_exists' });
    view.position = { lots: 0n, sequence: null };
    view.orders = [{ symbol: 'SOL', orderSeq: 1n, side: 'buy', priceTicks: 9_000n, remainingLots: 1n, lastValidSlot: null }];
    assert.deepEqual(await executor.runDcaStep('d1', open(), ctx()), { status: 'refused', reason: 'market_not_empty' });
    view.orders = [{ symbol: 'SOL', orderSeq: 1n, side: 'buy', priceTicks: 9_000n, remainingLots: 1n, lastValidSlot: 999n }];
    view.conditionals = [{ index: 0, sequenceNumber: 9n, active: true, unattached: true, usePercent: true, percent: 100, greater: leg({ active: true }), less: leg() }];
    assert.deepEqual(await executor.runDcaStep('d1', open(), ctx()), { status: 'refused', reason: 'market_not_empty' });
    view.conditionals = [{ index: 0, sequenceNumber: 9n, active: false, unattached: true, usePercent: true, percent: 100, greater: leg(), less: leg() }];
    assert.equal((await executor.runDcaStep('d1', open({ actionId: 'open-2' }), ctx())).status, 'confirmed', 'an inert index and an expired order do not block');
    assert.equal(chain.sent.length, 1);
  });

  it('dca_open that does not fit one transaction is refused whole: the base is never sent alone', async () => {
    builders = { ...realBuilders, positionBracket: async (p) => {
      const ix = await realBuilders.positionBracket(p);
      return { ...ix, data: new Uint8Array(1_300) };
    } };
    assert.deepEqual(await executor.runDcaStep('d1', open(), ctx()), { status: 'refused', reason: 'too_large' });
    assert.equal(chain.sent.length, 0);
    assert.equal((await attempts()).length, 0);
  });

  it('dca_place: one post-only per add with its tagged id; placed identities are returned and journaled', async () => {
    view.position = { lots: 42n, sequence: 3 };
    const orders = [
      { slot: 1, side: 'buy' as const, priceTicks: 9_700n, lots: 32n, clientOrderId: (1n << 64n) + 11n, lastValidSlot: 4_000n },
      { slot: 2, side: 'buy' as const, priceTicks: 9_400n, lots: 33n, clientOrderId: (1n << 64n) + 12n, lastValidSlot: 4_000n },
    ];
    const r = await executor.runDcaStep('d1', { kind: 'dca_place', actionId: 'place-1', roundNo: 1, orders }, ctx());
    assert.equal(r.status, 'confirmed');
    assert.deepEqual(r.status === 'confirmed' ? r.placed : null, [{ clientOrderId: 42n, orderSeq: 7_000n }]);
    const ixs = lastIxs();
    assert.equal(ixs.length, 2);
    for (let i = 0; i < 2; i++) same(ixs[i]!, await realBuilders.postOnly({ ...parties, symbol: 'SOL', order: orders[i]! }));
    assert.equal(requests.at(-1)!.purpose, 'dca_place');
    assert.deepEqual((await attempts())[0]?.placed, [{ clientOrderId: '42', orderSeq: '7000' }]);
  });

  it('dca_place is refused flat, on the reducing side, or with an expired order', async () => {
    const order = { slot: 1, side: 'buy' as const, priceTicks: 9_700n, lots: 32n, clientOrderId: 11n, lastValidSlot: 4_000n };
    assert.deepEqual(await executor.runDcaStep('d1', { kind: 'dca_place', actionId: 'p', roundNo: 1, orders: [order] }, ctx()), { status: 'refused', reason: 'no_position' });
    view.position = { lots: -42n, sequence: 3 };
    assert.deepEqual(await executor.runDcaStep('d1', { kind: 'dca_place', actionId: 'p', roundNo: 1, orders: [order] }, ctx()), { status: 'refused', reason: 'invalid_step' });
    view.position = { lots: 42n, sequence: 3 };
    assert.deepEqual(await executor.runDcaStep('d1', { kind: 'dca_place', actionId: 'p', roundNo: 1, orders: [{ ...order, lastValidSlot: 1_000n }] }, ctx()), { status: 'refused', reason: 'invalid_step' });
    assert.equal(chain.sent.length, 0);
  });

  it('rebracket: cancel the named index, then place the bracket; an index not in the market is refused', async () => {
    view.position = { lots: 74n, sequence: 3 };
    view.conditionalAccountExists = true;
    view.conditionals = [{ index: 2, sequenceNumber: 9n, active: true, unattached: true, usePercent: true, percent: 100, greater: leg({ active: true }), less: leg({ active: true, direction: 'less' }) }];
    assert.equal((await executor.runDcaStep('d1', { kind: 'rebracket', actionId: 'rb', cancelIndex: 2, bracket: BRACKET }, ctx())).status, 'confirmed');
    const ixs = lastIxs();
    assert.equal(ixs.length, 2);
    same(ixs[0]!, await realBuilders.cancelStop({ ...parties, symbol: 'SOL', index: 2 }));
    same(ixs[1]!, await realBuilders.positionBracket({ ...parties, feePayer: feeKey.address, symbol: 'SOL', positionSide: 'long', ...BRACKET }));
    assert.equal(requests.at(-1)!.purpose, 'dca_bracket');
    assert.deepEqual(await executor.runDcaStep('d1', { kind: 'rebracket', actionId: 'rb2', cancelIndex: 5, bracket: BRACKET }, ctx()), { status: 'refused', reason: 'invalid_step' });
  });

  it('dca_stop: one position stop leg for the named position; another sequence is refused', async () => {
    view.position = { lots: -10n, sequence: 4 };
    view.conditionalAccountExists = true;
    assert.equal((await executor.runDcaStep('d1', { kind: 'dca_stop', actionId: 'st', positionSequence: 4, triggerTicks: 10_300n, executionTicks: 10_815n }, ctx())).status, 'confirmed');
    const ixs = lastIxs();
    assert.equal(ixs.length, 1);
    same(ixs[0]!, await realBuilders.positionStop({ ...parties, feePayer: feeKey.address, symbol: 'SOL', positionSide: 'short', triggerTicks: 10_300n, executionTicks: 10_815n }));
    assert.equal(requests.at(-1)!.purpose, 'dca_stop');
    assert.deepEqual(await executor.runDcaStep('d1', { kind: 'dca_stop', actionId: 'st2', positionSequence: 5, triggerTicks: 10_300n, executionTicks: 10_815n }, ctx()),
      { status: 'refused', reason: 'position_changed' });
  });

  it('dca_exit: exactly one reduce-only IOC with numBaseLots = minBaseLotsToFill = the chain size, no cancel', async () => {
    view.position = { lots: 74n, sequence: 3 };
    const r = await executor.runDcaStep('d1', { kind: 'dca_exit', actionId: 'tp', reason: 'take_profit', positionSequence: 3, lots: 74n, worstPriceTicks: 10_125n }, ctx());
    assert.equal(r.status, 'confirmed');
    const ixs = lastIxs();
    assert.equal(ixs.length, 1, 'one IOC and nothing else');
    const want = await realBuilders.marketOrder({ ...parties, symbol: 'SOL', side: 'sell', lots: 74n, limitTicks: 10_125n, reduceOnly: true });
    assert.equal(ixs[0]!.programAddress, want.programAddress);
    same(ixs[0]!, want);
    const p = getPlaceMarketOrderDecoder().decode(ixs[0]!.data);
    assert.equal(BigInt(p.numBaseLots), 74n);
    assert.equal(BigInt(p.minBaseLotsToFill), 74n);
    assert.equal(p.orderFlags, OrderFlags.ReduceOnly);
    assert.equal(p.side, Side.Ask);
    assert.equal(p.priceInTicks === null ? null : BigInt(p.priceInTicks), 10_125n);
    assert.equal(requests.at(-1)!.purpose, 'dca_exit');
  });

  it('dca_exit under the close guard prices from a fresh mark; a stale mark refuses; a changed size refuses', async () => {
    view.position = { lots: -20n, sequence: 6 };
    assert.equal((await executor.runDcaStep('d1', { kind: 'dca_exit', actionId: 'c1', reason: 'dca_close', positionSequence: 6, lots: 20n, worstPriceTicks: null }, ctx())).status, 'confirmed');
    const p = getPlaceMarketOrderDecoder().decode(lastIxs()[0]!.data);
    assert.equal(p.side, Side.Bid);
    assert.equal(p.priceInTicks === null ? null : BigInt(p.priceInTicks), realBuilders.priceToTicks(sol, 101_000_000n, 'buy'));
    mark = { ...mark, asOf: new Date(Date.now() - 6 * 60_000).toISOString() };
    assert.deepEqual(await executor.runDcaStep('d1', { kind: 'dca_exit', actionId: 'c2', reason: 'dca_close', positionSequence: 6, lots: 20n, worstPriceTicks: null }, ctx()),
      { status: 'refused', reason: 'price_unusable' });
    assert.deepEqual(await executor.runDcaStep('d1', { kind: 'dca_exit', actionId: 'c3', reason: 'round_close', positionSequence: 6, lots: 19n, worstPriceTicks: 10_000n }, ctx()),
      { status: 'refused', reason: 'position_changed' });
    assert.deepEqual(await executor.runDcaStep('d1', { kind: 'dca_exit', actionId: 'c4', reason: 'round_close', positionSequence: 7, lots: 20n, worstPriceTicks: 10_000n }, ctx()),
      { status: 'refused', reason: 'position_changed' });
  });

  it('cancel_adds and cancel_legs build the exact cancels; a changed conditional sequence or too many indices refuse', async () => {
    assert.equal((await executor.runDcaStep('d1', { kind: 'cancel_adds', actionId: 'ca', mode: 'all', orders: [] }, ctx())).status, 'confirmed');
    same(lastIxs()[0]!, await realBuilders.cancelAllOrders({ ...parties, symbol: 'SOL' }));
    const ids = [{ orderSeq: (1n << 63n) | 5n, side: 'buy' as const, priceTicks: 9_700n }];
    assert.equal((await executor.runDcaStep('d1', { kind: 'cancel_adds', actionId: 'cb', mode: 'by_id', orders: ids }, ctx())).status, 'confirmed');
    same(lastIxs()[0]!, await realBuilders.cancelById({ ...parties, symbol: 'SOL', orders: ids }));
    view.conditionals = [1, 2].map((index) => ({ index, sequenceNumber: BigInt(index) + 10n, active: true, unattached: true, usePercent: true, percent: 100, greater: leg(), less: leg() }));
    assert.equal((await executor.runDcaStep('d1', { kind: 'cancel_legs', actionId: 'cl', indices: [{ index: 1, sequenceNumber: 11n }, { index: 2, sequenceNumber: 12n }] }, ctx())).status, 'confirmed');
    const ixs = lastIxs();
    same(ixs[0]!, await realBuilders.cancelStop({ ...parties, symbol: 'SOL', index: 1 }));
    same(ixs[1]!, await realBuilders.cancelStop({ ...parties, symbol: 'SOL', index: 2 }));
    assert.equal(requests.at(-1)!.purpose, 'dca_cancel');
    assert.deepEqual(await executor.runDcaStep('d1', { kind: 'cancel_legs', actionId: 'cl2', indices: [{ index: 1, sequenceNumber: 99n }] }, ctx()), { status: 'refused', reason: 'position_changed' });
    const five = [0, 1, 2, 3, 4].map((index) => ({ index, sequenceNumber: 1n }));
    assert.deepEqual(await executor.runDcaStep('d1', { kind: 'cancel_legs', actionId: 'cl3', indices: five }, ctx()), { status: 'refused', reason: 'invalid_step' });
  });

  it('priority fee per action (operator, 2026-12-08): adds and the near-expiry refresh cancel go at 2,000; every other DCA transaction at 100,000', () => {
    const ids = [{ orderSeq: 5n, side: 'buy' as const, priceTicks: 9_700n }];
    const place: DcaAction = { kind: 'dca_place', actionId: 'p', roundNo: 1, orders: [] };
    assert.equal(dcaUnitPrice('dca_place', place), 2_000n);
    const act = (a: DcaAction): DcaAction => a;
    assert.equal(dcaUnitPrice('dca_cancel', act({ kind: 'cancel_adds', actionId: 'r', mode: 'by_id', orders: ids, refresh: true })), 2_000n);
    assert.equal(dcaUnitPrice('dca_cancel', act({ kind: 'cancel_adds', actionId: 'c', mode: 'by_id', orders: ids })), 100_000n, 'a protective cancel');
    assert.equal(dcaUnitPrice('dca_cancel', act({ kind: 'cancel_adds', actionId: 'c', mode: 'all', orders: [] })), 100_000n);
    assert.equal(dcaUnitPrice('dca_cancel', act({ kind: 'cancel_legs', actionId: 'l', indices: [] })), 100_000n);
    for (const a of [open(), { kind: 'rebracket', actionId: 'b', cancelIndex: null, bracket: BRACKET }, { kind: 'dca_stop', actionId: 's', positionSequence: 3, triggerTicks: 1n, executionTicks: 1n },
      { kind: 'dca_exit', actionId: 'e', reason: 'dca_close', positionSequence: 3, lots: 1n, worstPriceTicks: null }] as DcaAction[]) {
      assert.equal(dcaUnitPrice(a.kind === 'rebracket' ? 'dca_bracket' : a.kind, a), 100_000n, a.kind);
    }
    assert.equal(dcaUnitPrice('dca_cancel', place), 100_000n, 'a purpose and action that do not match keep the protective price');
  });

  it('the signed message carries the per-action price: refresh cancel and adds cheap, a protective cancel not (operator, 2026-12-08)', async () => {
    executor = createAgentExecutor({ ...deps, computeUnitPriceFor: (purpose, step) => dcaUnitPrice(purpose, step) });
    const unitPrice = () => {
      const ix = resolveMessage(requests.at(-1)!.message, {}).instructions.find((i) => i.programAddress === COMPUTE_BUDGET && i.data?.[0] === 3)!;
      return Buffer.from(ix.data!).readBigUInt64LE(1);
    };
    const ids = [{ orderSeq: (1n << 63n) | 5n, side: 'buy' as const, priceTicks: 9_700n }];
    assert.equal((await executor.runDcaStep('d1', { kind: 'cancel_adds', actionId: 'r1', mode: 'by_id', orders: ids, refresh: true }, ctx())).status, 'confirmed');
    assert.equal(unitPrice(), 2_000n);
    const cheap = BigInt((await attempts()).find((a) => a.intentId === 'r1')!.feeBoundLamports);
    assert.equal((await executor.runDcaStep('d1', { kind: 'cancel_adds', actionId: 'c1', mode: 'by_id', orders: ids }, ctx())).status, 'confirmed');
    assert.equal(unitPrice(), 100_000n);
    assert.ok(cheap < BigInt((await attempts()).find((a) => a.intentId === 'c1')!.feeBoundLamports), 'the journaled fee bound follows the price');
    view.position = { lots: 42n, sequence: 3 };
    const orders = [{ slot: 1, side: 'buy' as const, priceTicks: 9_700n, lots: 32n, clientOrderId: (1n << 64n) + 11n, lastValidSlot: 4_000n }];
    assert.equal((await executor.runDcaStep('d1', { kind: 'dca_place', actionId: 'p1', roundNo: 1, orders }, ctx())).status, 'confirmed');
    assert.equal(unitPrice(), 2_000n);
  });

  it('a risk-adding step with the flag off is refused up front; risk-reducing steps still run', async () => {
    assert.deepEqual(await executor.runDcaStep('d1', open(), ctx(0)), { status: 'refused', reason: 'strategy_disabled' });
    assert.equal((await attempts()).length, 0);
    assert.equal((await executor.runDcaStep('d1', { kind: 'cancel_adds', actionId: 'ca', mode: 'all', orders: [] }, ctx(0))).status, 'confirmed');
  });

  it('the flag or the kill switch turning on between signing and sending discards the signed bytes (R27)', async () => {
    // The flag answers true at the start of the step, false right before the send.
    assert.deepEqual(await executor.runDcaStep('d1', open(), ctx(1)), { status: 'refused', reason: 'strategy_disabled' });
    assert.equal(chain.sent.length, 0);
    const [a] = await attempts();
    assert.equal(a?.status, 'abandoned');
    assert.equal(a?.error, 'strategy_disabled');
    // The kill switch flips during signing.
    deps.signer.signAgentTransaction = async (req) => { kill = true; requests.push(req); return fakeSign(req); };
    executor = createAgentExecutor(deps);
    // The same bytes again would be the same journal key (busy): a new open is a new message.
    assert.deepEqual(await executor.runDcaStep('d1', open({ actionId: 'open-same' }), ctx()), { status: 'refused', reason: 'busy' });
    assert.deepEqual(await executor.runDcaStep('d1', open({ actionId: 'open-k', baseLots: 41n }), ctx()), { status: 'refused', reason: 'kill_switch' });
    assert.equal(chain.sent.length, 0);
  });

  it('only a futures-dca agent runs DCA steps, and only with the DCA dependencies', async () => {
    await setup('grid');
    assert.deepEqual(await executor.runDcaStep('d1', open(), ctx()), { status: 'refused', reason: 'invalid_step' });
    await setup('futures-dca', false);
    assert.deepEqual(await executor.runDcaStep('d1', open(), ctx()), { status: 'refused', reason: 'dca_unavailable' });
    await setup();
    assert.deepEqual(await executor.runDcaStep('d1', open(), { deploymentId: '', flagOn: () => true }), { status: 'refused', reason: 'invalid_step' });
  });

  it('a failed chain read before a send is read once more; failing twice refuses (operator, 2026-12-07)', async () => {
    const flaky = (fails: number) => {
      let left = fails;
      deps = { ...deps, dca: { ...deps.dca!, readRetryMs: 0, chain: async () => { if (left-- > 0) throw new Error('rpc'); return { ...view }; } } };
      executor = createAgentExecutor(deps);
    };
    flaky(1);
    const once = await executor.runDcaStep('d1', open({ actionId: 'open-r1' }), ctx());
    assert.notDeepEqual(once, { status: 'refused', reason: 'dca_unavailable' }, 'one transient failure does not refuse the step');
    assert.equal(chain.sent.length, 1);
    await setup();
    flaky(2);
    assert.deepEqual(await executor.runDcaStep('d1', open({ actionId: 'open-r2' }), ctx()), { status: 'refused', reason: 'dca_unavailable' });
    assert.equal(chain.sent.length, 0);
  });

  it('a failed simulation journals and sends nothing', async () => {
    chain.simulateResult = { ok: false, unitsConsumed: null };
    assert.deepEqual(await executor.runDcaStep('d1', open(), ctx()), { status: 'simulation_failed' });
    assert.equal((await attempts()).length, 0);
  });
});

describe('Futures DCA attempt outcomes', () => {
  const action: DcaAction = { kind: 'dca_exit', actionId: 'x1', reason: 'take_profit', positionSequence: 3, lots: 10n, worstPriceTicks: 100n };
  const results: [StepOutcome, unknown][] = [
    [{ status: 'confirmed', signature: 'sig', slot: 5n, transactionIndex: 2 }, { kind: 'confirmed', actionId: 'x1', signature: 'sig', slot: 5n, transactionIndex: 2 }],
    [{ status: 'confirmed', signature: 'sig', slot: 5n, placed: [{ clientOrderId: 1n, orderSeq: 2n }] },
      { kind: 'confirmed', actionId: 'x1', signature: 'sig', slot: 5n, transactionIndex: null, placed: [{ clientOrderId: 1n, orderSeq: 2n }] }],
    [{ status: 'reconcile_pending', signature: 'sig' }, { kind: 'open' }],
    [{ status: 'refused', reason: 'busy' }, { kind: 'open' }],
    [{ status: 'refused', reason: 'sign_policy_rejected' }, { kind: 'failed', actionId: 'x1', reason: 'refused', refusal: 'sign_policy_rejected' }],
    [{ status: 'skipped', reason: 'nothing_to_do' }, { kind: 'failed', actionId: 'x1', reason: 'abandoned', refusal: 'nothing_to_do' }],
    [{ status: 'failed_on_chain', signature: 'sig' }, { kind: 'failed', actionId: 'x1', reason: 'failed_on_chain' }],
    [{ status: 'expired', signature: 'sig' }, { kind: 'failed', actionId: 'x1', reason: 'expired' }],
    [{ status: 'simulation_failed' }, { kind: 'failed', actionId: 'x1', reason: 'simulation_failed' }],
  ];
  it('maps every immediate result; an IOC minimum not met is a failure on chain', () => {
    for (const [r, want] of results) assert.deepEqual(dcaStepOutcome(action, r), want);
  });

  const row = (over: Partial<TxAttempt>): TxAttempt => ({
    attemptKey: 'k', agentId: 'a', purpose: 'dca_exit', intentId: 'x1', step: 'dca_exit', blockhash: 'b', lastValidBlockHeight: '1',
    feeBoundLamports: '1', signature: 'sig', status: 'confirmed', slot: '9', error: null, createdAt: 't', updatedAt: 't', ...over,
  });
  it('maps every journaled status, with the transaction index and placed identities', () => {
    assert.deepEqual(dcaJournalOutcome(null), { kind: 'none' });
    for (const status of ['prepared', 'sending', 'unknown'] as const) assert.deepEqual(dcaJournalOutcome(row({ status })), { kind: 'open' });
    assert.deepEqual(dcaJournalOutcome(row({ transactionIndex: 4, placed: [{ clientOrderId: '3', orderSeq: '8' }] })),
      { kind: 'confirmed', actionId: 'x1', signature: 'sig', slot: 9n, transactionIndex: 4, placed: [{ clientOrderId: 3n, orderSeq: 8n }] });
    assert.deepEqual(dcaJournalOutcome(row({})), { kind: 'confirmed', actionId: 'x1', signature: 'sig', slot: 9n, transactionIndex: null });
    assert.deepEqual(dcaJournalOutcome(row({ status: 'refused', error: 'sign_dca_terminal' })), { kind: 'failed', actionId: 'x1', reason: 'refused', refusal: 'sign_dca_terminal' });
    assert.deepEqual(dcaJournalOutcome(row({ status: 'failed_on_chain' })), { kind: 'failed', actionId: 'x1', reason: 'failed_on_chain' });
    assert.deepEqual(dcaJournalOutcome(row({ status: 'expired' })), { kind: 'failed', actionId: 'x1', reason: 'expired' });
    assert.deepEqual(dcaJournalOutcome(row({ status: 'abandoned', error: 'strategy_disabled' })), { kind: 'failed', actionId: 'x1', reason: 'abandoned', refusal: 'strategy_disabled' });
    assert.throws(() => dcaJournalOutcome(row({ signature: null })), /without signature/);
    assert.throws(() => dcaJournalOutcome(row({ slot: null })), /without signature/);
  });

  it('the block position: found once, absent, or ambiguous', async () => {
    assert.equal(await blockTransactionIndex(async () => ['a', 'b', 'c'], 'b', 1n), 1);
    assert.equal(await blockTransactionIndex(async () => ['a'], 'b', 1n), null);
    assert.equal(await blockTransactionIndex(async () => null, 'b', 1n), null);
    assert.equal(await blockTransactionIndex(async () => ['b', 'b'], 'b', 1n), null);
  });
});

function indexSuite(name: string, make: () => Promise<ExecutionStore>) {
  describe(`transaction index in the execution store: ${name}`, () => {
    it('is persisted at confirmation and read back', async () => {
      const s = await make();
      const run = `${process.pid}-${Date.now()}-${name}`;
      const t = new Date().toISOString();
      const a: TxAttempt = { attemptKey: `${run}-${'b'.repeat(40)}`, agentId: `dca-${run}`, purpose: 'dca_open', intentId: 'open-1', step: 'dca_open',
        blockhash: 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi', lastValidBlockHeight: '2000', feeBoundLamports: '25000',
        signature: null, status: 'prepared', slot: null, error: null, createdAt: t, updatedAt: t };
      await s.insertAttempt(a);
      assert.equal((await s.getAttempt(a.attemptKey))?.transactionIndex, undefined);
      await s.updateAttempt(a.attemptKey, 'prepared', { status: 'sending', signature: `sig-${run}` });
      const done = await s.updateAttempt(a.attemptKey, 'sending', { status: 'confirmed', slot: '1000', transactionIndex: 12 });
      assert.equal(done.transactionIndex, 12);
      assert.equal((await s.getAttempt(a.attemptKey))?.transactionIndex, 12);
      const [listed] = await s.listAttempts({ agentId: a.agentId, statuses: ['confirmed'] });
      assert.equal(listed?.transactionIndex, 12);
    });
  });
}
indexSuite('memory', async () => createMemoryExecutionStore());
const pgUrl = process.env.TEST_DATABASE_URL;
if (pgUrl) {
  const pool = new pg.Pool({ connectionString: pgUrl });
  after(() => pool.end());
  indexSuite('postgres', async () => createPostgresExecutionStore(pool));
} else {
  describe('transaction index in the execution store: postgres', () => it('skipped: set TEST_DATABASE_URL to a disposable database to run it', { skip: true }, () => {}));
}
