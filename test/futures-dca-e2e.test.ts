// Futures DCA end to end, offline (docs/specs/futures-dca.md section 11: RL2, RL8, RL15, RL25 through the whole stack).
// REAL: the worker tick (tickDca), the engine, the executor (runDcaStep) with the real Rise builders over the recorded
// Phoenix snapshot, the Privy signer with the DCA signer checks and the real message inspection, the memory journal,
// ledger and signer stores, and the runtime assembly the live worker uses (scripts/lib/dca-runtime.ts).
// FAKE, only at the network edge: the chain RPC (fakeChain), Privy (fakePrivy), and Phoenix's state and REST pages
// (test/helpers/dca-phoenix-sim.ts).
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { assembleDcaRuntime, type DcaRuntime } from '../scripts/lib/dca-runtime.ts';
import { loadFeePayer, type FeePayer } from '../src/signer/privy/fee-payer.ts';
import type { DcaDeployment } from '../src/signer/privy/dca.ts';
import { createMemoryDcaSignerStore, type DcaSignerStore } from '../src/store/dca-signer.ts';
import { memoryDcaLedger, type DcaLedgerStore, type DcaSession, type MemoryDcaBacking } from '../src/store/dca-execution.ts';
import { createMemoryExecutionStore, type ExecutionStore } from '../src/store/execution.ts';
import type { AgentRecord, AgentState } from '../src/store/types.ts';
import { dcaMaintenance } from '../src/strategies/futures-dca/caps.ts';
import { COOLDOWN_MS, type DcaShape } from '../src/strategies/futures-dca/config.ts';
import { dcaLedgerFromJson, decideDca, initialDcaLedger } from '../src/strategies/futures-dca/engine.ts';
import type { DcaAction, DcaEngineInput } from '../src/strategies/futures-dca/io.ts';
import { dcaWorkerState, startDcaFrame, tickDca, type DcaDeps, type DcaWorkerState } from '../src/workers/futures-dca.ts';
import { createAgentBuilders } from '../src/venue/phoenix/agent-builders.ts';
import { createDcaInspect } from '../src/venue/phoenix/inspect-dca.ts';
import { createPhoenixInspector } from '../src/venue/phoenix/inspect.ts';
import type { VenueMarket } from '../src/venue/phoenix/types.ts';
import { agentStateOf } from '../scripts/lib/dca-live-sources.ts';
import { type FakeChain, fakeChain, fakePrivy, installPhoenixReplay, newKey, phoenixClient, type TestKey } from './helpers/agent.ts';
import { PhoenixSim, type SimOptions } from './helpers/dca-phoenix-sim.ts';
import type { ReplayHandle } from './helpers/replay.ts';

const CFG = { policyId: 'policy-p', ownerQuorumId: 'quorum-q', signerQuorumId: 'quorum-s' };
const WALLET_SHAPE = { id: 'wallet-1', chainType: 'solana', ownerId: 'quorum-q', policyIds: ['policy-p'], additionalSigners: [{ signerId: 'quorum-s', overridePolicyIds: ['policy-p'] }] };
const SHAPE: DcaShape = { stepBps: 300, stepScalePct: 100, adds: 3, baseWeight: 20, addWeight: 15, takeProfitBps: 150, stopLossBps: 1200 };
const AMOUNT = 100_000_000n;
const VM: VenueMarket = {
  symbol: 'SOL', status: 'active', baseLotsDecimals: 2, tickSize: 100, takerFeeBps: 3.5, makerFeeBps: 0.5, maxLeverage: 25,
  leverageTiers: [{ maxSizeBaseLots: 10_000_000, maxLeverage: 25 }], openInterestCapLots: 100_000_000n, openInterestLots: 0n, isolatedOnly: false, maintenanceBps: 5000,
};

interface Rig {
  sim: PhoenixSim;
  chain: FakeChain;
  journal: ExecutionStore;
  signerStore: DcaSignerStore;
  backing: MemoryDcaBacking;
  ledger: DcaLedgerStore;
  runtime: DcaRuntime;
  deps: DcaDeps;
  state: DcaWorkerState;
  logs: string[];
  actions: DcaAction[];
  /** Each executed action with the outcome kind and refusal the executor returned. */
  results: { action: DcaAction; kind: string; refusal: string | null }[];
  capsOk: boolean;
  /** The strategy flag as the executor reads it (the worker's own reading stays on). */
  execFlagOn: boolean;
  /** The executor's trader read throws this many more times (an RPC blip before anything is journaled). */
  traderThrows: number;
  /** One worker tick after the edge advances. */
  step(): Promise<void>;
  /** Rebuild the worker from the stores, as a restart does (same chain, sim and stores). */
  restart(): Promise<void>;
}

