// Hosted Futures DCA agent mode (operator ruling 12, extended to Futures DCA at the operator's request, 2026-12-06):
// the supervisor dispatch, the control bridge from the agent row, the store-resolved inputs, the write-back after the
// final watch, the merged agent state the signer and executor see, and the validator's server ceiling and adds hint.
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createSupervisor, wantedWorkers, type SupervisedAgent, type WorkerHandle } from '../scripts/lib/agent-supervisor.ts';
import { workerFor } from '../scripts/agent-supervisor.ts';
import {
  createDcaLoopAgent, dcaAgentArgs, dcaAgentLockFile, dcaBridgeRequest, dcaStoppedText, resolveDcaAgent, type DcaFlatView,
} from '../scripts/lib/dca-worker.ts';
import { agentStateOf, mergeDcaState } from '../scripts/lib/dca-live-sources.ts';
import { storeAgentWriteBack, type DurableAgent, type GridAgentSources } from '../scripts/lib/grid-worker.ts';
import { createMemoryStore } from '../src/store/memory.ts';
import type { AgentRecord, OperationRecord } from '../src/store/types.ts';
import { dcaLedgerToJson, initialDcaLedger } from '../src/strategies/futures-dca/engine.ts';
import { dcaStatusView } from '../src/strategies/futures-dca/status.ts';
import { simulateDcaHistory, validateFuturesDca, type DcaValidationContext } from '../src/strategies/futures-dca/validate.ts';
import { loadGridHistory } from '../src/strategies/grid/history.ts';
import { assertPricesUsable } from '../src/strategies/validate.ts';
import { strategyCatalog } from '../src/strategies/catalog.ts';
import type { MarketSnapshot } from '../src/services/market-data.ts';
import type { Market } from '../src/domain/markets.ts';
import type { DcaFrame } from '../src/store/dca-execution.ts';
import { EMPTY_WANTS } from '../src/store/dca-execution.ts';

const owner = '11111111111111111111111111111111';
const agentKey = 'AgentKey1111111111111111111111111111111111';
const rawDraft = { strategyId: 'futures-dca', market: 'SOL', side: 'long', shape: 'custom',
  params: { leverage: 2, stepBps: 100, stepScalePct: 100, adds: 5, baseWeight: 30, addWeight: 15, takeProfitBps: 120, stopLossBps: 1200 }, amountMicro: '20000000' };

