// Grid worker agent mode (docs/specs/deploy-builder.md v0.7 section 6), offline: memory stores and fakes only.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { approvedDraft, rebuildPlan } from '../scripts/lib/grid-plan.ts';
import { approvedMark, bridgeRequest, createGridLoopAgent, gridAgentArgs, gridArgs, liveAgentLoop, mergeAgentState, prepareGridSession,
  resolveGridAgent, runGridLoop, storeAgentWriteBack, type AgentModeContext, type DurableAgent, type FlatView, type GridAgentSources } from '../scripts/lib/grid-worker.ts';
import { createMemoryExecutionStore, type TxAttempt } from '../src/store/execution.ts';
import { createMemoryStore, type MemoryStore } from '../src/store/memory.ts';
import { createMemoryOwnerOps } from '../src/store/owner-ops.ts';
import type { AgentRecord, OperationRecord } from '../src/store/types.ts';
import { ORDER_TTL_SLOTS } from '../src/strategies/grid/config.ts';
import type { GridAction, GridObservation } from '../src/strategies/grid/io.ts';
import { agentLedgerKey, fileGridLedger, gridPlanJson, memoryGridLedger, type GridSession } from '../src/workers/grid-ledger.ts';
import { startGrid, workerState, type GridDeps, type GridFrame, type JournalOutcome } from '../src/workers/grid.ts';
import type { VenueMarket } from '../src/venue/phoenix/types.ts';

const owner = '11111111111111111111111111111111';
const agentKey = 'AgentKey1111111111111111111111111111111111';
const rawDraft = { strategyId: 'grid', market: 'SOL', preset: null, amountMicro: '100000000',
  params: { leverage: 1 }, range: { lowerPrice: '90', upperPrice: '110', gridCount: 4 }, stops: { lowerPrice: '80', upperPrice: '120' } };
const draft = approvedDraft(rawDraft);
const vm = { symbol: 'SOL', status: 'active', baseLotsDecimals: 2, tickSize: 100, takerFeeBps: 3.5, makerFeeBps: 0.5,
  maxLeverage: 25, leverageTiers: [{ maxSizeBaseLots: 100000, maxLeverage: 25 }], openInterestCapLots: 100000n,
  openInterestLots: 0n, isolatedOnly: false, maintenanceBps: 5000 } satisfies VenueMarket;
const plan = rebuildPlan(draft, vm, '100');
const stored = gridPlanJson(plan);

function agentRow(over: Partial<AgentRecord> = {}): AgentRecord {
  const t = new Date(0).toISOString();
  return { agentId: 'a1', owner, portfolioIndex: 0, subaccountIndex: 0, agentKey, state: 'running', heldReason: null, strategyId: 'grid',
    market: 'SOL', preset: 'custom', params: { leverage: 1 }, depositedMicro: 100_000_000n, createdAt: t, startedAt: t, stoppedAt: null,
    updatedAt: t, generation: 1, draft: rawDraft, plan: stored, ...over };
}

function deployOp(over: Partial<OperationRecord> = {}): OperationRecord {
  const t = new Date(0).toISOString();
  return { operationId: 'op1', kind: 'deploy', agentId: 'a1', owner, status: 'confirmed', requestHash: 'h',
    baseline: { traderExists: true, positionAuthority: owner, quoteCollateralRaw: '0', latestTraderSignature: null, readAtSlot: '1' },
    transactions: [{ id: 'start-1', messageHash: 'm', lastValidBlockHeight: '10', signature: 'sig', landed: true, error: null, slot: '900' }],
    expiresAt: t, createdAt: t, updatedAt: t, intent: { agentKey, positionAuthorityTarget: agentKey, generation: 1 }, ...over };
}

function sources(over: Partial<GridAgentSources> = {}, agent: AgentRecord | null = agentRow(), op: OperationRecord | null = deployOp()): GridAgentSources {
  return { async getAgent() { return agent; }, async findDeploy() { return op; },
    async getAgentWallet() { return { owner, walletId: 'wallet-1', address: agentKey }; }, ...over };
}

