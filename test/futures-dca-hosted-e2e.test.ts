// Hosted Futures DCA through the whole stack (the supervisor's agent mode): the runtime the live worker assembles in
// agent mode, with the plane's agent row (memory store), the real owner-ops send fence (createMemoryOwnerOps), the row
// as the source of the controls (dcaBridgeRequest), and the merged agent state. REAL as test/futures-dca-e2e.test.ts:
// the worker tick, the engine, the executor with the Rise builders over the recorded snapshot, the Privy signer with the
// DCA checks. FAKE only at the network edge (chain RPC, Privy, Phoenix's state and REST pages).
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { assembleDcaRuntime, type DcaRuntime } from '../scripts/lib/dca-runtime.ts';
import { mergeDcaState } from '../scripts/lib/dca-live-sources.ts';
import { dcaBridgeRequest } from '../scripts/lib/dca-worker.ts';
import { loadFeePayer, type FeePayer } from '../src/signer/privy/fee-payer.ts';
import type { DcaDeployment } from '../src/signer/privy/dca.ts';
import { createMemoryDcaSignerStore } from '../src/store/dca-signer.ts';
import { memoryDcaLedger, type DcaSession, type MemoryDcaBacking } from '../src/store/dca-execution.ts';
import { createMemoryExecutionStore, type ExecutionStore } from '../src/store/execution.ts';
import { createMemoryStore } from '../src/store/memory.ts';
import { createMemoryOwnerOps } from '../src/store/owner-ops.ts';
import type { AgentRecord, Store } from '../src/store/types.ts';
import { dcaMaintenance } from '../src/strategies/futures-dca/caps.ts';
import { COOLDOWN_MS, type DcaShape } from '../src/strategies/futures-dca/config.ts';
import { decideDca, initialDcaLedger } from '../src/strategies/futures-dca/engine.ts';
import type { DcaAction, DcaEngineInput } from '../src/strategies/futures-dca/io.ts';
import { dcaWorkerState, requestDca, startDcaFrame, tickDca, type DcaDeps, type DcaWorkerState } from '../src/workers/futures-dca.ts';
import { requestPause, requestResume, requestStop } from '../src/workers/control.ts';
import { createAgentBuilders } from '../src/venue/phoenix/agent-builders.ts';
import { createDcaInspect } from '../src/venue/phoenix/inspect-dca.ts';
import { createPhoenixInspector } from '../src/venue/phoenix/inspect.ts';
import type { VenueMarket } from '../src/venue/phoenix/types.ts';
import { fakeChain, fakePrivy, installPhoenixReplay, newKey, phoenixClient, type TestKey } from './helpers/agent.ts';
import { PhoenixSim } from './helpers/dca-phoenix-sim.ts';
import type { ReplayHandle } from './helpers/replay.ts';

const CFG = { policyId: 'policy-p', ownerQuorumId: 'quorum-q', signerQuorumId: 'quorum-s' };
const WALLET_SHAPE = { id: 'wallet-1', chainType: 'solana', ownerId: 'quorum-q', policyIds: ['policy-p'], additionalSigners: [{ signerId: 'quorum-s', overridePolicyIds: ['policy-p'] }] };
const SHAPE: DcaShape = { stepBps: 300, stepScalePct: 100, adds: 3, baseWeight: 20, addWeight: 15, takeProfitBps: 150, stopLossBps: 1200 };
const AMOUNT = 100_000_000n;
const AGENT_ID = 'ag_hosted';
const VM: VenueMarket = {
  symbol: 'SOL', status: 'active', baseLotsDecimals: 2, tickSize: 100, takerFeeBps: 3.5, makerFeeBps: 0.5, maxLeverage: 25,
  leverageTiers: [{ maxSizeBaseLots: 10_000_000, maxLeverage: 25 }], openInterestCapLots: 100_000_000n, openInterestLots: 0n, isolatedOnly: false, maintenanceBps: 5000,
};

