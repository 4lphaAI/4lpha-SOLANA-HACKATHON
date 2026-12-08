import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { type Authority, getPlaceMarketOrderDecoder, getPlacePositionConditionalOrderDecoder, OrderFlags,
  type PostOnlyOrderPacket, Side, Direction, StopLossOrderKind } from '@ellipsis-labs/rise';
import { AccountRole } from '@solana/kit';
import { resolveMessage } from '../src/chain/transactions.ts';
import { createAgentExecutor, type ExecutorDeps } from '../src/executor/executor.ts';
import { gridJournalOutcome } from '../src/executor/grid-outcome.ts';
import { unavailableSwapSource } from '../src/executor/swap.ts';
import { loadFeePayer } from '../src/signer/privy/fee-payer.ts';
import { createPrivyAgentSigner } from '../src/signer/privy/signer.ts';
import type { AgentSignRequest, GridChainView } from '../src/signer/privy/types.ts';
import { createMemoryExecutionStore, type TxAttempt } from '../src/store/execution.ts';
import { createMemoryStore } from '../src/store/memory.ts';
import { prepareGridDecision } from '../src/store/grid-execution.ts';
import { initialLedger, type GridLedger } from '../src/strategies/grid/engine.ts';
import { type GridAction, type PlaceOrder } from '../src/strategies/grid/io.ts';
import { planGridPreset } from '../src/strategies/grid/plan.ts';
import { createAgentBuilders } from '../src/venue/phoenix/agent-builders.ts';
import { placementIdentities } from '../src/venue/phoenix/grid-reader.ts';
import { createPhoenixInspector } from '../src/venue/phoenix/inspect.ts';
import { fakeChain, fakePrivy, installPhoenixReplay, newKey, phoenixClient } from './helpers/agent.ts';

const planned = planGridPreset({ baseLotsDecimals: 2, tickSize: 100, markPrice: '100', leverage: 1, amountMicro: 4_000_000n, halfWidthBps: 100, levelsPerSide: 2 });
if (!planned.ok) throw new Error('fixture plan');
const plan = planned.plan;
const orders: PlaceOrder[] = [0, 4].map((slot, i) => ({ slot, priceTicks: plan.slots[slot]!.priceTicks, side: i ? 'sell' : 'buy',
  lots: 1n, lastValidSlot: 10000n, clientOrderId: (1n << 100n) + BigInt(i) }));
const action = { kind: 'place', actionId: 'place-1', orders } as const;
const expected = orders.map((o, i) => ({ clientOrderId: o.clientOrderId, orderSeq: i ? 102n : (1n << 64n) - 102n }));
// The indexer's real shape (gate G9 live, 2026-12-04): instructionIndex counts Phoenix instructions only, client ids are
// 16-byte little-endian hex, and intended.priceInTicks echoes the exact ticks.
const hexLE = (x: bigint) => Array.from({ length: 16 }, (_, k) => ((x >> BigInt(8 * k)) & 0xffn).toString(16).padStart(2, '0')).join('');
const indexedRows = orders.map((o, i) => ({ traderPdaIndex: 0, traderSubaccountIndex: 0, marketSymbol: 'SOL', slot: 1000, slotIndex: 3,
  instructionIndex: i, intended: { clientOrderId: hexLE(o.clientOrderId), priceInTicks: Number(o.priceTicks) }, placedOrder: {
    orderSequenceNumber: 101 + i, price: i ? '101' : '99', baseQty: '0.01', side: i ? 'ask' : 'bid', lastValidSlot: '10000' } }));
const cfg = { policyId: 'p', ownerQuorumId: 'o', signerQuorumId: 's' };
const [owner, agent, payer] = await Promise.all([newKey(), newKey(), newKey()]);
const parties = { owner: owner.address, agent: agent.address, symbol: 'SOL' as const };
const client = phoenixClient();
const builders = createAgentBuilders(client);
const sdkParties = { authority: owner.address as Authority, positionAuthority: agent.address as Authority,
  symbol: 'SOL' as Parameters<typeof client.ixs.buildCancelAll>[0]['symbol'], traderPdaIndex: 0, traderSubaccountIndex: 0 };
const now = Date.UTC(2026, 11, 4);
const stamp = new Date(now).toISOString();