it('resolves the stored draft, plan, wallet and the landed start slot from the plane store', async () => {
  const r = await resolveGridAgent(sources(), 'a1');
  assert.equal(r.startSlot, 900n);
  assert.equal(r.walletId, 'wallet-1');
  assert.equal(r.delegate, agentKey);
  assert.deepEqual(r.draft, draft);
  assert.deepEqual(r.plan, stored);
  assert.equal(approvedMark(stored), '100');
});

it('refuses a wallet that is not the agent key, a missing landed deploy, a changed draft and a bad agent id', async () => {
  await assert.rejects(resolveGridAgent(sources({ async getAgentWallet() { return { owner, walletId: 'w', address: 'Other111111111111111111111111111111111111' }; } }), 'a1'),
    /Registered Privy wallet must match the agent key/);
  await assert.rejects(resolveGridAgent(sources({}, agentRow(), null), 'a1'), /Confirmed deploy/);
  await assert.rejects(resolveGridAgent(sources({}, agentRow(), deployOp({ status: 'submitted' })), 'a1'), /Confirmed deploy/);
  const unlanded = deployOp();
  await assert.rejects(resolveGridAgent(sources({}, agentRow(), { ...unlanded, transactions: [{ ...unlanded.transactions[0]!, slot: null }] }), 'a1'), /landed slot/);
  await assert.rejects(resolveGridAgent(sources({}, agentRow(), deployOp({ intent: { agentKey: 'x', positionAuthorityTarget: 'x', generation: 1 } })), 'a1'), /Confirmed deploy/);
  await assert.rejects(resolveGridAgent(sources({}, agentRow({ depositedMicro: 5n })), 'a1'), /stored draft differs/);
  await assert.rejects(resolveGridAgent(sources({}, agentRow({ strategyId: 'neutral-carry' })), 'a1'), /Unknown Grid agent/);
  await assert.rejects(resolveGridAgent(sources({}, agentRow({ plan: null })), 'a1'), /no stored draft and plan/);
  await assert.rejects(resolveGridAgent(sources({}, agentRow({ plan: { ...stored, markMicro: '1e6' } })), 'a1'), /Invalid stored Grid plan/);
  await assert.rejects(resolveGridAgent(sources(), '../x'), /Invalid agent id/);
});

const args = gridArgs(['--plan=test.json', '--owner=' + owner, '--agent-wallet=wallet-1', '--start-slot=900']);

function startup(market: typeof vm = vm) {
  const view = { delegate: agentKey, traderAddress: owner, observedSlot: 901n, positions: [] as GridObservation['positions'][number][],
    allConditionalCount: 0, orders: [], accountEquityMicro: plan.amountMicro };
  const trader = { authority: owner, positionAuthority: agentKey, disablePositionAuthoritySwap: true, spotCollaterals: [] as { balance: bigint }[] };
  const mark = { markPrice: '104', asOf: new Date(1000).toISOString() };
  const reads = { async chain() { return view; }, async trader() { return trader; }, async market() { return market; },
    async mark() { return mark; }, now: () => 1000 };
  const ledger = { async load() { return null; }, async save() { assert.fail('preflight wrote a decision'); }, async otherAllocations() { return 0n; } };
  return (approvedPlan: Readonly<Record<string, unknown>> = stored, delegate = agentKey) =>
    prepareGridSession({ ...args, live: true }, draft, ledger, reads, { plan: approvedPlan, delegate });
}

it('live agent mode needs no dry preview; a moved mark keeps the approved sizing', async () => {
  const { session } = await startup()();
  assert.deepEqual(session.plan, plan); // the reads say 104, the stored sizing mark says 100
  assert.equal(session.plan.markMicro, 100_000_000n);
});

