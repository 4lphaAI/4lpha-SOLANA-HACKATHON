// The agent executor (docs/specs/executor.md v0.1), offline: the real Rise builders, the real inspector and the
// real signer (fake Privy, keys generated per run), a scriptable fake chain and a fake trader reader.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createAgentExecutor, type AgentExecutor, type ExecutorDeps } from '../src/executor/executor.ts';
import { unavailableSwapSource } from '../src/executor/swap.ts';
import { loadFeePayer, type FeePayer } from '../src/signer/privy/fee-payer.ts';
import { createPrivyAgentSigner } from '../src/signer/privy/signer.ts';
import pg from 'pg';
import { createMemoryExecutionStore, type ExecutionStore, ExecutionStoreConflict } from '../src/store/execution.ts';
import { createPostgresExecutionStore } from '../src/store/execution-postgres.ts';
import { createMemoryStore, type MemoryStore } from '../src/store/memory.ts';
import type { AgentState } from '../src/store/types.ts';
import { type AgentMarket, createAgentBuilders } from '../src/venue/phoenix/agent-builders.ts';
import type { ChainTraderState } from '../src/venue/phoenix/chain-trader.ts';
import { createPhoenixInspector } from '../src/venue/phoenix/inspect.ts';
import { type FakeChain, fakeChain, type FakePrivy, fakePrivy, installPhoenixReplay, newKey, phoenixClient, type TestKey } from './helpers/agent.ts';
import type { ReplayHandle } from './helpers/replay.ts';

const CFG = { policyId: 'policy-p', ownerQuorumId: 'quorum-q', signerQuorumId: 'quorum-s' };
const WALLET_SHAPE = { id: 'wallet-1', chainType: 'solana', ownerId: 'quorum-q', policyIds: ['policy-p'], additionalSigners: [{ signerId: 'quorum-s', overridePolicyIds: ['policy-p'] }] };
const STOP = { stopTriggerMicro: 125_000_000n, stopSlippageBps: 500 };