async function fixture() {
  const store = createMemoryStore();
  const journal = createMemoryExecutionStore();
  const chain = fakeChain();
  const privy = fakePrivy(agent, { id: 'w', chainType: 'solana', ownerId: 'o', policyIds: ['p'],
    additionalSigners: [{ signerId: 's', overridePolicyIds: ['p'] }] });
  const wallet = { owner: owner.address, address: agent.address, walletId: 'w' };
  await journal.insertAgentWallet(wallet);
  await store.insertAgent({ agentId: 'g', owner: owner.address, agentKey: agent.address, portfolioIndex: 0, subaccountIndex: 0,
    state: 'running', heldReason: null, strategyId: 'grid', market: 'SOL', preset: 'standard', params: {}, depositedMicro: plan.amountMicro,
    createdAt: stamp, startedAt: stamp, stoppedAt: null, updatedAt: stamp });
  const state: GridChainView = { owner: owner.address, delegate: agent.address, market: 'SOL', readAtMs: now, observedSlot: 1000n,
    bestAskTicks: 10001n, bestBidTicks: 9999n, orders: [], positions: [], stops: [] };
  const controls = { view: state, kill: false, onPrepared: async () => {}, request: null as AgentSignRequest | null,
    rows: indexedRows, stopIndices: [] as number[], asOf: stamp, mark: '100', oracle: '100',
    signRequest: (req: AgentSignRequest) => req };
  const signer = createPrivyAgentSigner({ privy, feePayer: await loadFeePayer(payer.secretJson), inspector: createPhoenixInspector(client, () => now),
    executionStore: journal, agents: store, chain, killSwitch: () => controls.kill, config: cfg, now: () => now, gridPlan: async () => plan });
  const deps: ExecutorDeps = { store, executionStore: journal, chain, builders, signer: { ...signer, async signAgentTransaction(req) {
    controls.request = req;
    return signer.signAgentTransaction(controls.signRequest(req));
  } }, traders: { read: async () => ({ exists: true, traderAddress: '', conditionalOrdersAddress: '', conditionalOrdersExists: controls.stopIndices.length > 0,
    authority: owner.address, positionAuthority: agent.address, positions: new Map(), spotCollateral: new Map([[7, 1n]]),
    stops: new Map(controls.stopIndices.map(i => [i, 0])), occupiedConditionalOrderIndices: controls.stopIndices }) },
    feePayer: payer.address, allowMemoryStore: true, computeUnitPrice: 10n, now: () => now, swaps: unavailableSwapSource,
    marks: { read: async () => ({ markPrice: controls.mark, oraclePrice: controls.oracle, asOf: controls.asOf }) }, killSwitch: () => controls.kill,
    grid: { plan: async () => plan, read: async () => controls.view, chain: async () => controls.view,
      async prepare(a, action) {
        const base = initialLedger(plan, 999n);
        const ledger: GridLedger = { ...base, inFlight: { actionId: action.actionId, kind: action.kind }, slots: base.slots.map((s, k) => {
          const o = action.kind === 'place' ? action.orders.find(x => x.slot === k) : undefined;
          return o ? { s: 'placing', side: o.side, levelLots: o.lots, levelFilled: 0n, clientOrderId: o.clientOrderId, actionId: action.actionId, orderSeq: null, expiresAtSlot: o.lastValidSlot, unboundTicks: 0 } : s;
        }) };
        await prepareGridDecision(journal, a, action, plan, ledger);
        await controls.onPrepared();
      },
      placed: async attempt => placementIdentities(attempt, { message: controls.request!.message, transactionIndex: 3, slot: 1000n },
        controls.rows, 'SOL', { baseLotsDecimals: 2, tickSize: 100 }),
    }, wait: { timeoutMs: 0 } };
  return { controls, deps, store, journal, chain, privy, executor: createAgentExecutor(deps) };
}

