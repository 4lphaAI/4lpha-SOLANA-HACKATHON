// The executor's optional send fence (docs/specs/deploy-builder.md v0.7 section 6), offline: the real builders,
// inspector and signer (fake Privy), a fake chain, the memory stores and the memory owner-operation store.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createAgentExecutor, type AgentExecutor, type BeginSend, type ExecutorDeps } from '../src/executor/executor.ts';
import { unavailableSwapSource } from '../src/executor/swap.ts';
import { loadFeePayer, type FeePayer } from '../src/signer/privy/fee-payer.ts';
import { createPrivyAgentSigner } from '../src/signer/privy/signer.ts';
import { createMemoryExecutionStore, type ExecutionStore } from '../src/store/execution.ts';
import { createMemoryStore, type MemoryStore } from '../src/store/memory.ts';
import { createMemoryOwnerOps, sendFence, type OwnerOpsStore } from '../src/store/owner-ops.ts';
import type { AgentRecord, AgentState } from '../src/store/types.ts';
import { requestPause, requestResume } from '../src/workers/control.ts';
import { createAgentBuilders } from '../src/venue/phoenix/agent-builders.ts';
import type { ChainTraderState } from '../src/venue/phoenix/chain-trader.ts';
import { createPhoenixInspector } from '../src/venue/phoenix/inspect.ts';
import { type FakeChain, fakeChain, fakePrivy, installPhoenixReplay, newKey, phoenixClient, type TestKey } from './helpers/agent.ts';
import type { ReplayHandle } from './helpers/replay.ts';

const CFG = { policyId: 'policy-p', ownerQuorumId: 'quorum-q', signerQuorumId: 'quorum-s' };
const WALLET_SHAPE = { id: 'wallet-1', chainType: 'solana', ownerId: 'quorum-q', policyIds: ['policy-p'], additionalSigners: [{ signerId: 'quorum-s', overridePolicyIds: ['policy-p'] }] };
const OPEN = { kind: 'open_short', lots: 2n, slippageBps: 100, stopTriggerMicro: 125_000_000n, stopSlippageBps: 500 } as const;