describe('Futures DCA end to end (real worker, engine, executor and signer)', () => {
  let replay: ReplayHandle;
  let owner: TestKey;
  let agentKey: TestKey;
  let feeKey: TestKey;
  let feePayer: FeePayer;
  const client = phoenixClient();
  const builders = createAgentBuilders(client);
  const inspect = createDcaInspect(client);
  const legacyInspector = createPhoenixInspector(client);
  const blockhashes: string[] = [];

  before(async () => {
    replay = installPhoenixReplay();
    [owner, agentKey, feeKey] = await Promise.all([newKey(), newKey(), newKey()]);
    feePayer = await loadFeePayer(feeKey.secretJson);
    // A fresh valid blockhash per tick, so a retried step is a new message (the journal key is the message hash).
    for (let i = 0; i < 160; i++) blockhashes.push((await newKey()).address);
    const sol = await builders.market('SOL');
    assert.equal(sol.tickSize, 100);
    assert.equal(sol.baseLotsDecimals, 2);
  });
  after(() => replay.restore());

  async function rig(opts: SimOptions = {}, edges: Partial<Parameters<typeof assembleDcaRuntime>[0]> = {}): Promise<Rig> {
    const chain = fakeChain();
    chain.statusContextSlot = 10n ** 12n;
    const sim = new PhoenixSim(owner.address, agentKey.address, AMOUNT, chain.statuses as PhoenixSim['statuses'], opts);
    chain.onSend = (sig) => sim.onSend(sig);
    const lifetime = { blockhash: blockhashes[0]!, lastValidBlockHeight: 2_000n };
    chain.latestBlockhash = async () => ({ ...lifetime, blockhash: blockhashes[sim.tick % blockhashes.length]! });
    const journal = createMemoryExecutionStore();
    await journal.insertAgentWallet({ owner: owner.address, walletId: 'wallet-1', address: agentKey.address });
    const signerStore = createMemoryDcaSignerStore();
    const backing: MemoryDcaBacking = { session: null, settlements: [] };
    const ledger = memoryDcaLedger(backing);
    const deploymentId = 'dca:' + owner.address + ':500';
    const deployment: DcaDeployment = {
      deploymentId, agentId: deploymentId, owner: owner.address, market: 'SOL', side: 'long', leverage: 1, shape: SHAPE, amountMicro: AMOUNT,
      facts: { tickSize: 100n, baseLotsDecimals: 2 }, deploySlot: 500n, deployTransactionIndex: 0, equityBaselineMicro: 0n, maintenanceMicro: dcaMaintenance(VM),
    };
    // The engine takes the session's baseline (audit F14).
    const input: DcaEngineInput = { deploymentId, market: 'SOL', side: 'long', leverage: 1, shape: SHAPE, amountMicro: AMOUNT, facts: deployment.facts, maintenanceMicro: dcaMaintenance(VM), baselineMicro: 0n };
    const r: Rig = {} as Rig;
    let workerState: DcaWorkerState | null = null;
    const runtime = assembleDcaRuntime({
      venue: sim.venue(VM), deployment, agentKey: agentKey.address, walletId: 'wallet-1', executorChain: chain, builders,
      traders: { read: async () => {
        if (r.traderThrows > 0) { r.traderThrows--; throw new Error('rpc blip'); }
        return { exists: true, traderAddress: 'unused', conditionalOrdersAddress: 'unused', conditionalOrdersExists: sim.condAccount,
        authority: owner.address, positionAuthority: agentKey.address, positions: new Map(), spotCollateral: new Map(), occupiedConditionalOrderIndices: [], stops: new Map() };
      } },
      marks: { read: async () => ({ markPrice: (Number(sim.mark) / 100).toFixed(2), oraclePrice: (Number(sim.mark) / 100).toFixed(2), asOf: new Date(sim.now).toISOString() }) },
      confirmation: {
        placed: async (attempt) => sim.confirmed.get(attempt.signature ?? '')?.placed ?? [],
        transactionIndex: async (signature) => sim.confirmed.get(signature)?.txIndex ?? null,
      },
      privy: fakePrivy(agentKey, WALLET_SHAPE), feePayer, signerConfig: CFG, legacyInspector, inspect, executionStore: journal, signerStore,
      agentState: (): AgentState => agentStateOf(workerState?.frame.phase),
      ownerStop: () => workerState?.request === 'stop' || workerState?.frame.phase === 'stopping',
      otherAllocationsMicro: async () => 0n, killSwitch: () => false, flagOn: () => r.execFlagOn, allowMemoryStore: true,
      wait: { pollMs: 1, timeoutMs: 5, sleep: async () => {} }, now: () => sim.now, ...edges,
    });
    const src = runtime.sources;
    const session = (frame = workerState!.frame): DcaSession => ({
      deploymentId, agentId: deploymentId, owner: owner.address, walletId: 'wallet-1', delegate: agentKey.address, market: 'SOL',
      draft: {}, amountMicro: AMOUNT, startSlot: 500n, baselineMicro: 0n, frame,
    });
    const build = (frameState: DcaWorkerState) => {
      workerState = frameState;
      const deps: DcaDeps = {
        input, decide: decideDca, now: () => sim.now, log: (m) => r.logs.push(m), watchdogMs: 120_000, baselineMicro: 0n,
        chain: (min) => src.chain(min), mark: () => src.mark(), trades: (c) => src.trades(c), positions: (w) => src.positions(w),
        orderHistory: (w) => src.orderHistory(w), externalFlow: () => src.externalFlow(), signerState: () => src.signerState(),
        caps: async (c, m) => r.capsOk && src.caps(c, m, 0n), committedK: () => ledger.committedK(),
        attempt: (id, f) => src.attempt!(id, f), killSwitch: () => false, flagOn: () => true,
        save: async (frame) => { await ledger.save(session(frame)); },
        commitSettlement: (s, frame) => ledger.commitSettlement(s, session(frame)),
        execute: async (action, frame) => {
          r.actions.push(action);
          sim.sending = action;
          try {
            const out = await src.execute!(action, frame);
            const o = out.outcome as { kind: string; refusal?: string };
            r.results.push({ action, kind: o.kind, refusal: o.refusal ?? null });
            r.logs.push('EXEC ' + action.actionId + ' -> ' + o.kind + (o.refusal ? ' ' + o.refusal : ''));
            return out;
          } catch (e) { r.logs.push('EXECUTE THREW ' + action.kind + ': ' + (e instanceof Error ? e.stack : String(e))); throw e; }
        },
        clearHold: async (held) => { if (held === 'round_net_loss') await src.clearHold!(); },
        unjournaled: (id, e) => src.unjournaled!(id, e),
      };
      return deps;
    };
    const state0 = dcaWorkerState(startDcaFrame(initialDcaLedger(input, 500n, sim.now), sim.slot));
    Object.assign(r, {
      sim, chain, journal, signerStore, backing, ledger, runtime, logs: [], actions: [], results: [], capsOk: true, execFlagOn: true, traderThrows: 0, state: state0, deps: build(state0),
      async step() {
        sim.advance();
        await tickDca(r.deps, r.state, COOLDOWN_MS);
      },
      async restart() {
        const saved = await ledger.load();
        assert.ok(saved, 'a saved session');
        r.state = dcaWorkerState(saved.frame);
        r.deps = build(r.state);
      },
    });
    await ledger.save(session(state0.frame));
    return r;
  }

  const opens = (r: Rig) => r.actions.filter((a) => a.kind === 'dca_open').length;
  /** Rounds whose open the executor did not refuse (a refused open sends nothing and is retried under a new action id). */
  const openedRounds = (r: Rig) => new Set(r.results.flatMap((x) => (x.action.kind === 'dca_open' && x.kind !== 'failed' ? [x.action.roundNo] : [])));
  const signedOpens = async (r: Rig) => (await r.journal.listAttempts({ statuses: ['confirmed', 'sending', 'unknown', 'failed_on_chain'] })).filter((a) => a.purpose === 'dca_open');
  async function until(r: Rig, pred: () => boolean, n = 40, what = 'condition') {
    for (let i = 0; i < n; i++) {
      await r.step();
      if (r.state.halted) assert.fail('worker halted: ' + r.state.haltReason + ' | ' + r.logs.slice(-6).join(' || '));
      if (pred()) return;
    }
    assert.fail(what + ' not reached; actions: ' + r.actions.map((a) => a.kind === 'dca_open' ? 'open[' + a.roundNo + ':' + a.actionId + ']' : a.kind).join(',') + '; last logs: ' + r.logs.slice(-8).join(' || ') + (process.env['DCA_E2E_DEBUG'] ? '\nALL:\n' + r.logs.join('\n') : ''));
  }

  it('RL2-real: two rounds settle by take profit through the whole stack; round 2 open signed and journaled (attempts open two ticks, history one tick late)', async () => {
    const r = await rig({ confirmDelay: 2, tradeDelay: 1 });
    for (let round = 1; round <= 2; round++) {
      r.sim.mark = 10_000n;
      await until(r, () => r.state.frame.roundPhase === 'active', 40, 'round ' + round + ' active');
      await until(r, () => r.actions.some((a) => a.kind === 'dca_place' && a.roundNo === round), 20, 'round ' + round + ' adds');
      r.sim.mark = 10_400n; // through the take profit: Phoenix's leg closes the position
      await until(r, () => r.backing.settlements.filter((s) => s.kind === 'take_profit').length === round, 40, 'round ' + round + ' settled');
      assert.equal(r.state.frame.phase, 'running');
    }
    r.sim.mark = 10_000n;
    await until(r, () => openedRounds(r).has(3), 30, 'round 3 open');
    // Exactly one signed open per round, and none refused: the engine waits for the signer's own cooldown origin
    // (relayed as openNotBeforeMs) instead of being refused and backing off.
    const signed = (await signedOpens(r)).filter((a) => a.status === 'confirmed' || a.status === 'sending');
    assert.equal(signed.length, 3, 'rounds 1 to 3 opens signed by the real signer and journaled, once each');
    const refusals = r.results.filter((x) => x.action.kind === 'dca_open' && x.kind === 'failed').map((x) => x.refusal);
    assert.deepEqual(refusals, [], 'no open refused: ' + refusals.join(','));
    const doc = (await r.signerStore.load(r.runtime.agent().agentId)).doc;
    assert.notEqual(doc.predecessor.s, 'retired_terminal');
    assert.ok(!r.logs.some((l) => l.includes('STOPPING')), 'never stopping');
  });

  it('stop-loss through the stack: stopped_out, signer retired_terminal, no later open signed', async () => {
    const r = await rig();
    await until(r, () => r.state.frame.roundPhase === 'active', 30, 'active');
    await until(r, () => r.actions.some((a) => a.kind === 'dca_place'), 20, 'adds');
    r.sim.mark = 8_500n;
    await until(r, () => r.state.frame.phase === 'stopped_out', 40, 'stopped_out');
    // the signer reconciles on its next state read
    await r.runtime.sources.signerState();
    const doc = (await r.signerStore.load(r.runtime.agent().agentId)).doc;
    assert.equal(doc.predecessor.s, 'retired_terminal');
    const before = (await signedOpens(r)).length;
    r.sim.mark = 10_000n;
    for (let i = 0; i < 6; i++) await r.step();
    assert.equal((await signedOpens(r)).length, before, 'no open signed after a stop loss');
  });

  it('RL25-real: positions API and order history down during stopping; the adds are still cancelled and the position closed with the real signer', async () => {
    const r = await rig();
    await until(r, () => r.state.frame.roundPhase === 'active', 30, 'active');
    await until(r, () => r.sim.orders.length > 0, 20, 'adds resting');
    r.sim.down.add('positions');
    r.sim.down.add('orders');
    r.state.request = 'stop';
    await until(r, () => r.sim.orders.length === 0 && r.sim.position === null, 20, 'adds cancelled and position closed');
    assert.ok(r.actions.some((a) => a.kind === 'cancel_adds'));
    assert.ok(r.actions.some((a) => a.kind === 'dca_exit' && a.reason === 'dca_close'));
  });

  it('RL25-real, adds resting for a few ticks first: positions API and order history down during stopping; adds cancelled and position closed', async () => {
    const r = await rig();
    await until(r, () => r.state.frame.roundPhase === 'active', 30, 'active');
    await until(r, () => r.sim.orders.length > 0, 20, 'adds resting');
    for (let i = 0; i < 3; i++) await r.step(); // the signer reconciles its placements while order history is up
    r.sim.down.add('positions');
    r.sim.down.add('orders');
    r.state.request = 'stop';
    await until(r, () => r.sim.orders.length === 0 && r.sim.position === null, 20, 'adds cancelled and position closed');
    assert.ok(r.actions.some((a) => a.kind === 'cancel_adds'));
    assert.ok(r.actions.some((a) => a.kind === 'dca_exit' && a.reason === 'dca_close'));
  });

  it('a read that fails before the executor journals anything is retried, not halted; a restart reads the same outcome (operator, 2026-12-08)', async () => {
    const r = await rig();
    r.traderThrows = 1;
    await until(r, () => r.logs.some((l) => l.includes('not sent: a read failed before anything was journaled')), 30, 'the failed open reported');
    assert.equal(r.state.halted, false);
    const failed = r.actions.find((a) => a.kind === 'dca_open')!;
    const rows = await r.journal.listAttempts({ statuses: ['prepared', 'refused', 'sending', 'confirmed', 'failed_on_chain', 'expired', 'unknown', 'abandoned'] });
    assert.equal(rows.filter((a) => a.intentId === failed.actionId).length, 0, 'nothing journaled, so nothing signed or sent');
    assert.deepEqual(r.state.frame.immediate?.outcome, { kind: 'failed', actionId: failed.actionId, reason: 'abandoned' });
    await r.restart();
    await until(r, () => openedRounds(r).has(1), 30, 'round 1 open after the restart');
    assert.equal((await signedOpens(r)).length, 1, 'one signed open: the failed one was never sent');
  });

  it('an identity guard before the journal still halts the worker (WorkerRefusal, operator 2026-12-08)', async () => {
    const r = await rig({}, { row: () => ({ agentId: 'someone-else', owner: owner.address, agentKey: agentKey.address, strategyId: 'futures-dca' } as AgentRecord) });
    for (let i = 0; i < 30 && !r.state.halted; i++) await r.step();
    assert.equal(r.state.halted, true);
    assert.equal(r.state.haltReason, 'Futures DCA tick failed at executor or outcome journal');
    assert.ok(!r.logs.some((l) => l.includes('not sent: a read failed')));
    assert.equal((await r.journal.listAttempts({ statuses: ['prepared', 'refused', 'sending', 'confirmed', 'failed_on_chain', 'expired', 'unknown', 'abandoned'] })).length, 0, 'no row: the halt comes from the guard');
  });

  it('F11: an executor refusal before any journal row reaches the engine with its reason, and the open follows', async () => {
    const r = await rig();
    // The flag goes off between the worker's check and the executor's: the executor refuses before preparing a row.
    r.execFlagOn = false;
    await until(r, () => r.results.some((x) => x.action.kind === 'dca_open'), 30, 'first open tried');
    const first = r.results.find((x) => x.action.kind === 'dca_open')!;
    assert.equal(first.kind, 'failed');
    assert.equal(first.refusal, 'strategy_disabled');
    const rows = await r.journal.listAttempts({ statuses: ['prepared', 'refused', 'sending', 'confirmed', 'failed_on_chain', 'expired', 'unknown', 'abandoned'] });
    assert.equal(rows.filter((a) => a.intentId === first.action.actionId).length, 0, 'no journal row for the refused open');
    await r.step(); // the saved immediate outcome is the attempt's outcome: the engine leaves the in-flight open
    assert.equal(r.state.frame.roundPhase, 'idle');
    assert.ok(!r.logs.at(-1)!.includes('attempt_open'), 'not waiting on the refused open: ' + r.logs.at(-1));
    assert.equal(dcaLedgerFromJson(r.state.frame.ledgerJson).lastRefusal, 'strategy_disabled', 'the engine holds the reason, not a bare none');
    r.execFlagOn = true;
    await until(r, () => openedRounds(r).has(1), 30, 'round 1 open after the flag is back');
    assert.equal((await signedOpens(r)).length, 1, 'one signed open');
  });

  it('RL15: caps are computed at each open; failing caps at round 2 read caps, and the open follows when they pass', async () => {
    const r = await rig();
    await until(r, () => r.state.frame.roundPhase === 'active', 30, 'active');
    r.sim.mark = 10_400n;
    await until(r, () => r.backing.settlements.length === 1, 40, 'round 1 settled');
    r.capsOk = false;
    for (let i = 0; i < 8; i++) await r.step();
    assert.equal(opens(r), 1);
    assert.ok(r.logs.some((l) => / \| idle \| .*caps/.test(l)), 'the idle ticks read caps');
    r.capsOk = true;
    r.sim.mark = 10_000n;
    await until(r, () => opens(r) === 2, 6, 'round 2 open after caps pass');
  });

  it('RL8: a restart between confirmation and history, and inside the cooldown, still gives exactly one next open', async () => {
    const r = await rig({ tradeDelay: 2 });
    await until(r, () => r.actions.some((a) => a.kind === 'dca_open'), 10, 'open sent');
    await r.restart(); // confirmed, history not yet visible
    await until(r, () => r.state.frame.roundPhase === 'active', 20, 'active after restart');
    r.sim.mark = 10_400n;
    await until(r, () => r.backing.settlements.length === 1, 40, 'settled');
    await r.restart(); // inside the cooldown
    r.sim.mark = 10_000n;
    await until(r, () => opens(r) === 2, 12, 'round 2 open');
    for (let i = 0; i < 4; i++) await r.step();
    assert.equal(opens(r), 2, 'exactly one next open');
  });
});