describe('agent executor', () => {
  let replay: ReplayHandle;
  let owner: TestKey;
  let agentKey: TestKey;
  let feeKey: TestKey;
  let feePayer: FeePayer;
  let sol: AgentMarket;
  let store: MemoryStore;
  let journal: ExecutionStore;
  let chain: FakeChain;
  let privy: FakePrivy;
  let trader: { -readonly [K in keyof ChainTraderState]: ChainTraderState[K] } & {
    positions: Map<number, bigint>;
    spotCollateral: Map<number, bigint>;
    occupiedConditionalOrderIndices: number[];
    stops: Map<number, number>;
  };
  let mark = { markPrice: '100', oraclePrice: '100.1', asOf: new Date().toISOString() };
  let killSwitch = false;
  let executor: AgentExecutor;
  let deps: ExecutorDeps;
  const client = phoenixClient();
  const builders = createAgentBuilders(client);
  const inspector = createPhoenixInspector(client);

  before(async () => {
    replay = installPhoenixReplay();
    [owner, agentKey, feeKey] = await Promise.all([newKey(), newKey(), newKey()]);
    feePayer = await loadFeePayer(feeKey.secretJson);
    sol = await builders.market('SOL');
  });
  after(() => replay.restore());

  async function setup(state: AgentState = 'running') {
    store = createMemoryStore();
    journal = createMemoryExecutionStore();
    chain = fakeChain();
    privy = fakePrivy(agentKey, WALLET_SHAPE);
    killSwitch = false;
    mark = { markPrice: '100', oraclePrice: '100.1', asOf: new Date().toISOString() };
    trader = {
      exists: true, traderAddress: 'unused', conditionalOrdersAddress: 'unused', conditionalOrdersExists: false,
      authority: owner.address, positionAuthority: agentKey.address, positions: new Map(), spotCollateral: new Map(), occupiedConditionalOrderIndices: [],
      stops: new Map(),
    };
    const t = new Date().toISOString();
    await store.insertAgent({
      agentId: 'ag1', owner: owner.address, portfolioIndex: 0, subaccountIndex: 0, agentKey: agentKey.address, state, heldReason: null,
      strategyId: 'neutral-carry', market: 'SOL', preset: 'standard', params: {}, depositedMicro: 100_000_000n,
      createdAt: t, startedAt: t, stoppedAt: null, updatedAt: t,
    });
    await journal.insertAgentWallet({ owner: owner.address, walletId: 'wallet-1', address: agentKey.address });
    const signer = createPrivyAgentSigner({ privy, feePayer, inspector, executionStore: journal, agents: store, chain, killSwitch: () => killSwitch, config: CFG });
    deps = {
      store, executionStore: journal, signer, builders, chain, swaps: unavailableSwapSource,
      traders: { read: async () => ({ ...trader, positions: new Map(trader.positions), spotCollateral: new Map(trader.spotCollateral), occupiedConditionalOrderIndices: [...trader.occupiedConditionalOrderIndices], stops: new Map(trader.stops) }) },
      marks: { read: async () => mark },
      feePayer: feePayer.address, computeUnitPrice: 100_000n, killSwitch: () => killSwitch,
      wait: { pollMs: 1, timeoutMs: 15, sleep: async () => {} },
      allowMemoryStore: true,
    };
    executor = createAgentExecutor(deps);
  }
  beforeEach(() => setup());

  /** Puts a stop at `index` for this market (or another asset id). */
  const addStop = (index: number, assetId = sol.assetId) => {
    trader.occupiedConditionalOrderIndices.push(index);
    trader.stops.set(index, assetId);
  };
  const attempts = () => journal.listAttempts({ agentId: 'ag1', statuses: ['prepared', 'refused', 'sending', 'confirmed', 'failed_on_chain', 'expired', 'unknown', 'abandoned'] });

  it('runs a step from build to confirmed: journaled, signed, sent once, settled', async () => {
    const r = await executor.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, ...STOP });
    assert.equal(r.status, 'confirmed');
    assert.equal(chain.sent.length, 1);
    const [a] = await attempts();
    assert.equal(a?.status, 'confirmed');
    assert.equal(a?.purpose, 'entry_order');
    assert.equal(a?.signature, r.status === 'confirmed' ? r.signature : null);
    assert.equal(privy.signCalls[0]?.idempotencyKey, a?.attemptKey);
  });

  it('uses the per-purpose unit price when given (Grid, operator 2026-12-08), and refuses one above the cap', async () => {
    const low = createAgentExecutor({ ...deps, computeUnitPriceFor: () => 2_000n });
    assert.equal((await low.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, ...STOP })).status, 'confirmed');
    const feeLow = BigInt((await attempts())[0]!.feeBoundLamports);
    await setup();
    assert.equal((await executor.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, ...STOP })).status, 'confirmed');
    const feeHigh = BigInt((await attempts())[0]!.feeBoundLamports);
    assert.ok(feeLow < feeHigh, feeLow + ' < ' + feeHigh);
    await setup();
    const capped = createAgentExecutor({ ...deps, computeUnitPriceFor: () => 10n ** 12n });
    assert.deepEqual(await capped.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, ...STOP }), { status: 'refused', reason: 'invalid_step' });
    assert.equal(chain.sent.length, 0);
  });

  it('refuses the memory store without the test seam', () => {
    assert.throws(() => createAgentExecutor({ ...deps, allowMemoryStore: false }), /memory store/);
  });

  it('a failed simulation journals and sends nothing', async () => {
    chain.simulateResult = { ok: false, unitsConsumed: null };
    assert.deepEqual(await executor.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, ...STOP }), { status: 'simulation_failed' });
    assert.equal((await attempts()).length, 0);
    assert.equal(chain.sent.length, 0);
  });

  it('a refused signature marks the attempt refused and sends nothing', async () => {
    privy.mode = 'policy';
    assert.deepEqual(await executor.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, ...STOP }), { status: 'refused', reason: 'sign_policy_rejected' });
    const [a] = await attempts();
    assert.equal(a?.status, 'refused');
    assert.equal(a?.error, 'sign_policy_rejected');
    assert.equal(chain.sent.length, 0);
  });

  it('a send error is still settled by the chain', async () => {
    chain.sendThrows = true;
    assert.equal((await executor.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, ...STOP })).status, 'confirmed');
  });

  it('a timeout stays sending and blocks the next step until the reconciler settles it', async () => {
    let lastSig = '';
    chain.onSend = (sig) => { lastSig = sig; };
    const r = await executor.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, ...STOP });
    assert.equal(r.status, 'reconcile_pending');
    assert.equal((await attempts())[0]?.status, 'sending');
    trader.positions.set(sol.assetId, -2n);
    assert.deepEqual(await executor.runStep('ag1', { kind: 'close_position', slippageBps: 100 }), { status: 'reconcile_pending', signature: null });
    assert.equal(chain.sent.length, 1, 'nothing new is sent while an attempt is unsettled');
    chain.statuses.set(lastSig, { slot: 1_001n, confirmationStatus: 'confirmed', failed: false });
    assert.equal(await executor.reconcile('ag1'), true);
    chain.onSend = (sig) => chain.statuses.set(sig, { slot: 1_002n, confirmationStatus: 'confirmed', failed: false });
    assert.equal((await executor.runStep('ag1', { kind: 'close_position', slippageBps: 100 })).status, 'confirmed');
  });

  it('expires only past the finalized height, and an RPC failure stays unknown', async () => {
    chain.onSend = () => {};
    chain.finalizedHeight = 2_001n; // past the fake blockhash's last valid height (2000)
    assert.equal((await executor.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, ...STOP })).status, 'expired');
    await setup();
    chain.onSend = () => { chain.failReads = true; };
    assert.equal((await executor.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, ...STOP })).status, 'reconcile_pending');
    assert.equal((await attempts())[0]?.status, 'unknown');
  });

  it('a prepared attempt left by a crash becomes abandoned (it was never signed, so never sent)', async () => {
    const t = new Date().toISOString();
    await journal.insertAttempt({
      attemptKey: 'f'.repeat(64), agentId: 'ag1', purpose: 'entry_order', intentId: 'x', step: 'open_short', blockhash: 'b',
      lastValidBlockHeight: '1', feeBoundLamports: '0', signature: null, status: 'prepared', slot: null, error: null, createdAt: t, updatedAt: t,
    });
    assert.equal(await executor.reconcile('ag1'), true);
    assert.equal((await journal.getAttempt('f'.repeat(64)))?.status, 'abandoned');
  });

  it('refuses when the account is no longer delegated to the agent', async () => {
    trader.positionAuthority = owner.address;
    assert.deepEqual(await executor.runStep('ag1', { kind: 'close_position', slippageBps: 100 }), { status: 'refused', reason: 'delegate_missing' });
  });

  it('refuses stale or inconsistent prices', async () => {
    mark = { ...mark, asOf: new Date(Date.now() - 6 * 60_000).toISOString() };
    assert.deepEqual(await executor.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, ...STOP }), { status: 'refused', reason: 'price_unusable' });
    mark = { markPrice: '100', oraclePrice: '103', asOf: new Date().toISOString() };
    assert.deepEqual(await executor.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, ...STOP }), { status: 'refused', reason: 'price_unusable' });
  });

  it('refuses invalid steps: an open on an existing position, a stop below the market, slippage above the cap', async () => {
    assert.deepEqual(await executor.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 301, ...STOP }), { status: 'refused', reason: 'invalid_step' });
    assert.deepEqual(await executor.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, stopTriggerMicro: 99_000_000n, stopSlippageBps: 500 }), { status: 'refused', reason: 'invalid_step' });
    trader.positions.set(sol.assetId, -2n);
    assert.deepEqual(await executor.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, ...STOP }), { status: 'refused', reason: 'position_exists' });
    assert.deepEqual(await executor.runStep('ag1', { kind: 'reduce_short', lots: 3n, slippageBps: 100 }), { status: 'refused', reason: 'invalid_step' });
  });

  it('kill switch: refuses an entry early, still closes the position', async () => {
    killSwitch = true;
    assert.deepEqual(await executor.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, ...STOP }), { status: 'refused', reason: 'kill_switch' });
    trader.positions.set(sol.assetId, -2n);
    assert.equal((await executor.runStep('ag1', { kind: 'close_position', slippageBps: 100 })).status, 'confirmed');
  });

  it('skips a close with no position, and refuses swaps while no swap source exists', async () => {
    assert.deepEqual(await executor.runStep('ag1', { kind: 'close_position', slippageBps: 100 }), { status: 'skipped', reason: 'nothing_to_do' });
    assert.deepEqual(await executor.runStep('ag1', { kind: 'swap', direction: 'buy', amountInAtoms: 1_000_000n }), { status: 'refused', reason: 'swap_unavailable' });
  });

  it('increase_short needs a stop in this market; place_stop and cancel_orders run (audit D6)', async () => {
    trader.positions.set(sol.assetId, -2n);
    assert.deepEqual(await executor.runStep('ag1', { kind: 'increase_short', lots: 1n, slippageBps: 100 }), { status: 'refused', reason: 'stop_missing' });
    addStop(3, sol.assetId + 1);
    assert.deepEqual(await executor.runStep('ag1', { kind: 'increase_short', lots: 1n, slippageBps: 100 }), { status: 'refused', reason: 'stop_missing' }, "another market's stop does not count");
    assert.equal((await executor.runStep('ag1', { kind: 'place_stop', ...STOP })).status, 'confirmed');
    addStop(1);
    assert.equal((await executor.runStep('ag1', { kind: 'increase_short', lots: 1n, slippageBps: 100 })).status, 'confirmed');
    assert.equal((await executor.runStep('ag1', { kind: 'cancel_orders' })).status, 'confirmed');
  });

  it("cancel_stops cancels only this market's stops (audit D3)", async () => {
    addStop(2, sol.assetId + 1);
    assert.deepEqual(await executor.runStep('ag1', { kind: 'cancel_stops' }), { status: 'skipped', reason: 'nothing_to_do' });
    addStop(1);
    assert.equal((await executor.runStep('ag1', { kind: 'cancel_stops' })).status, 'confirmed');
  });

  it('refuses a stop trigger more than +100 % above the mark (proposed cap)', async () => {
    assert.deepEqual(await executor.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, stopTriggerMicro: 200_000_001n, stopSlippageBps: 500 }), { status: 'refused', reason: 'invalid_step' });
  });

  it('reports busy when another process holds an open attempt for the agent (audit C2)', async () => {
    const racing = { ...journal, insertAttempt: async () => { throw new ExecutionStoreConflict('agent has an open attempt'); } };
    const ex = createAgentExecutor({ ...deps, executionStore: racing });
    assert.deepEqual(await ex.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, ...STOP }), { status: 'refused', reason: 'busy' });
    assert.equal(chain.sent.length, 0);
  });

  it('runs one step per agent at a time in the process', async () => {
    const events: string[] = [];
    const slowSigner = { ...deps.signer, signAgentTransaction: async (req: Parameters<typeof deps.signer.signAgentTransaction>[0]) => {
      events.push('sign-start');
      await new Promise((r) => setTimeout(r, 5));
      const out = await deps.signer.signAgentTransaction(req);
      events.push('sign-end');
      return out;
    } };
    const ex = createAgentExecutor({ ...deps, signer: slowSigner });
    trader.positions.set(sol.assetId, -2n);
    const [a, b] = await Promise.all([
      ex.runStep('ag1', { kind: 'reduce_short', lots: 1n, slippageBps: 100 }),
      ex.runStep('ag1', { kind: 'reduce_short', lots: 2n, slippageBps: 100 }),
    ]);
    assert.equal(a.status, 'confirmed');
    assert.equal(b.status, 'confirmed');
    assert.deepEqual(events, ['sign-start', 'sign-end', 'sign-start', 'sign-end']);
  });

  it('sends nothing when another process abandoned the attempt before the send (audit NEW-2)', async () => {
    const racing: ExecutionStore = {
      ...journal,
      updateAttempt: async (key, expected, patch) => {
        if (patch.status === 'sending') throw new ExecutionStoreConflict('attempt status changed');
        return journal.updateAttempt(key, expected, patch);
      },
    };
    const ex = createAgentExecutor({ ...deps, executionStore: racing });
    assert.deepEqual(await ex.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, ...STOP }), { status: 'refused', reason: 'busy' });
    assert.equal(chain.sent.length, 0);
  });

  it('a hung status lookup cannot hold the lock; a hung signer is refused and its signature never sent (audit C5)', async () => {
    const hang = new Promise<never>(() => {});
    const ex = createAgentExecutor({ ...deps, timeouts: { rpcMs: 20, signerMs: 20 }, chain: { ...chain, signatureStatus: () => hang } });
    assert.equal((await ex.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, ...STOP })).status, 'reconcile_pending');
    assert.equal((await attempts())[0]?.status, 'unknown');
    await setup();
    const slow = createAgentExecutor({ ...deps, timeouts: { rpcMs: 20, signerMs: 20 }, signer: { ...deps.signer, signAgentTransaction: () => hang } });
    assert.deepEqual(await slow.runStep('ag1', { kind: 'open_short', lots: 2n, slippageBps: 100, ...STOP }), { status: 'refused', reason: 'signer_timeout' });
    assert.equal((await attempts())[0]?.status, 'refused');
    assert.equal(chain.sent.length, 0);
    const stuck = createAgentExecutor({ ...deps, timeouts: { rpcMs: 20 }, traders: { read: () => hang } });
    const f = await stuck.flatten('ag1', { restingOrders: false, slippageBps: 100 });
    assert.deepEqual(f, { done: false, open: { position: true, spot: true, stops: true }, stoppedAt: null, outcome: { status: 'refused', reason: 'busy' } });
  });

  describe('flatten', () => {
    it('closes the short, then cancels the stops, and reports done', async () => {
      trader.positions.set(sol.assetId, -2n);
      addStop(1);
      trader.conditionalOrdersExists = true;
      chain.onSend = (sig) => {
        chain.statuses.set(sig, { slot: 1_000n, confirmationStatus: 'confirmed', failed: false });
        if (trader.positions.size > 0) trader.positions.clear();
        else {
          trader.occupiedConditionalOrderIndices = [];
          trader.stops.clear();
        }
      };
      const r = await executor.flatten('ag1', { restingOrders: false, slippageBps: 100 });
      assert.deepEqual(r, { done: true, open: { position: false, spot: false, stops: false }, stoppedAt: null, outcome: null });
      assert.equal(chain.sent.length, 2);
    });

    it('stops at the first step that does not confirm and names what is open (audit N8)', async () => {
      trader.positions.set(sol.assetId, -2n);
      addStop(1);
      chain.onSend = (sig) => chain.statuses.set(sig, { slot: 1_000n, confirmationStatus: 'confirmed', failed: true });
      const r = await executor.flatten('ag1', { restingOrders: false, slippageBps: 100 });
      assert.equal(r.done, false);
      assert.equal(r.stoppedAt, 'close_position');
      assert.deepEqual(r.open, { position: true, spot: false, stops: true });
      assert.equal(r.outcome?.status, 'failed_on_chain');
    });

    it('keeps the hedge: with spot held and no swap source, it closes nothing', async () => {
      trader.positions.set(sol.assetId, -2n);
      trader.spotCollateral.set(1, 20_000_000n);
      const r = await executor.flatten('ag1', { restingOrders: false, slippageBps: 100 });
      assert.equal(r.done, false);
      assert.equal(r.stoppedAt, 'swap');
      assert.deepEqual(r.outcome, { status: 'refused', reason: 'swap_unavailable' });
      assert.equal(chain.sent.length, 0);
    });

    it('keeps the hedge even when a swap source claims to be available (audit D2)', async () => {
      trader.positions.set(sol.assetId, -2n);
      trader.spotCollateral.set(1, 20_000_000n);
      const ex = createAgentExecutor({ ...deps, swaps: { ...unavailableSwapSource, available: true } });
      const r = await ex.flatten('ag1', { restingOrders: false, slippageBps: 100 });
      assert.equal(r.stoppedAt, 'swap');
      assert.equal(chain.sent.length, 0);
    });

    it('keeps the stops when a confirmed close left the position open (audit D1)', async () => {
      trader.positions.set(sol.assetId, -2n);
      addStop(1);
      const r = await executor.flatten('ag1', { restingOrders: false, slippageBps: 100 });
      assert.equal(r.done, false);
      assert.equal(r.stoppedAt, 'close_position');
      assert.deepEqual(r.open, { position: true, spot: false, stops: true });
      assert.equal(chain.sent.length, 1, 'no stop cancel was sent');
    });
  });
});