describe('Phoenix Grid execution with offline metadata and throwaway signatures', () => {
  let replay: ReturnType<typeof installPhoenixReplay>;
  before(() => { replay = installPhoenixReplay(); });
  after(() => replay.restore());

  it('matches SDK post-only, cancel by id, cancel all and both position stop templates exactly', async () => {
    for (const o of orders) {
      const orderPacket: PostOnlyOrderPacket = { side: o.side === 'buy' ? Side.Bid : Side.Ask, slide: false, cancelExisting: false,
        priceInTicks: o.priceTicks as PostOnlyOrderPacket['priceInTicks'], numBaseLots: o.lots as PostOnlyOrderPacket['numBaseLots'],
        clientOrderId: o.clientOrderId, lastValidSlot: o.lastValidSlot, orderFlags: OrderFlags.None };
      assert.deepEqual(await builders.postOnly({ ...parties, order: o }), await client.ixs.buildPlacePostOnlyOrder({ ...sdkParties, orderPacket }));
      const buy = o.side === 'buy';
      const trigger = { triggerDirection: buy ? Direction.GreaterThan : Direction.LessThan, tradeSide: buy ? Side.Bid : Side.Ask,
        orderKind: StopLossOrderKind.IOC, triggerPrice: 200n, executionPrice: buy ? 205n : 195n };
      const ref = await client.ixs.buildPlacePositionConditionalOrder({ ...sdkParties, payer: payer.address as Authority,
        greaterTriggerOrder: buy ? trigger : null, lessTriggerOrder: buy ? null : trigger, sizePercent: 100 } as Parameters<typeof client.ixs.buildPlacePositionConditionalOrder>[0]);
      assert.deepEqual(await builders.positionStop({ ...parties, feePayer: payer.address, positionSide: buy ? 'short' : 'long',
        triggerTicks: 200n, executionTicks: trigger.executionPrice }), ref);
    }
    const ids = orders.map((o, i) => ({ ...o, orderSeq: expected[i]!.orderSeq }));
    assert.deepEqual(await builders.cancelById({ ...parties, orders: ids }), await client.ixs.buildCancelOrdersById({ ...sdkParties,
      orders: ids.map(o => ({ priceInTicks: o.priceTicks, orderSequenceNumber: o.orderSeq })) }));
    assert.deepEqual(await builders.cancelAllOrders(parties), await client.ixs.buildCancelAll(sdkParties));
    await assert.rejects(builders.cancelById({ ...parties, orders: [{ ...ids[0]!, side: 'sell' }] }));
  });

  it('journals the fixed plan/ledger, sends once, returns and persists indexed identities at the confirmed instruction locations', async () => {
    const f = await fixture();
    const result = await f.executor.runStep('g', action);
    assert.equal(result.status, 'confirmed');
    if (result.status !== 'confirmed') return;
    assert.deepEqual(result.placed, expected);
    const a = await f.journal.getAttempt(f.controls.request!.attemptKey);
    assert.ok(a?.gridCheckpoint);
    assert.deepEqual(gridJournalOutcome(a), { kind: 'confirmed', actionId: action.actionId, placed: expected });
    assert.equal(f.chain.sent.length, 1);
    const exact = { message: f.controls.request!.message, transactionIndex: 3, slot: 1000n };
    // A wrong echoed price (one tick off) must not bind (prices are checked on intended.priceInTicks).
    const malformed = { ...indexedRows[0]!, intended: { ...indexedRows[0]!.intended, priceInTicks: indexedRows[0]!.intended.priceInTicks + 1 } };
    assert.deepEqual(placementIdentities(a, exact, [malformed, indexedRows[1]!], 'SOL', { tickSize: 100, baseLotsDecimals: 2 }), [expected[1]]);
    // A float-rendered quantity of the same lot count still binds; a different lot count does not.
    const qty = (r: typeof indexedRows[number], baseQty: string) => ({ ...r, placedOrder: { ...r.placedOrder, baseQty } });
    assert.deepEqual(placementIdentities(a, exact, [qty(indexedRows[0]!, '0.010000000000000001'), indexedRows[1]!], 'SOL', { tickSize: 100, baseLotsDecimals: 2 }), expected);
    assert.deepEqual(placementIdentities(a, exact, [qty(indexedRows[0]!, '0.02'), indexedRows[1]!], 'SOL', { tickSize: 100, baseLotsDecimals: 2 }), [expected[1]]);
    const tx ={ message: f.controls.request!.message, transactionIndex: 99, slot: 1000n };
    assert.deepEqual(placementIdentities(a, tx, indexedRows, 'SOL', { tickSize: 100, baseLotsDecimals: 2 }), []);
    assert.deepEqual(placementIdentities({ ...a, attemptKey: 'other' }, { ...tx, transactionIndex: 3 }, indexedRows, 'SOL',
      { tickSize: 100, baseLotsDecimals: 2 }), []);
  });

  it('reconciles after a timeout without resending and leaves ambiguous identities unresolved', async () => {
    const f = await fixture();
    f.chain.onSend = () => {};
    assert.equal((await f.executor.runStep('g', action)).status, 'reconcile_pending');
    const sig = f.chain.sent[0]!;
    f.controls.rows = [...indexedRows, indexedRows[0]!];
    f.chain.statuses.set(sig, { confirmationStatus: 'confirmed', slot: 1000n, failed: false });
    assert.equal(await createAgentExecutor(f.deps).reconcile('g'), true);
    const a = await f.journal.getAttempt(f.controls.request!.attemptKey);
    assert.deepEqual(gridJournalOutcome(a), { kind: 'confirmed', actionId: action.actionId, placed: [expected[1]] });
    assert.equal(f.chain.sent.length, 1);
  });

  for (const [label, mutate] of [
    ['crossing buy', { bestAskTicks: orders[0]!.priceTicks }], ['crossing sell', { bestBidTicks: orders[1]!.priceTicks }],
    ['missing touch', { bestAskTicks: null }], ['expired', { observedSlot: 10000n }], ['too far ahead', { observedSlot: 999n }],
    ['stale chain', { readAtMs: now - 15_001 }], ['foreign position', { positions: [{ symbol: 'BTC', lots: 1n }] }],
    ['foreign order', { orders: [{ ...orders[1]!, remainingLots: 1n, symbol: 'BTC', orderSeq: 6n }] }],
  ] as const) it('refuses before preparation: ' + label, async () => {
    const f = await fixture();
    f.controls.view = { ...f.controls.view, ...mutate };
    assert.equal((await f.executor.runStep('g', action)).status, 'refused');
    assert.equal(f.controls.request, null);
    assert.equal(f.chain.sent.length, 0);
  });

  for (const label of ['missing matching stop', 'duplicate slot', 'duplicate client id'] as const) it('refuses placement with ' + label, async () => {
    const f = await fixture();
    let proposed = orders;
    if (label === 'missing matching stop') f.controls.view = { ...f.controls.view, positions: [{ symbol: 'SOL', lots: 1n }],
      stops: [{ symbol: 'SOL', side: 'sell', triggerTicks: plan.stopLowerTicks - 1n }] };
    else proposed = [orders[0]!, label === 'duplicate slot' ? { ...orders[0]!, clientOrderId: orders[1]!.clientOrderId } :
      { ...orders[1]!, clientOrderId: orders[0]!.clientOrderId }];
    assert.equal((await f.executor.runStep('g', { ...action, orders: proposed })).status, 'refused');
    assert.equal(f.controls.request, null);
    assert.equal(f.chain.sent.length, 0);
  });

  for (const label of ['stale', 'high', 'low', 'future'] as const) it('signer refuses independent placement price check: ' + label, async () => {
    const f = await fixture();
    f.controls.signRequest = req => {
      assert.ok(req.gridState);
      assert.deepEqual([req.gridState.markMicro, req.gridState.oracleMicro, req.gridState.asOfMs], [100_000_000n, 100_000_000n, now]);
      const change = label === 'stale' ? { asOfMs: now - 60_001 } : label === 'future' ? { asOfMs: now + 5_001 } :
        { markMicro: label === 'high' ? 102_000_001n : 97_999_999n };
      return { ...req, gridState: { ...req.gridState, ...change } };
    };
    assert.deepEqual(await f.executor.runStep('g', action), { status: 'refused', reason: 'sign_grid_mismatch' });
    assert.equal(f.privy.signCalls.length, 0);
  });

  it('signer rejects an otherwise valid resting order absent from checkpoint knownOrders', async () => {
    const f = await fixture();
    f.controls.onPrepared = async () => { f.controls.view = { ...f.controls.view, orders: [{ symbol: 'SOL', side: 'buy',
      remainingLots: 1n, priceTicks: plan.slots[1]!.priceTicks, lastValidSlot: 4000n, orderSeq: (1n << 64n) - 8n }] }; };
    assert.deepEqual(await f.executor.runStep('g', action), { status: 'refused', reason: 'sign_grid_mismatch' });
    assert.equal(f.privy.signCalls.length, 0);
  });

  it('signer rejects snapshot slot below the last settled attempt', async () => {
    const f = await fixture();
    f.controls.onPrepared = async () => {
      const [prepared] = await f.journal.listAttempts({ agentId: 'g', statuses: ['prepared'] });
      await f.journal.insertAttempt({ ...prepared!, attemptKey: 'prior', intentId: 'prior', status: 'confirmed', slot: '1001' });
    };
    assert.deepEqual(await f.executor.runStep('g', action), { status: 'refused', reason: 'sign_grid_mismatch' });
    assert.equal(f.privy.signCalls.length, 0);
  });

  for (const guard of ['stale', 'oracle'] as const) it('grid_stop sends only cancel-all under an unusable mark: ' + guard, async () => {
    const f = await fixture();
    f.controls.view = { ...f.controls.view, positions: [{ symbol: 'SOL', lots: 1n }] };
    if (guard === 'stale') f.controls.asOf = new Date(now - 300_001).toISOString();
    else f.controls.oracle = '125';
    assert.equal((await f.executor.runStep('g', { kind: 'grid_stop', actionId: 'stop' })).status, 'confirmed');
    const ixs = resolveMessage(f.controls.request!.message, {}).instructions.slice(2);
    assert.equal(ixs.length, 1);
    assert.deepEqual(ixs[0]!.data, new Uint8Array((await builders.cancelAllOrders(parties)).data!));
    assert.equal(f.chain.sent.length, 1);
  });

  for (const label of ['right side', 'wrong side', 'stale'] as const) it('uses a fresh protective trigger mark outside the oracle band: ' + label, async () => {
    const f = await fixture();
    f.controls.view = { ...f.controls.view, positions: [{ symbol: 'SOL', lots: 1n }] };
    f.controls.oracle = '150';
    if (label === 'wrong side') f.controls.mark = '1';
    if (label === 'stale') f.controls.asOf = new Date(now - 60_001).toISOString();
    const result = await f.executor.runStep('g', { kind: 'place_stop', actionId: 'protect', triggerTicks: plan.stopLowerTicks,
      executionTicks: plan.stopLowerTicks, side: 'sell' });
    if (label === 'right side') assert.equal(result.status, 'confirmed');
    else assert.deepEqual(result, { status: 'refused', reason: label === 'stale' ? 'price_unusable' : 'invalid_step' });
    assert.equal(f.chain.sent.length, label === 'right side' ? 1 : 0);
  });

  it('refuses a moved line, an oversized remainder and stale Grid mark before signing', async () => {
    const f = await fixture();
    for (const change of [{ priceTicks: 4n }, { lots: 2n }]) {
      assert.equal((await f.executor.runStep('g', { ...action, orders: [{ ...orders[0]!, ...change }] })).status, 'refused');
    }
    f.controls.asOf = new Date(now - 60_001).toISOString();
    assert.deepEqual(await f.executor.runStep('g', action), { status: 'refused', reason: 'price_unusable' });
  });

  for (const change of ['paused', 'kill', 'long', 'short'] as const) it('signer rechecks ' + change + ' after preparation', async () => {
    const f = await fixture();
    f.controls.onPrepared = async () => {
      if (change === 'paused') await f.store.updateAgent('g', { state: 'paused' });
      else if (change === 'kill') f.controls.kill = true;
      else {
        const long = change === 'long';
        f.controls.view = { ...f.controls.view, positions: [{ lots: long ? plan.maxLongLots : -plan.maxShortLots, symbol: 'SOL' }],
          stops: [{ symbol: 'SOL', side: long ? 'sell' : 'buy', triggerTicks: long ? plan.stopLowerTicks : plan.stopUpperTicks }] };
      }
    };
    const r = await f.executor.runStep('g', action);
    assert.deepEqual(r, { status: 'refused', reason: change === 'paused' ? 'sign_agent_not_active' : change === 'kill' ? 'sign_kill_switch' : 'sign_exposure_breach' });
    assert.equal(f.privy.signCalls.length, 0);
    assert.equal(f.chain.sent.length, 0);
  });

  for (const corrupt of ['data', 'role', 'address', 'duplicate'] as const) it('independent inspection refuses altered ' + corrupt, async () => {
    const f = await fixture();
    const badBuilders = { ...builders, async postOnly(p: Parameters<typeof builders.postOnly>[0]) {
      const ix = await builders.postOnly(p);
      if (corrupt === 'data') return { ...ix, data: new Uint8Array([...ix.data!, 0]) };
      if (corrupt === 'duplicate') return builders.postOnly({ ...p, order: orders[0]! });
      const target = ix.accounts!.findIndex(a => a.role === AccountRole.READONLY && a.address !== ix.programAddress);
      assert.ok(target >= 0);
      return { ...ix, accounts: ix.accounts!.map((a, i) => i === target ? (corrupt === 'role' ? { ...a, role: AccountRole.WRITABLE } :
        { ...a, address: sdkParties.authority }) : a) };
    } };
    const result = await createAgentExecutor({ ...f.deps, builders: badBuilders }).runStep('g', action);
    assert.equal(result.status, 'refused');
    assert.equal(f.privy.signCalls.length, 0);
  });

  it('keeps cancels, stops and atomic full closes available under kill while held', async () => {
    for (const lots of [-2n, 0n, 2n]) {
      const f = await fixture();
      f.controls.kill = true;
      await f.store.updateAgent('g', { state: 'held' });
      f.controls.view = { ...f.controls.view, positions: [{ symbol: 'SOL', lots }] };
      const trigger = lots < 0n ? plan.stopUpperTicks : plan.stopLowerTicks;
      const stop: GridAction = { kind: 'place_stop', actionId: 'stop', side: lots < 0n ? 'buy' : 'sell', triggerTicks: trigger,
        executionTicks: trigger };
      if (lots) {
        assert.equal((await f.executor.runStep('g', stop)).status, 'confirmed');
        const ix = resolveMessage(f.controls.request!.message, {}).instructions.at(-1)!;
        assert.equal(getPlacePositionConditionalOrderDecoder().decode(ix.data).sizePercent, 100);
        assert.equal((await f.executor.runStep('g', { ...stop, side: lots > 0n ? 'buy' : 'sell' })).status, 'refused');
      } else assert.equal((await f.executor.runStep('g', stop)).status, 'refused');
      const cancels: GridAction[] = [{ kind: 'cancel_by_id', actionId: 'ids', orders: [{ orderSeq: expected[0]!.orderSeq, side: 'buy', priceTicks: 100n }] },
        { kind: 'cancel_orders', actionId: 'all' }, { kind: 'cancel_stops', actionId: 'stops' }];
      f.controls.stopIndices = [1];
      for (const c of cancels) assert.equal((await f.executor.runStep('g', c)).status, 'confirmed');
      // Flat grid_stop has the same message as cancel-all with an identical fake blockhash. Use a new lifetime.
      const life = await f.chain.latestBlockhash();
      f.chain.latestBlockhash = async () => ({ ...life, blockhash: owner.address });
      const previous = f.chain.sent.length;
      assert.equal((await f.executor.runStep('g', { kind: 'grid_stop', actionId: 'exit' })).status, 'confirmed');
      assert.equal(f.chain.sent.length, previous + 1);
      const ixs = resolveMessage(f.controls.request!.message, {}).instructions.slice(2);
      assert.deepEqual(ixs[0]!.data, new Uint8Array((await builders.cancelAllOrders(parties)).data!));
      assert.equal(ixs.length, lots ? 2 : 1);
      if (lots) {
        const packet = getPlaceMarketOrderDecoder().decode(ixs[1]!.data);
        assert.equal(packet.numBaseLots, 2n);
        assert.equal(packet.numBaseLots, packet.minBaseLotsToFill);
        assert.equal(packet.orderFlags, OrderFlags.ReduceOnly);
        assert.equal(packet.side, lots < 0n ? Side.Bid : Side.Ask);
        assert.equal(packet.priceInTicks, lots < 0n ? 10100n : 9900n);
      }
    }
  });

  it('Grid flatten ignores spot and retains stops on a residual position', async () => {
    for (const residual of [false, true]) {
      const f = await fixture();
      f.controls.view = { ...f.controls.view, positions: [{ symbol: 'SOL', lots: 1n }] };
      f.controls.stopIndices = [1];
      f.chain.onSend = sig => {
        f.chain.statuses.set(sig, { slot: 1000n, confirmationStatus: 'confirmed', failed: false });
        if (!residual && f.chain.sent.length === 1) f.controls.view = { ...f.controls.view, positions: [] };
        if (f.chain.sent.length === 2) f.controls.stopIndices = [];
      };
      const r = await f.executor.flatten('g', { restingOrders: false, slippageBps: 100 });
      assert.equal(r.done, !residual);
      assert.equal(r.open.spot, false);
      assert.equal(f.chain.sent.length, residual ? 1 : 2);
    }
  });

  it('rejects checkpoint/intent mismatch even with a valid prepared message', async () => {
    const f = await fixture();
    const grid = f.deps.grid!;
    const result = await createAgentExecutor({ ...f.deps, grid: { ...grid, async prepare(a: TxAttempt) {
      await f.journal.insertAttempt({ ...a, gridCheckpoint: JSON.stringify({ orderCommitments: [], knownOrders: [] }) });
    } } }).runStep('g', action);
    assert.deepEqual(result, { status: 'refused', reason: 'sign_grid_mismatch' });
  });
});