function agentRow(over: Partial<AgentRecord> = {}): AgentRecord {
  const t = new Date(0).toISOString();
  return { agentId: 'a1', owner, portfolioIndex: 0, subaccountIndex: 0, agentKey, state: 'running', heldReason: null, strategyId: 'futures-dca',
    market: 'SOL', preset: 'custom', params: { ...rawDraft.params }, depositedMicro: 20_000_000n, createdAt: t, startedAt: t, stoppedAt: null,
    updatedAt: t, generation: 1, draft: rawDraft, plan: null, ...over };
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

it('the supervisor hosts Futures DCA agents next to Grid and starts each with its own worker and lock', async () => {
  const row = (agentId: string, strategyId: string): SupervisedAgent => ({ agentId, strategyId, state: 'running', depositedMicro: 10_000_000n });
  const rows = [row('g', 'grid'), row('d', 'futures-dca'), row('n', 'neutral-carry'), row('r', 'regime')];
  const { host, skip } = wantedWorkers(rows, 20_000_000n);
  // Smart Switch is hosted too (docs/specs/regime-switch-worker.md section 9).
  assert.deepEqual(host, ['g', 'd', 'n', 'r']);
  assert.deepEqual(skip.map((s) => s.agentId), []);
  const started: string[] = [];
  const locks: string[] = [];
  const handle: WorkerHandle = { pid: 1, send() {}, exited: new Promise(() => {}) };
  const sup = createSupervisor({
    async listAgents() { return rows; },
    startWorker(agentId, strategyId) { started.push(agentId + ':' + strategyId); return handle; },
    lockState(agentId, strategyId) { locks.push(agentId + ':' + strategyId); return 'free'; },
    now: () => 0, log() {},
  });
  await sup.tick();
  assert.deepEqual(started, ['g:grid', 'd:futures-dca', 'n:neutral-carry', 'r:regime']);
  assert.deepEqual(locks, ['g:grid', 'd:futures-dca', 'n:neutral-carry', 'r:regime']);
  assert.match(workerFor('regime').script, /regime-worker.ts$/);
  assert.match(workerFor('futures-dca').script, /dca-worker\.ts$/);
  assert.match(workerFor('grid').script, /grid-worker\.ts$/);
  assert.equal(workerFor('futures-dca').lock('a1'), dcaAgentLockFile('a1'));
  assert.match(dcaAgentLockFile('a1'), /dca-worker[\\/]agent-a1\.lock$/);
});

it('hosted arguments: --agent, --hosted, no env file under the supervisor, ticks only dry', () => {
  assert.equal(dcaAgentArgs(['--agent=ag_1', '--hosted']).hosted, true);
  assert.equal(dcaAgentArgs(['--agent=ag_1', '--hosted', '--live']).live, true);
  assert.throws(() => dcaAgentArgs(['--agent=ag_1', '--hosted', '--env-file=.env']), /from the supervisor/);
  assert.throws(() => dcaAgentArgs(['--agent=../x']), /Supply --agent/);
  assert.throws(() => dcaAgentArgs(['--agent=ag_1', '--live', '--ticks=3']), /dry mode/);
});

it('the control bridge maps the agent row to pause, resume, stop or exit (Grid rule)', () => {
  for (const row of ['stopped', 'error', 'preparing', null] as const) assert.equal(dcaBridgeRequest(row, 'running', 'none'), 'exit');
  assert.equal(dcaBridgeRequest('paused', 'running', 'none'), 'pause');
  assert.equal(dcaBridgeRequest('paused', 'held', 'none'), 'pause', 'a held engine pauses: Pause then Resume lifts the hold');
  assert.equal(dcaBridgeRequest('paused', 'paused', 'none'), null);
  assert.equal(dcaBridgeRequest('running', 'paused', 'none'), 'resume');
  assert.equal(dcaBridgeRequest('running', 'running', 'none'), null);
  assert.equal(dcaBridgeRequest('stopping', 'running', 'none'), 'stop');
  assert.equal(dcaBridgeRequest('stopping', 'stopping', 'none'), null);
  assert.equal(dcaBridgeRequest('stopping', 'stopped_out', 'none'), null);
  assert.equal(dcaBridgeRequest('stopping', 'running', 'stop'), null);
  assert.equal(dcaBridgeRequest('held', 'paused', 'none'), 'resume');
});

it('the merged state: the row wins unless running; an unread row blocks new risk but keeps exits', () => {
  assert.equal(mergeDcaState('running', 'running'), 'running');
  assert.equal(mergeDcaState('running', 'stopping'), 'stopping');
  assert.equal(mergeDcaState('running', 'stopped_out'), 'stopped');
  assert.equal(mergeDcaState('paused', 'running'), 'paused');
  assert.equal(mergeDcaState('stopping', 'running'), 'stopping');
  assert.equal(mergeDcaState(null, 'running'), 'paused');
  assert.equal(agentStateOf(undefined), 'running');
});

it('resolves the stored draft, wallet and landed start slot, and refuses every mismatch', async () => {
  const r = await resolveDcaAgent(sources(), 'a1');
  assert.equal(r.startSlot, 900n);
  assert.equal(r.startSignature, 'sig');
  assert.equal(r.walletId, 'wallet-1');
  assert.equal(r.delegate, agentKey);
  assert.equal(r.draft.params.adds, 5);
  await assert.rejects(resolveDcaAgent(sources({}, agentRow({ strategyId: 'grid' })), 'a1'), /Unknown Futures DCA agent/);
  await assert.rejects(resolveDcaAgent(sources({}, agentRow({ draft: null })), 'a1'), /no stored draft/);
  await assert.rejects(resolveDcaAgent(sources({}, agentRow({ draft: { ...rawDraft, amountMicro: '1.5' } })), 'a1'), /invalid/);
  await assert.rejects(resolveDcaAgent(sources({}, agentRow({ depositedMicro: 5n })), 'a1'), /stored draft differs/);
  await assert.rejects(resolveDcaAgent(sources({}, agentRow({ state: 'preparing' })), 'a1'), /no confirmed deployment/);
  await assert.rejects(resolveDcaAgent(sources({}, agentRow(), null), 'a1'), /Confirmed deploy/);
  await assert.rejects(resolveDcaAgent(sources({}, agentRow(), deployOp({ status: 'submitted' })), 'a1'), /Confirmed deploy/);
  await assert.rejects(resolveDcaAgent(sources({ async getAgentWallet() { return { owner, walletId: 'w', address: 'Other111111111111111111111111111111111111' }; } }), 'a1'),
    /Registered Privy wallet/);
  await assert.rejects(resolveDcaAgent(sources(), '../x'), /Invalid agent id/);
});

const input = { deploymentId: 'agent-a1', market: 'SOL' as Market, side: 'long' as const, leverage: 2,
  shape: { stepBps: 100, stepScalePct: 100, adds: 5, baseWeight: 30, addWeight: 15, takeProfitBps: 120, stopLossBps: 1200 },
  amountMicro: 20_000_000n, facts: { tickSize: 100n, baseLotsDecimals: 2 }, maintenanceMicro: () => 0n };
function frame(phase: DcaFrame['phase'], stopReason: string | null = null, foreignPositionLeft = false): DcaFrame {
  const ledger = { ...initialDcaLedger(input as never, 900n, 0), phase, stopReason };
  return { ledgerJson: dcaLedgerToJson(ledger), observedSlot: 1000n, terminalSlot: 1000n, action: null, immediate: null, phase,
    roundPhase: 'idle', roundNo: 2, heldReason: null, wants: EMPTY_WANTS, tradeCursor: null, foreignPositionLeft };
}
const flat: DcaFlatView = { observedSlot: 1001n, position: { lots: 0n, sequence: null }, orders: [], conditionals: [] };

it('dcaStoppedText names a user stop or how the agent ended', () => {
  assert.equal(dcaStoppedText(frame('stopped')), 'Futures DCA stopped. The account is flat in USDC.');
  assert.match(dcaStoppedText(frame('stopped_out', 'stop_loss')), /ended at its stop loss \(stop_loss\).*Deploy again/);
  assert.match(dcaStoppedText(frame('stopped_out', 'equity_stop')), /its equity floor/);
  assert.match(dcaStoppedText(frame('stopped_out', 'venue_event')), /liquidation or settlement/);
});

it('the write-back marks the agent stopped only on a verified flat account, with its end reason', async () => {
  const run = async (view: DcaFlatView | Error, f: DcaFrame, open = false) => {
    const store = createMemoryStore();
    await store.insertAgent(agentRow({ state: 'stopping' }));
    const durable: DurableAgent = { row: null };
    const agent = createDcaLoopAgent({ agentId: 'a1', market: 'SOL', store, durable, writeBack: storeAgentWriteBack(store, { name: 'Futures DCA', receipt: 'futures-dca' }),
      log() {}, now: () => 0, openAttempts: async () => open,
      finalized: async () => { if (view instanceof Error) throw view; return view; } });
    const state = { frame: f, request: 'none' } as Parameters<typeof agent.finish>[0];
    const ok = await agent.finish(state);
    return { ok, row: await store.getAgent('a1'), activity: await store.listActivity('a1', null, 10) };
  };
  const a = await run(flat, frame('stopped_out', 'stop_loss'));
  assert.equal(a.ok, true);
  assert.equal(a.row?.state, 'stopped');
  assert.match(a.activity.items.map((i) => i.text).join(' '), /ended at its stop loss/);
  const b = await run({ ...flat, position: { lots: 3n, sequence: 1 } }, frame('stopped'));
  assert.equal(b.ok, false);
  assert.equal(b.row?.state, 'stopping');
  assert.equal(b.row?.heldReason, 'reconcile_pending');
  assert.match(b.activity.items.map((i) => i.text).join(' '), /Futures DCA stop could not be verified \(a position is open\)/);
  assert.equal((await run({ ...flat, position: { lots: 3n, sequence: 1 } }, frame('stopped_out', 'stop_loss', true))).ok, true, 'a positively foreign position is left to its owner');
  assert.equal((await run(flat, frame('stopped'), true)).ok, false, 'an open executor attempt holds');
  assert.equal((await run({ ...flat, observedSlot: 10n }, frame('stopped'))).ok, false, 'a finalized read behind the last observation holds');
  assert.equal((await run(new Error('rpc'), frame('stopped'))).ok, false);
  const active = { index: 0, sequenceNumber: 1n, orderId: null, usePercent: true, percent: 100,
    greater: { active: true }, less: { active: false } } as unknown as DcaFlatView['conditionals'][number];
  assert.equal((await run({ ...flat, conditionals: [active] }, frame('stopped'))).ok, false, 'an active take profit or stop holds');
  const inert = { ...active, greater: { active: false } } as unknown as DcaFlatView['conditionals'][number];
  assert.equal((await run({ ...flat, conditionals: [inert] }, frame('stopped'))).ok, true, 'an inert conditional index does not block');
});

it('the control bridge polls the row and records the operator controls on it', async () => {
  const store = createMemoryStore();
  await store.insertAgent(agentRow({ state: 'running' }));
  const durable: DurableAgent = { row: null };
  const agent = createDcaLoopAgent({ agentId: 'a1', market: 'SOL', store, durable, writeBack: storeAgentWriteBack(store),
    log() {}, now: () => 0, openAttempts: async () => false, finalized: async () => flat });
  const state = { frame: frame('running'), request: 'none' } as Parameters<typeof agent.poll>[0];
  assert.equal(await agent.poll(state), null);
  assert.equal(durable.row?.state, 'running');
  await agent.command('pause');
  assert.equal((await store.getAgent('a1'))?.state, 'paused');
  assert.equal(await agent.poll(state), 'pause');
});

it('the status block: round, adds filled, basis and bracket, settled rounds and capital', () => {
  const facts = { tickSize: 100n, baseLotsDecimals: 2 };
  const base = initialDcaLedger(input as never, 900n, 0);
  const slot = (k: number, priceTicks: bigint, filledLots: bigint) => ({ k, priceTicks, lots: 10n, filledLots });
  // anchor 60.00 (6000 ticks); base 20 lots at 6000 and one add of 10 lots at 5940: basis 59.80
  const round = { anchorTicks: 6000n, basisCost: 20n * 6000n + 10n * 5940n, basisLots: 30n, openingCost: 0n, openingLots: 0n,
    slots: [slot(1, 5940n, 10n), slot(2, 5880n, 0n), slot(3, 5820n, 0n), slot(4, 5760n, 0n), slot(5, 5700n, 0n)] };
  const ledger = { ...base, roundNo: 3, roundPhase: 'active', kMicro: 20_400_000n, round };
  const session = { deploymentId: 'agent-a1', agentId: 'a1', owner, walletId: 'w', delegate: agentKey, market: 'SOL' as Market, draft: rawDraft,
    amountMicro: 20_000_000n, startSlot: 900n, baselineMicro: 0n, frame: { ...frame('running'), ledgerJson: dcaLedgerToJson(ledger as never) } };
  const settled = [
    { kind: 'take_profit' as const, deploymentId: 'agent-a1', roundNo: 1, positionIds: ['p1'], netMicro: 250_000n, kBeforeMicro: 20_000_000n, kAfterMicro: 20_250_000n, closedAtMs: 1, netLossHold: false },
    { kind: 'open_unfilled' as const, openSignature: 's', roundNo: 2 },
    { kind: 'take_profit' as const, deploymentId: 'agent-a1', roundNo: 2, positionIds: ['p2'], netMicro: 150_000n, kBeforeMicro: 20_250_000n, kAfterMicro: 20_400_000n, closedAtMs: 2, netLossHold: false },
  ];
  const v = dcaStatusView(session, settled, facts);
  assert.equal(v.roundNo, 3);
  assert.equal(v.roundPhase, 'active');
  assert.equal(v.addsTotal, 5);
  assert.equal(v.addsFilled, 1);
  assert.deepEqual(v.adds.map((a) => `${a.k}:${a.price}:${a.filled}`), ['1:59.4:true', '2:58.8:false', '3:58.2:false', '4:57.6:false', '5:57:false']);
  assert.equal(v.basisPrice, '59.8');
  assert.equal(v.takeProfitPrice, '60.52'); // ceil(5980 x 1.012) = 6052 ticks
  assert.equal(v.stopLossPrice, '52.63'); // ceil(5980 x 0.88) = 5263 ticks
  assert.equal(v.roundsSettled, 2);
  assert.equal(v.settledNetMicro, '400000');
  assert.equal(v.capitalMicro, '20400000');
  assert.equal(v.side, 'long');
  // before the base fills: the provisional bracket from the anchor, no basis
  const opening = { ...ledger, roundPhase: 'opening', round: { ...round, basisCost: null, basisLots: null } };
  const w = dcaStatusView({ ...session, frame: { ...session.frame, ledgerJson: dcaLedgerToJson(opening as never) } }, [], facts);
  assert.equal(w.basisPrice, null);
  assert.ok(w.takeProfitPrice !== null && w.stopLossPrice !== null);
  // between rounds: no ladder and no bracket
  const idle = dcaStatusView({ ...session, frame: { ...session.frame, ledgerJson: dcaLedgerToJson({ ...base, roundPhase: 'idle', round: null } as never) } }, [], facts);
  assert.deepEqual([idle.adds.length, idle.takeProfitPrice, idle.addsFilled], [0, null, 0]);
});

it('the rounds list: the current round first, then each settled take profit, newest first; how the agent ended', () => {
  const facts = { tickSize: 100n, baseLotsDecimals: 2 };
  const base = initialDcaLedger(input as never, 900n, 0);
  const round = { roundNo: 3, anchorTicks: 6000n, basisCost: null, basisLots: null, openingCost: 0n, openingLots: 0n, slots: [],
    openSignature: 'open-3', openFirstConfirmedMs: Date.parse('2026-12-07T07:44:10Z') };
  const at = (l: object) => ({ deploymentId: 'agent-a1', agentId: 'a1', owner, walletId: 'w', delegate: agentKey, market: 'SOL' as Market, draft: rawDraft,
    amountMicro: 20_000_000n, startSlot: 900n, baselineMicro: 0n, frame: { ...frame('running'), ledgerJson: dcaLedgerToJson(l as never) } });
  const tp = (roundNo: number, netMicro: bigint, closedAtMs: number) => ({ kind: 'take_profit' as const, deploymentId: 'agent-a1', roundNo, positionIds: ['p' + roundNo],
    netMicro, kBeforeMicro: 20_000_000n, kAfterMicro: 20_000_000n + netMicro, closedAtMs, netLossHold: false });
  const settled = [tp(1, 60_530n, Date.parse('2026-12-07T07:42:51Z')), { kind: 'open_unfilled' as const, openSignature: 's', roundNo: 2 }, tp(2, -10_000n, Date.parse('2026-12-07T08:00:00Z'))];
  // the journal's confirmed opens: round 1 retried once (the unfilled open came first), round 2, round 3
  const opens = [['o1-unfilled', '2026-12-07T07:36:00Z'], ['o1', '2026-12-07T07:37:19Z'], ['o2', '2026-12-07T07:44:03Z'], ['o3', '2026-12-07T08:01:00Z']]
    .map(([signature, t]) => ({ signature: signature!, atMs: Date.parse(t!) }));
  const v = dcaStatusView(at({ ...base, roundNo: 3, roundPhase: 'active', round }), settled, facts, opens);
  assert.deepEqual(v.rounds, [
    { roundNo: 3, result: 'open', netMicro: null, openedAt: '2026-12-07T07:44:10.000Z', closedAt: null, openSignature: 'open-3' },
    { roundNo: 2, result: 'take_profit', netMicro: '-10000', openedAt: '2026-12-07T07:44:03.000Z', closedAt: '2026-12-07T08:00:00.000Z', openSignature: 'o2' },
    { roundNo: 1, result: 'take_profit', netMicro: '60530', openedAt: '2026-12-07T07:37:19.000Z', closedAt: '2026-12-07T07:42:51.000Z', openSignature: 'o1' },
  ]);
  // without the journal the settled rounds have no open; a current round the ledger cannot date takes the journal's
  assert.deepEqual(dcaStatusView(at({ ...base, roundNo: 3, roundPhase: 'active', round }), settled, facts).rounds.map((x) => x.openSignature), ['open-3', null, null]);
  const undated = dcaStatusView(at({ ...base, roundNo: 3, roundPhase: 'active', round: { ...round, openSignature: null, openFirstConfirmedMs: null } }), settled, facts, opens);
  assert.deepEqual([undated.rounds[0]!.openSignature, undated.rounds[0]!.openedAt], ['o3', '2026-12-07T08:01:00.000Z']);
  // between rounds (cooldown): the settled rounds only
  assert.deepEqual(dcaStatusView(at({ ...base, roundNo: 3, roundPhase: 'idle', round: null }), settled, facts).rounds.map((r) => r.roundNo), [2, 1]);
  // the agent ended in round 3 (a stop loss): that round reads ended, with no net of its own
  const out = dcaStatusView(at({ ...base, roundNo: 3, roundPhase: 'closing', phase: 'stopped_out', stopReason: 'stop_loss', round }), settled, facts);
  assert.deepEqual([out.rounds[0]!.roundNo, out.rounds[0]!.result, out.rounds[0]!.netMicro], [3, 'ended', null]);
  // a fresh agent before its first round: no rows
  assert.deepEqual(dcaStatusView(at({ ...base, roundPhase: 'idle', round: null }), [], facts).rounds, []);
});

const NOW = Date.parse('2026-12-06T10:00:00Z');
const history = loadGridHistory(new URL('../data/grid-history/', import.meta.url));
function snap(market: Market, mark = '60.54'): MarketSnapshot {
  return { venueMarket: { symbol: market, status: 'active', baseLotsDecimals: 2, tickSize: 100, takerFeeBps: 3.5, makerFeeBps: 0.5, maxLeverage: 25,
    leverageTiers: [{ maxSizeBaseLots: 1e12, maxLeverage: 25 }], openInterestCapLots: 10n ** 12n, openInterestLots: 0n, isolatedOnly: false, maintenanceBps: 5000 },
    collateral: undefined,
    stats: { symbol: market, markPrice: mark, oraclePrice: mark, fundingRate1h: '0', fundingApr: '0', dayVolumeUsd: '1', openInterestBase: '1', asOf: '2026-12-06T10:00:00Z' } };
}
function ctx(over: Partial<DcaValidationContext> = {}): DcaValidationContext {
  return { nowMs: NOW, snapshot: async (m) => snap(m), dcaPlatformUsedMicro: async () => 0n, assertPricesUsable,
    simulateDca: (m, setup) => simulateDcaHistory(history.get(m), setup), ...over };
}

it('the server ceiling caps the amount, in the validator and the catalog', async () => {
  const r = await validateFuturesDca({ strategyId: 'futures-dca', market: 'SOL', side: 'long', shape: 'balanced', params: { leverage: 3 }, amountMicro: '25000000' },
    ctx({ maxAmountMicro: 20_000_000n }));
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.deepEqual(r.errors.map((e) => `${e.field}:${e.rule}=${e.nearestValid}`), ['amountMicro:max=20000000']);
  assert.match(r.errors[0]!.message, /maximum on this server is 20 USDC/);
  const flags = { neutralCarry: false, grid: false, regime: false, killSwitch: false, futuresDca: true };
  assert.equal(strategyCatalog(flags, 20_000_000n).find((s) => s.id === 'futures-dca')!.maxAmountMicro, '20000000');
  assert.equal(strategyCatalog(flags).find((s) => s.id === 'futures-dca')!.maxAmountMicro, '2000000000');
});

it('an amount too small for every add names the most adds that fit, and the cut ladder passes (Balanced 2x at 20 USDC)', async () => {
  const r = await validateFuturesDca({ strategyId: 'futures-dca', market: 'SOL', side: 'long', shape: 'balanced', params: { leverage: 2 }, amountMicro: '20000000' }, ctx());
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.errors[0]!.rule, 'too_small_for_orders');
  const adds = r.errors.find((e) => e.field === 'params.adds');
  assert.equal(adds?.rule, 'too_many_for_amount');
  assert.equal(adds?.nearestValid, '5');
  const ok = await validateFuturesDca({ strategyId: 'futures-dca', market: 'SOL', side: 'long', shape: 'custom', params: rawDraft.params, amountMicro: '20000000' }, ctx());
  assert.equal(ok.ok, true);
  if (!ok.ok) return;
  assert.equal(ok.estimate.adds.length, 5);
  assert.equal(ok.estimate.baseMarginMicro, String(Math.floor(20_000_000 * 30 / 105)));
  assert.equal(ok.estimate.addMarginMicro, String(Math.floor(20_000_000 * 15 / 105)));
  // all filled: the average sits below the mark for a long, with the take profit above it and the stop below it
  const avg = Number(ok.estimate.allFilled.averagePrice);
  assert.ok(avg < 60.54 && avg > Number(ok.estimate.adds.at(-1)!.price));
  assert.ok(Number(ok.estimate.allFilled.takeProfitPrice) > avg && Number(ok.estimate.allFilled.stopLossPrice) < avg);
  // 10 USDC at 1x carries no add at all: only the amount error, no adds hint
  const tiny = await validateFuturesDca({ strategyId: 'futures-dca', market: 'SOL', side: 'long', shape: 'balanced', params: { leverage: 1 }, amountMicro: '10000000' }, ctx());
  assert.equal(tiny.ok, false);
  if (tiny.ok) return;
  assert.deepEqual(tiny.errors.map((e) => e.field), ['amountMicro']);
});