it('changed market units, a different stored plan or another delegate refuse startup', async () => {
  await assert.rejects(startup({ ...vm, tickSize: 50 })(), /Sizing changed|cannot be rebuilt/);
  await assert.rejects(startup({ ...vm, baseLotsDecimals: 3 })(), /Sizing changed|cannot be rebuilt/);
  await assert.rejects(startup()({ ...stored, lotsPerLevel: '999' }), /Sizing changed/);
  await assert.rejects(startup()(stored, 'Other111111111111111111111111111111111111'), /not delegated to this agent key/);
});

it('an agent-keyed ledger lets a new deployment start after an older unfinished watch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'grid-agent-'));
  try {
    const old: GridSession = { owner, delegate: agentKey, walletId: 'wallet-1', market: 'SOL', plan,
      frame: { ...startGrid(plan, 500n, plan.amountMicro), observedSlot: 600n, terminalSlot: 550n } };
    await fileGridLedger(dir, owner, true).save(old);
    await fileGridLedger(dir, owner, true, agentLedgerKey('a1')).save(old);
    const reads = { async chain() { return { delegate: agentKey, traderAddress: owner, observedSlot: 901n, positions: [], allConditionalCount: 0, orders: [], accountEquityMicro: plan.amountMicro }; },
      async trader() { return { authority: owner, positionAuthority: agentKey, disablePositionAuthoritySwap: true, spotCollaterals: [] }; },
      async market() { return vm; }, async mark() { return { markPrice: '100', asOf: new Date(1000).toISOString() }; }, now: () => 1000 };
    const approved = { plan: stored, delegate: agentKey };
    await assert.rejects(prepareGridSession({ ...args, live: true }, draft, fileGridLedger(dir, owner, true), reads, approved), /earlier deployment/);
    await assert.rejects(prepareGridSession({ ...args, live: true }, draft, fileGridLedger(dir, owner, true, agentLedgerKey('a1')), reads, approved), /earlier deployment/);
    const { session, resume } = await prepareGridSession({ ...args, live: true }, draft, fileGridLedger(dir, owner, true, agentLedgerKey('a2')), reads, approved);
    assert.equal(resume, null);
    assert.equal(session.frame.ledger.startSlot, 900n);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('the memory ledger never reads a preview and round-trips a session', async () => {
  const l = memoryGridLedger();
  assert.equal(await l.load(), null);
  const s: GridSession = { owner, delegate: agentKey, walletId: 'wallet-1', market: 'SOL', plan, frame: startGrid(plan, 900n, plan.amountMicro) };
  await l.save(s);
  assert.deepEqual(await l.load(), s);
  assert.equal(await l.load(true), null);
});

it('the bridge maps the durable row onto engine requests, and the row wins over the local phase', () => {
  assert.equal(bridgeRequest('paused', 'running', 'none'), 'pause');
  assert.equal(bridgeRequest('paused', 'held', 'none'), null);
  assert.equal(bridgeRequest('paused', 'running', 'stop'), null);
  assert.equal(bridgeRequest('running', 'paused', 'none'), 'resume');
  assert.equal(bridgeRequest('held', 'paused', 'none'), 'resume');
  assert.equal(bridgeRequest('running', 'running', 'none'), null);
  assert.equal(bridgeRequest('stopping', 'running', 'none'), 'stop');
  assert.equal(bridgeRequest('stopping', 'stopping', 'none'), null);
  assert.equal(bridgeRequest('stopping', 'stopped_out', 'none'), null);
  for (const row of ['stopped', 'error', 'preparing', null] as const) assert.equal(bridgeRequest(row, 'running', 'none'), 'exit');
  assert.equal(mergeAgentState('running', 'stopping'), 'stopping');
  assert.equal(mergeAgentState('running', 'stopped_out'), 'stopped');
  assert.equal(mergeAgentState('paused', 'running'), 'paused');
  assert.equal(mergeAgentState('stopping', 'running'), 'stopping');
});

it('only live agent mode with a write-back runs the loop agent; the dry preview stays in memory', async () => {
  const store = createMemoryStore();
  const mode: AgentModeContext = { agentId: 'a1', approved: { plan: stored, delegate: agentKey }, store,
    ownerOps: createMemoryOwnerOps(store, createMemoryExecutionStore()), writeBack: storeAgentWriteBack(store) };
  assert.equal(liveAgentLoop(mode, true), true);
  assert.equal(liveAgentLoop(mode, false), false);
  assert.equal(liveAgentLoop({ ...mode, writeBack: null }, true), false);
  assert.equal(liveAgentLoop(undefined, true), false);
  assert.throws(() => gridAgentArgs(['--agent=a1', '--plan=x.json']));
  assert.throws(() => gridAgentArgs(['--agent=../a']), /--agent/);
  assert.deepEqual(gridAgentArgs(['--agent=a1']).live, false);
  assert.throws(() => gridAgentArgs(['--agent=a1', '--live', '--ticks=3']), /dry mode/);
});

// ---- the loop agent: write-back and bridge under fakes ----

const flat = (observedSlot: bigint): FlatView => ({ observedSlot, positions: [], orders: [], stops: [], allConditionalCount: 0 });

async function loopAgent(store: MemoryStore, finalized: (o: string, m: string, min: bigint) => Promise<FlatView> = async (_o, _m, min) => flat(min)) {
  const journal = createMemoryExecutionStore();
  const durable: DurableAgent = { row: null };
  const settled: string[] = [];
  const logs: string[] = [];
  const agent = createGridLoopAgent({ agentId: 'a1', owner, market: 'SOL', store, journal, durable,
    reconcile: async () => { settled.push('reconcile'); return true; }, finalized, writeBack: storeAgentWriteBack(store),
    log: s => logs.push(s), now: () => 5000 });
  return { agent, journal, durable, settled, logs };
}

const attempt = (status: TxAttempt['status'], slot: string | null = null): TxAttempt => ({ agentId: 'a1', intentId: 'x', step: 'place',
  purpose: 'grid_place', attemptKey: 'k-' + status, blockhash: 'b', signature: status === 'prepared' ? null : 's-' + status, slot, error: null,
  status, lastValidBlockHeight: '100', feeBoundLamports: '0', createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() });

it('write-back marks the agent stopped with its activity only on a verified flat finalized read', async () => {
  const store = createMemoryStore();
  await store.insertAgent(agentRow({ state: 'stopping' }));
  const mins: bigint[] = [];
  const { agent, journal } = await loopAgent(store, async (_o, _m, min) => { mins.push(min); return flat(min); });
  await journal.insertAttempt(attempt('prepared'));
  await journal.updateAttempt('k-prepared', 'prepared', { status: 'sending', signature: 's1' });
  await journal.updateAttempt('k-prepared', 'sending', { status: 'confirmed', slot: '2500' });
  const state = workerState({ ...startGrid(plan, 900n, plan.amountMicro), observedSlot: 2000n, terminalSlot: 1000n });
  assert.equal(await agent.finish(state), true);
  assert.deepEqual(mins, [2500n]); // the floor covers the last settled attempt, which is past the watch
  const row = await store.getAgent('a1');
  assert.equal(row?.state, 'stopped');
  assert.ok(row?.stoppedAt);
  const page = await store.listActivity('a1', null, 10);
  assert.equal(page.items[0]?.kind, 'stopped');
  assert.equal(await agent.finish(state), true); // already stopped: nothing more
  assert.equal((await store.listActivity('a1', null, 10)).items.length, 1);
});

it('write-back refuses with an open attempt, a late order, a position, a stop, a lagging or failed read', async () => {
  const cases: [string, (store: MemoryStore) => Promise<{ finalized?: (o: string, m: string, min: bigint) => Promise<FlatView>; open?: boolean }>][] = [
    ['open attempt', async () => ({ open: true })],
    ['late order', async () => ({ finalized: async (_o, _m, min) => ({ ...flat(min), orders: [{ symbol: 'SOL', side: 'buy', priceTicks: 1n, orderSeq: 1n, remainingLots: 1n, lastValidSlot: null }] as unknown as FlatView['orders'] }) })],
    ['position', async () => ({ finalized: async (_o, _m, min) => ({ ...flat(min), positions: [{ symbol: 'SOL', lots: 3n }] }) })],
    ['stop', async () => ({ finalized: async (_o, _m, min) => ({ ...flat(min), allConditionalCount: 1 }) })],
    ['lagging', async () => ({ finalized: async (_o, _m, min) => flat(min - 1n) })],
    ['failed', async () => ({ finalized: async () => { throw new Error('rpc down'); } })],
  ];
  for (const [name, make] of cases) {
    const store = createMemoryStore();
    await store.insertAgent(agentRow({ state: 'running' }));
    const c = await make(store);
    const { agent, journal, logs } = await loopAgent(store, c.finalized);
    if (c.open) await journal.insertAttempt(attempt('prepared'));
    const state = workerState({ ...startGrid(plan, 900n, plan.amountMicro), observedSlot: 2000n, terminalSlot: 1000n });
    assert.equal(await agent.finish(state), false, name);
    const row = await store.getAgent('a1');
    assert.equal(row?.state, 'stopping', name);
    assert.equal(row?.heldReason, 'reconcile_pending', name);
    assert.equal((await store.listActivity('a1', null, 10)).items[0]?.kind, 'held', name);
    assert.match(logs.join('\n'), /reconcile_pending/, name);
  }
});

it('poll blocks new risk when the row cannot be read, and exits on stopped or error', async () => {
  const store = createMemoryStore();
  await store.insertAgent(agentRow());
  const { agent, durable } = await loopAgent(store);
  const state = workerState(startGrid(plan, 900n, plan.amountMicro));
  assert.equal(await agent.poll(state), null);
  assert.equal(durable.row?.state, 'running');
  const broken = await loopAgent({ ...store, async getAgent() { throw new Error('db down'); } } as MemoryStore);
  assert.equal(await broken.agent.poll(state), null);
  assert.equal(broken.durable.row, null);
  await store.updateAgent('a1', { state: 'error' });
  assert.equal(await agent.poll(state), 'exit');
});

// A minimal Grid harness (as in test/grid-worker.test.ts) whose executor records actions.
function harness() {
  const state = workerState(startGrid(plan, 900n, 130_000_000n));
  const logs: string[] = [];
  const actions: GridAction[] = [];
  const journal = new Map<string, JournalOutcome>();
  const reads = { slot: 1000n, mark: 10000n, orders: [] as GridObservation['orders'][number][], positions: [] as GridObservation['positions'][number][],
    stops: [] as GridObservation['stops'][number][], fills: [] as GridObservation['fills'][number][] };
  const deps: GridDeps = { market: 'SOL', plan, watchdogMs: 120000, now: () => 1000, log: line => logs.push(line), killSwitch: () => false,
    async chain() {
      if (state.frame.terminalSlot) reads.slot = state.frame.terminalSlot + ORDER_TTL_SLOTS;
      return { observedSlot: reads.slot, orders: reads.orders, positions: reads.positions, stops: reads.stops, accountEquityMicro: 130_000_000n,
        bestBidTicks: reads.mark - 10n, bestAskTicks: reads.mark + 10n };
    },
    async book(s) { return { bestBidTicks: s.bestBidTicks, bestAskTicks: s.bestAskTicks }; },
    async prices() { return { markTicks: reads.mark, oracleTicks: reads.mark, asOfMs: 1000 }; },
    async history(cursor) { return { fills: [], historyComplete: true, fillCursor: cursor }; },
    async statuses(ids) { return ids.map(orderSeq => ({ orderSeq, status: 'unknown', filledLots: 0n })); },
    async caps() { return { venueMarket: vm, platformUsedMicro: 0n }; },
    async attempt(id) { return journal.get(id) ?? { outcome: { kind: 'none' }, confirmedSlot: null }; },
    async save(_f: GridFrame) {},
    async execute(action) {
      actions.push(action);
      if (action.kind === 'grid_stop') { reads.orders = []; reads.positions = []; }
      const placed = action.kind === 'place' ? action.orders.map(o => ({ clientOrderId: o.clientOrderId, orderSeq: o.clientOrderId + 100n })) : [];
      if (action.kind === 'place') for (const o of action.orders) reads.orders.push({ ...o, orderSeq: o.clientOrderId + 100n, remainingLots: o.lots, symbol: 'SOL' });
      const report: JournalOutcome = { outcome: { kind: 'confirmed', actionId: action.actionId, placed }, confirmedSlot: reads.slot };
      journal.set(action.actionId, report);
      reads.slot++;
      return report;
    },
  };
  return { state, deps, logs, actions };
}

it('live agent mode records a terminal stop on the row, the bridge applies it, and the finished run writes back stopped', async () => {
  const store = createMemoryStore();
  await store.insertAgent(agentRow());
  const h = harness();
  const { agent } = await loopAgent(store);
  await runGridLoop({ live: true, interval: 1, ticks: null }, async () => ({ state: h.state, deps: h.deps, agent }), controls => {
    controls.line('stop');
    return () => {};
  }, s => h.logs.push(s));
  assert.ok(h.logs.includes('Recorded on the agent: stop'));
  assert.ok(h.logs.includes('The agent is marked stopped on the plane.'));
  assert.equal(h.actions.at(-1)?.kind, 'grid_stop');
  const row = await store.getAgent('a1');
  assert.equal(row?.state, 'stopped');
  assert.ok((await store.listActivity('a1', null, 10)).items.some(i => i.kind === 'stopped'));
});

it('a pause written by the owner reaches the engine through the bridge, and a revoke ends the run without new risk', async () => {
  const store = createMemoryStore();
  await store.insertAgent(agentRow());
  const h = harness();
  const { agent, settled } = await loopAgent(store);
  let ticks = 0;
  const tick = h.deps.chain;
  h.deps.chain = async min => {
    ticks++;
    if (ticks === 1) await store.updateAgent('a1', { state: 'paused' }, 'running');
    if (ticks === 3) await store.updateAgent('a1', { state: 'stopped', stoppedAt: new Date(0).toISOString() });
    return tick(min);
  };
  await runGridLoop({ live: true, interval: 1, ticks: null }, async () => ({ state: h.state, deps: h.deps, agent }), () => () => {}, s => h.logs.push(s));
  assert.equal(h.state.frame.ledger.phase, 'paused');
  assert.deepEqual(settled, ['reconcile']);
  assert.match(h.logs.join('\n'), /no new risk/);
  assert.ok(h.actions.every(a => a.kind !== 'place' || h.actions.indexOf(a) === 0));
});

it('without an agent the loop keeps local controls (the dry preview writes nothing to the plane store)', async () => {
  const store = createMemoryStore();
  await store.insertAgent(agentRow());
  const h = harness();
  const before = JSON.stringify(await store.getAgent('a1'), (_k, v: unknown) => typeof v === 'bigint' ? String(v) : v);
  await runGridLoop({ live: false, interval: 1, ticks: 2 }, async () => ({ state: h.state, deps: h.deps }), controls => {
    controls.line('pause');
    return () => {};
  }, s => h.logs.push(s));
  assert.ok(h.logs.includes('Accepted: pause'));
  assert.ok(!h.logs.some(l => l.startsWith('Recorded on the agent')));
  assert.equal(JSON.stringify(await store.getAgent('a1'), (_k, v: unknown) => typeof v === 'bigint' ? String(v) : v), before);
});