describe('executor send fence', () => {
  let replay: ReplayHandle;
  let owner: TestKey;
  let agentKey: TestKey;
  let feePayer: FeePayer;
  let store: MemoryStore;
  let journal: ExecutionStore;
  let ops: OwnerOpsStore;
  let chain: FakeChain;
  let deps: ExecutorDeps;
  const client = phoenixClient();
  const builders = createAgentBuilders(client);
  const inspector = createPhoenixInspector(client);

  before(async () => {
    replay = installPhoenixReplay();
    [owner, agentKey] = await Promise.all([newKey(), newKey()]);
    feePayer = await loadFeePayer((await newKey()).secretJson);
  });
  after(() => replay.restore());

  const agentRow = (over: Partial<AgentRecord> = {}): AgentRecord => {
    const t = new Date().toISOString();
    return { agentId: 'ag1', owner: owner.address, portfolioIndex: 0, subaccountIndex: 0, agentKey: agentKey.address, state: 'running',
      heldReason: null, strategyId: 'neutral-carry', market: 'SOL', preset: 'standard', params: {}, depositedMicro: 100_000_000n,
      createdAt: t, startedAt: t, stoppedAt: null, updatedAt: t, generation: 1, ...over };
  };

  async function setup(state: AgentState = 'running') {
    store = createMemoryStore();
    journal = createMemoryExecutionStore();
    ops = createMemoryOwnerOps(store, journal);
    chain = fakeChain();
    await store.insertAgent(agentRow({ state }));
    await journal.insertAgentWallet({ owner: owner.address, walletId: 'wallet-1', address: agentKey.address });
    const trader: ChainTraderState = {
      exists: true, traderAddress: 'unused', conditionalOrdersAddress: 'unused', conditionalOrdersExists: false,
      authority: owner.address, positionAuthority: agentKey.address, positions: new Map(), spotCollateral: new Map(),
      occupiedConditionalOrderIndices: [], stops: new Map(),
    };
    const signer = createPrivyAgentSigner({ privy: fakePrivy(agentKey, WALLET_SHAPE), feePayer, inspector, executionStore: journal,
      agents: store, chain, killSwitch: () => false, config: CFG });
    deps = {
      store, executionStore: journal, signer, builders, chain, swaps: unavailableSwapSource,
      traders: { read: async () => trader },
      marks: { read: async () => ({ markPrice: '100', oraclePrice: '100.1', asOf: new Date().toISOString() }) },
      feePayer: feePayer.address, computeUnitPrice: 100_000n, killSwitch: () => false,
      wait: { pollMs: 1, timeoutMs: 15, sleep: async () => {} },
      allowMemoryStore: true,
    };
  }
  beforeEach(() => setup());

  const attempts = () => journal.listAttempts({ agentId: 'ag1', statuses: ['prepared', 'refused', 'sending', 'confirmed', 'failed_on_chain', 'expired', 'unknown', 'abandoned'] });
  const withFence = (fence: BeginSend): AgentExecutor => createAgentExecutor({ ...deps, beginSend: fence });

  it('without the dependency the journal transition is unchanged', async () => {
    const r = await createAgentExecutor(deps).runStep('ag1', OPEN);
    assert.equal(r.status, 'confirmed');
    assert.equal(chain.sent.length, 1);
  });

  it('an allowed fence journals sending and the signature before the broadcast', async () => {
    const send = chain.send.bind(chain);
    let atSend: { status: string; signature: string | null } | undefined;
    chain.send = async wire => {
      const [row] = await attempts();
      atSend = row ? { status: row.status, signature: row.signature } : undefined;
      return send(wire);
    };
    const calls: Parameters<BeginSend>[0][] = [];
    const r = await withFence(async input => { calls.push(input); return ops.beginSend(input); }).runStep('ag1', OPEN);
    assert.equal(r.status, 'confirmed');
    assert.equal(chain.sent.length, 1);
    assert.equal(atSend?.status, 'sending');
    assert.equal(atSend?.signature, r.status === 'confirmed' ? r.signature : null);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.decidedRevision, 0);
    assert.equal(calls[0]?.purpose, 'entry_order');
  });

  it('a pause committed before sending discards the signed risk-adding step: nothing is broadcast', async () => {
    const r = await withFence(async input => {
      await requestPause(store, 'ag1'); // the owner's control wins the race
      return ops.beginSend(input);
    }).runStep('ag1', OPEN);
    assert.deepEqual(r, { status: 'refused', reason: 'fence_not_running' });
    assert.equal(chain.sent.length, 0);
    const [row] = await attempts();
    assert.equal(row?.status, 'abandoned');
    assert.equal(row?.error, 'fence_not_running');
  });

  it('a control that changed the revision and came back still discards the step', async () => {
    const r = await withFence(async input => {
      await requestPause(store, 'ag1');
      await requestResume(store, 'ag1');
      return ops.beginSend(input);
    }).runStep('ag1', OPEN);
    assert.deepEqual(r, { status: 'refused', reason: 'fence_revision_changed' });
    assert.equal(chain.sent.length, 0);
  });

  it('a protective purpose still sends while the agent is stopping', async () => {
    await setup('stopping');
    const r = await withFence(input => ops.beginSend(input)).runStep('ag1', { kind: 'cancel_orders' });
    assert.equal(r.status, 'confirmed');
    assert.equal(chain.sent.length, 1);
  });

  it('a superseded generation never sends, whatever the purpose', async () => {
    await store.insertAgent(agentRow({ agentId: 'ag2', generation: 2, state: 'stopped', stoppedAt: new Date().toISOString() }));
    const r = await withFence(input => ops.beginSend(input)).runStep('ag1', { kind: 'cancel_orders' });
    assert.deepEqual(r, { status: 'refused', reason: 'fence_superseded' });
    assert.equal(chain.sent.length, 0);
  });

  it('a fence that times out sends nothing and leaves the row for the reconciler', async () => {
    const r = await createAgentExecutor({ ...deps, timeouts: { rpcMs: 20 }, beginSend: () => new Promise(() => {}) }).runStep('ag1', OPEN);
    assert.deepEqual(r, { status: 'refused', reason: 'busy' });
    assert.equal(chain.sent.length, 0);
    assert.equal((await attempts())[0]?.status, 'prepared');
  });

  it('sendFence blocks grid_place unless running at the decided revision, and allows protection until stopped', () => {
    const row = agentRow({ strategyId: 'grid', controlRevision: 3 });
    assert.deepEqual(sendFence(row, 1, 'grid_place', 3), { ok: true });
    assert.deepEqual(sendFence(row, 1, 'grid_place', 2), { ok: false, reason: 'revision_changed' });
    assert.deepEqual(sendFence({ ...row, state: 'paused' }, 1, 'grid_place', 3), { ok: false, reason: 'not_running' });
    assert.deepEqual(sendFence({ ...row, state: 'paused' }, 1, 'grid_stop', 0), { ok: true });
    assert.deepEqual(sendFence({ ...row, state: 'stopped' }, 1, 'grid_stop', 3), { ok: false, reason: 'stopped' });
    assert.deepEqual(sendFence(row, 2, 'cancel', 3), { ok: false, reason: 'superseded' });
  });
});