describe('hosted Futures DCA through the whole stack (agent row, owner-ops fence, merged state)', () => {
  let replay: ReplayHandle;
  let owner: TestKey;
  let agentKey: TestKey;
  let feePayer: FeePayer;
  const client = phoenixClient();
  const builders = createAgentBuilders(client);
  const inspect = createDcaInspect(client);
  const legacyInspector = createPhoenixInspector(client);
  const blockhashes: string[] = [];

  before(async () => {
    replay = installPhoenixReplay();
    let feeKey: TestKey;
    [owner, agentKey, feeKey] = await Promise.all([newKey(), newKey(), newKey()]);
    feePayer = await loadFeePayer(feeKey.secretJson);
    for (let i = 0; i < 160; i++) blockhashes.push((await newKey()).address);
  });
  after(() => replay.restore());

  async function rig() {
    const chain = fakeChain();
    chain.statusContextSlot = 10n ** 12n;
    const sim = new PhoenixSim(owner.address, agentKey.address, AMOUNT, chain.statuses as PhoenixSim['statuses'], {});
    chain.onSend = (sig) => sim.onSend(sig);
    chain.latestBlockhash = async () => ({ blockhash: blockhashes[sim.tick % blockhashes.length]!, lastValidBlockHeight: 2_000n });
    const journal: ExecutionStore = createMemoryExecutionStore();
    await journal.insertAgentWallet({ owner: owner.address, walletId: 'wallet-1', address: agentKey.address });
    // The plane's agent row, as deploy/confirm leaves it, and the real send fence over it.
    const store: Store = createMemoryStore();
    const t = new Date(0).toISOString();
    const row: AgentRecord = { agentId: AGENT_ID, owner: owner.address, portfolioIndex: 0, subaccountIndex: 0, agentKey: agentKey.address, state: 'running',
      heldReason: null, strategyId: 'futures-dca', market: 'SOL', preset: 'custom', params: { leverage: 1, ...SHAPE }, depositedMicro: AMOUNT,
      createdAt: t, startedAt: t, stoppedAt: null, updatedAt: t, generation: 1, controlRevision: 0 };
    await store.insertAgent(row);
    const ownerOps = createMemoryOwnerOps(store as Parameters<typeof createMemoryOwnerOps>[0], journal);
    const durable: { row: AgentRecord | null } = { row: null };
    const deploymentId = 'agent-' + AGENT_ID;
    const deployment: DcaDeployment = {
      deploymentId, agentId: AGENT_ID, owner: owner.address, market: 'SOL', side: 'long', leverage: 1, shape: SHAPE, amountMicro: AMOUNT,
      facts: { tickSize: 100n, baseLotsDecimals: 2 }, deploySlot: 500n, deployTransactionIndex: 0, equityBaselineMicro: 0n, maintenanceMicro: dcaMaintenance(VM),
    };
    const input: DcaEngineInput = { deploymentId, market: 'SOL', side: 'long', leverage: 1, shape: SHAPE, amountMicro: AMOUNT, facts: deployment.facts, maintenanceMicro: dcaMaintenance(VM), baselineMicro: 0n };
    let state: DcaWorkerState = dcaWorkerState(startDcaFrame(initialDcaLedger(input, 500n, sim.now), sim.slot));
    const backing: MemoryDcaBacking = { session: null, settlements: [] };
    const ledger = memoryDcaLedger(backing);
    const runtime: DcaRuntime = assembleDcaRuntime({
      venue: sim.venue(VM), deployment, agentKey: agentKey.address, walletId: 'wallet-1', executorChain: chain, builders,
      traders: { read: async () => ({ exists: true, traderAddress: 'unused', conditionalOrdersAddress: 'unused', conditionalOrdersExists: sim.condAccount,
        authority: owner.address, positionAuthority: agentKey.address, positions: new Map(), spotCollateral: new Map(), occupiedConditionalOrderIndices: [], stops: new Map() }) },
      marks: { read: async () => ({ markPrice: (Number(sim.mark) / 100).toFixed(2), oraclePrice: (Number(sim.mark) / 100).toFixed(2), asOf: new Date(sim.now).toISOString() }) },
      confirmation: {
        placed: async (attempt) => sim.confirmed.get(attempt.signature ?? '')?.placed ?? [],
        transactionIndex: async (signature) => sim.confirmed.get(signature)?.txIndex ?? null,
      },
      privy: fakePrivy(agentKey, WALLET_SHAPE), feePayer, signerConfig: CFG, legacyInspector, inspect, executionStore: journal,
      signerStore: createMemoryDcaSignerStore(),
      // Agent mode exactly as dca-live-sources.ts wires it.
      agentState: () => mergeDcaState(durable.row?.state ?? null, state.frame.phase),
      ownerStop: () => durable.row?.state === 'stopping' || state.request === 'stop',
      otherAllocationsMicro: async () => 0n, killSwitch: () => durable.row?.state !== 'running', flagOn: () => true, allowMemoryStore: true,
      row: () => durable.row, beginSend: (i) => ownerOps.beginSend(i),
      wait: { pollMs: 1, timeoutMs: 5, sleep: async () => {} }, now: () => sim.now,
    });
    const src = runtime.sources;
    const actions: DcaAction[] = [];
    const results: { action: DcaAction; kind: string; refusal: string | null }[] = [];
    const logs: string[] = [];
    const session = (frame = state.frame): DcaSession => ({ deploymentId, agentId: AGENT_ID, owner: owner.address, walletId: 'wallet-1', delegate: agentKey.address,
      market: 'SOL', draft: {}, amountMicro: AMOUNT, startSlot: 500n, baselineMicro: 0n, frame });
    const deps: DcaDeps = {
      input, decide: decideDca, now: () => sim.now, log: (m) => logs.push(m), watchdogMs: 120_000, baselineMicro: 0n,
      chain: (min) => src.chain(min), mark: () => src.mark(), trades: (c) => src.trades(c), positions: (w) => src.positions(w),
      orderHistory: (w) => src.orderHistory(w), externalFlow: () => src.externalFlow(), signerState: () => src.signerState(),
      caps: async (c, m) => src.caps(c, m, 0n), committedK: () => ledger.committedK(),
      attempt: (id, f) => src.attempt!(id, f), killSwitch: () => false, flagOn: () => true,
      save: async (frame) => { await ledger.save(session(frame)); },
      commitSettlement: (s, frame) => ledger.commitSettlement(s, session(frame)),
      execute: async (action, frame) => {
        actions.push(action);
        sim.sending = action;
        const out = await src.execute!(action, frame);
        const o = out.outcome as { kind: string; refusal?: string };
        results.push({ action, kind: o.kind, refusal: o.refusal ?? null });
        return out;
      },
    };
    await ledger.save(session(state.frame));
    /** One worker loop: the agent-row poll and bridge (as runDcaLoop in agent mode), then a tick. `stale` keeps the last row. */
    const step = async (stale = false) => {
      sim.advance();
      if (!stale) durable.row = await store.getAgent(AGENT_ID);
      const request = dcaBridgeRequest(durable.row?.state ?? null, state.frame.phase, state.request);
      if (request && request !== 'exit') requestDca(state, request);
      await tickDca(deps, state, COOLDOWN_MS);
    };
    const until = async (pred: () => boolean, n = 40, what = 'condition') => {
      for (let i = 0; i < n; i++) {
        await step();
        if (state.halted) assert.fail('worker halted: ' + state.haltReason + ' | ' + logs.slice(-6).join(' || '));
        if (pred()) return;
      }
      assert.fail(what + ' not reached; actions: ' + actions.map((a) => a.kind).join(',') + '; logs: ' + logs.slice(-6).join(' || '));
    };
    return { sim, journal, store, durable, runtime, actions, results, logs, step, until, get state() { return state; }, set state(s: DcaWorkerState) { state = s; } };
  }

  const sent = async (journal: ExecutionStore, purpose: string) =>
    (await journal.listAttempts({ agentId: AGENT_ID, statuses: ['confirmed', 'sending', 'unknown', 'failed_on_chain'] })).filter((a) => a.purpose === purpose);

  it('opens and places adds under the plane row through the fence; Pause from the app cancels the adds and signs nothing new; Stop closes to Stopped', async () => {
    const r = await rig();
    await r.until(() => r.state.frame.roundPhase === 'active', 40, 'active');
    await r.until(() => r.sim.orders.length > 0, 20, 'adds resting');
    assert.equal((await sent(r.journal, 'dca_open')).length, 1, 'the open passed the owner-ops fence under the plane agent id');
    assert.ok((await sent(r.journal, 'dca_place')).length >= 1, 'adds passed the fence');
    assert.equal(r.runtime.agent().agentId, AGENT_ID);
    assert.equal(r.runtime.agent().controlRevision, 0, 'the executor sees the row revision');

    // The app's Pause: the row becomes paused (revision 1); the bridge pauses the engine; adds are cancelled.
    await requestPause(r.store, AGENT_ID);
    const placesBefore = (await sent(r.journal, 'dca_place')).length;
    await r.until(() => r.state.frame.phase === 'paused' && r.sim.orders.length === 0, 20, 'paused with the adds cancelled');
    assert.ok((await sent(r.journal, 'dca_cancel')).length >= 1, 'a risk-reducing cancel signed under a paused row');
    for (let i = 0; i < 4; i++) await r.step();
    assert.equal((await sent(r.journal, 'dca_place')).length, placesBefore, 'no add signed while paused');
    assert.equal(r.runtime.agent().state, 'paused');

    // The app's Stop: the row becomes stopping; the bridge stops the engine; the position is closed through the fence.
    await requestStop(r.store, AGENT_ID);
    await r.until(() => r.sim.position === null && r.sim.orders.length === 0, 30, 'flat after stop');
    assert.ok((await sent(r.journal, 'dca_exit')).length >= 1, 'the close signed under a stopping row');
    assert.equal(r.state.frame.phase === 'stopping' || r.state.frame.phase === 'stopped', true);
  });

  it('a risk-adding send decided on a stale row is refused by the fence (revision changed), and goes through on the fresh row', async () => {
    const r = await rig();
    await r.until(() => r.state.frame.roundPhase === 'active', 40, 'active');
    // Pause and resume in the store: the row reads running again, at revision 2. The worker keeps its stale row (revision 0).
    await requestPause(r.store, AGENT_ID);
    await requestResume(r.store, AGENT_ID);
    assert.equal((await r.store.getAgent(AGENT_ID))?.controlRevision, 2);
    const before = r.results.length;
    for (let i = 0; i < 6; i++) await r.step(true);
    const placed = r.results.slice(before).filter((x) => x.action.kind === 'dca_place');
    assert.ok(placed.length >= 1, 'the engine decided adds on the stale running row');
    assert.ok(placed.every((x) => x.kind === 'failed' && x.refusal === 'fence_revision_changed'), 'every add refused by the fence: ' + placed.map((x) => x.refusal).join(','));
    assert.equal(r.sim.orders.length, 0, 'nothing rests');
    // With the fresh row the adds go through again.
    await r.until(() => r.sim.orders.length > 0, 20, 'adds after reading the fresh row');
    // An unread row (null) blocks new risk but still lets the agent protect and exit.
    r.durable.row = null;
    assert.equal(r.runtime.agent().state, 'paused', 'an unread row is paused for the signer and executor');
  });
});