const pgUrl = process.env.TEST_DATABASE_URL;
describe('agent executor on the Postgres journal', { skip: pgUrl ? false : 'set TEST_DATABASE_URL to a disposable database to run it' }, () => {
  let replay: ReplayHandle;
  let pool: pg.Pool;
  before(() => {
    replay = installPhoenixReplay();
    pool = new pg.Pool({ connectionString: pgUrl, max: 2 });
  });
  after(async () => {
    replay.restore();
    await pool.end();
  });

  it('runs a step to confirmed, then settles a timed-out one through the reconciler', async () => {
    const [owner, agentKey, feeKey] = await Promise.all([newKey(), newKey(), newKey()]);
    const feePayer = await loadFeePayer(feeKey.secretJson);
    const client = phoenixClient();
    const builders = createAgentBuilders(client);
    const sol = await builders.market('SOL');
    const store = createMemoryStore();
    const journal = await createPostgresExecutionStore(pool);
    const chain = fakeChain();
    const privy = fakePrivy(agentKey, WALLET_SHAPE);
    const agentId = `ag-pg-${process.pid}-${Date.now()}`;
    const t = new Date().toISOString();
    await store.insertAgent({
      agentId, owner: owner.address, portfolioIndex: 0, subaccountIndex: 0, agentKey: agentKey.address, state: 'running', heldReason: null,
      strategyId: 'neutral-carry', market: 'SOL', preset: 'standard', params: {}, depositedMicro: 100_000_000n, createdAt: t, startedAt: t, stoppedAt: null, updatedAt: t,
    });
    await journal.insertAgentWallet({ owner: owner.address, walletId: `wallet-${agentId}`, address: agentKey.address });
    privy.wallet = { ...privy.wallet, id: `wallet-${agentId}` };
    const signer = createPrivyAgentSigner({ privy, feePayer, inspector: createPhoenixInspector(client), executionStore: journal, agents: store, chain, killSwitch: () => false, config: CFG });
    const positions = new Map<number, bigint>();
    const ex = createAgentExecutor({
      store, executionStore: journal, signer, builders, chain, swaps: unavailableSwapSource,
      traders: { read: async () => ({ exists: true, traderAddress: 'x', conditionalOrdersAddress: 'x', conditionalOrdersExists: false, authority: owner.address, positionAuthority: agentKey.address, positions: new Map(positions), spotCollateral: new Map(), occupiedConditionalOrderIndices: [], stops: new Map() }) },
      marks: { read: async () => ({ markPrice: '100', oraclePrice: '100.1', asOf: new Date().toISOString() }) },
      feePayer: feePayer.address, computeUnitPrice: 100_000n, killSwitch: () => false,
      wait: { pollMs: 1, timeoutMs: 15, sleep: async () => {} }, allowMemoryStore: true,
    });
    assert.equal((await ex.runStep(agentId, { kind: 'open_short', lots: 2n, slippageBps: 100, ...STOP })).status, 'confirmed');
    positions.set(sol.assetId, -2n);
    let sig = '';
    chain.onSend = (s) => { sig = s; };
    assert.equal((await ex.runStep(agentId, { kind: 'close_position', slippageBps: 100 })).status, 'reconcile_pending');
    assert.deepEqual(await ex.runStep(agentId, { kind: 'close_position', slippageBps: 100 }), { status: 'reconcile_pending', signature: null });
    chain.statuses.set(sig, { slot: 1_005n, confirmationStatus: 'confirmed', failed: false });
    assert.equal(await ex.reconcile(agentId), true);
    assert.equal(await journal.maxSettledSlot(agentId), 1_005n);
  });
});
