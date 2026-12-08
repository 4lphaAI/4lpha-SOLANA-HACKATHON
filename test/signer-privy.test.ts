// The agent signer (docs/specs/signer-privy.md v0.3), offline: real ed25519 keys generated per run, a fake Privy
// that signs with the test agent key, the real Phoenix inspector on the recorded snapshot, a fake chain.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  address, appendTransactionMessageInstructions, compileTransaction, compressTransactionMessageUsingAddressLookupTables, createTransactionMessage,
  getBase58Encoder, getPublicKeyFromAddress, getTransactionDecoder, type Instruction, pipe, setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash, type SignatureBytes, verifySignature,
} from '@solana/kit';
import { compileV0Message, computeBudgetInstructions, messageHashHex } from '../src/chain/transactions.ts';
import { loadFeePayer, type FeePayer, FeePayerConfigError } from '../src/signer/privy/fee-payer.ts';
import { classifyPrivyError } from '../src/signer/privy/privy-client.ts';
import { createPrivyAgentSigner } from '../src/signer/privy/signer.ts';
import { type AgentIntent, type AgentSigner, type AgentSignRequest, type AgentTxPurpose, SignRefusedError } from '../src/signer/privy/types.ts';
import { orderCommitment } from '../src/store/grid-execution.ts';
import { createMemoryExecutionStore, type ExecutionStore } from '../src/store/execution.ts';
import { createMemoryStore, type MemoryStore } from '../src/store/memory.ts';
import type { AgentState } from '../src/store/types.ts';
import { type AgentMarket, createAgentBuilders } from '../src/venue/phoenix/agent-builders.ts';
import { createPhoenixInspector } from '../src/venue/phoenix/inspect.ts';
import { type FakeChain, fakeChain, type FakePrivy, fakePrivy, installPhoenixReplay, newKey, phoenixClient, type TestKey } from './helpers/agent.ts';
import type { ReplayHandle } from './helpers/replay.ts';

const CFG = { policyId: 'policy-p', ownerQuorumId: 'quorum-q', signerQuorumId: 'quorum-s' };
const WALLET_SHAPE = { id: 'wallet-1', chainType: 'solana', ownerId: 'quorum-q', policyIds: ['policy-p'], additionalSigners: [{ signerId: 'quorum-s', overridePolicyIds: ['policy-p'] }] };

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof SignRefusedError) return err.reason;
    throw err;
  }
  return 'accepted';
}

describe('Privy agent signer', () => {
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
  let killSwitch = false;
  let signer: AgentSigner;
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

  async function freshSigner(state: AgentState = 'running', budgets: { perAgent?: bigint; total?: bigint } = {}, strategyId: 'grid' | 'neutral-carry' | 'regime' = 'neutral-carry') {
    store = createMemoryStore();
    journal = createMemoryExecutionStore();
    chain = fakeChain();
    privy = fakePrivy(agentKey, WALLET_SHAPE);
    killSwitch = false;
    const t = new Date().toISOString();
    await store.insertAgent({
      agentId: 'ag1', owner: owner.address, portfolioIndex: 0, subaccountIndex: 0, agentKey: agentKey.address, state, heldReason: null,
      strategyId, market: 'SOL', preset: 'standard', params: {}, depositedMicro: 100_000_000n,
      createdAt: t, startedAt: t, stoppedAt: null, updatedAt: t,
    });
    await journal.insertAgentWallet({ owner: owner.address, walletId: 'wallet-1', address: agentKey.address });
    signer = createPrivyAgentSigner({
      privy, feePayer, inspector, executionStore: journal, agents: store, chain, killSwitch: () => killSwitch,
      gridPlan: async () => ({ slots: [{ k: 0, priceTicks: 100n, startSide: 'buy' }], lotsPerLevel: 1n,
        maxLongLots: 1n, maxShortLots: 1n, stopUpperTicks: 200n, stopLowerTicks: 50n }),
      config: { ...CFG, ...(budgets.perAgent !== undefined ? { feeBudgetPerAgentLamports: budgets.perAgent } : {}), ...(budgets.total !== undefined ? { feeBudgetTotalLamports: budgets.total } : {}) },
    });
  }
  beforeEach(() => freshSigner());

  const ticks = (usd: number, side: 'buy' | 'sell') => builders.priceToTicks(sol, BigInt(Math.round(usd * 1_000_000)), side);
  const parties = () => ({ owner: owner.address, agent: agentKey.address });
  const wallet = () => ({ owner: owner.address, walletId: 'wallet-1', address: agentKey.address });

  async function entry(): Promise<{ ixs: Instruction[]; intent: AgentIntent }> {
    return {
      ixs: [
        await builders.marketOrder({ ...parties(), symbol: 'SOL', side: 'sell', lots: 3n, limitTicks: ticks(99, 'sell'), reduceOnly: false }),
        await builders.positionStop({ ...parties(), feePayer: feePayer.address, symbol: 'SOL', positionSide: 'short', triggerTicks: ticks(125, 'buy'), executionTicks: ticks(131, 'buy') }),
      ],
      intent: {
        intentId: 'i-entry', market: 'SOL', maxBaseLots: 3n, reduceOnly: false, order: { side: 'sell', worstPriceTicks: ticks(99, 'sell') },
        stop: { tradeSide: 'buy', triggerTicks: ticks(125, 'buy'), executionTicks: ticks(131, 'buy') },
      },
    };
  }
  async function exit(): Promise<{ ixs: Instruction[]; intent: AgentIntent }> {
    return {
      ixs: [await builders.marketOrder({ ...parties(), symbol: 'SOL', side: 'buy', lots: 3n, limitTicks: ticks(101, 'buy'), reduceOnly: true })],
      intent: { intentId: 'i-exit', market: 'SOL', maxBaseLots: 3n, reduceOnly: true, order: { side: 'buy', worstPriceTicks: ticks(101, 'buy') }, stop: null },
    };
  }

  /** Compiles with the chain's blockhash and journals the attempt, as the executor does. */
  async function prepared(
    purpose: AgentTxPurpose,
    built: { ixs: Instruction[]; intent: AgentIntent },
    opts: { journal?: boolean; payer?: string; feeBound?: string; messageBytes?: Uint8Array } = {},
  ): Promise<AgentSignRequest> {
    const lifetime = await chain.latestBlockhash();
    const messageBytes = opts.messageBytes ?? compileV0Message(opts.payer ?? feePayer.address, [...computeBudgetInstructions(150_000, 100_000n), ...built.ixs], lifetime).messageBytes;
    const msg = { messageBytes };
    const attemptKey = messageHashHex(msg.messageBytes);
    if (opts.journal !== false) {
      // One open attempt per agent: settle the previous one first, as the executor's reconcile does.
      for (const a of await journal.listAttempts({ agentId: 'ag1', statuses: ['prepared'] })) await journal.updateAttempt(a.attemptKey, 'prepared', { status: 'abandoned' });
      const t = new Date().toISOString();
      await journal.insertAttempt({
        attemptKey, agentId: 'ag1', purpose, intentId: built.intent.intentId, step: 'test', blockhash: lifetime.blockhash,
        lastValidBlockHeight: lifetime.lastValidBlockHeight.toString(), feeBoundLamports: opts.feeBound ?? '25000', signature: null, status: 'prepared',
        slot: null, error: null, createdAt: t, updatedAt: t,
        ...(built.intent.gridOrders ? { gridCheckpoint: JSON.stringify({ orderCommitments: built.intent.gridOrders.map(orderCommitment), knownOrders: [] }) } : {}),
      });
    }
    return { agentId: 'ag1', wallet: wallet(), purpose, intent: built.intent, message: msg.messageBytes, attemptKey };
  }

  it('signs: Privy through S with the attempt key, the answer verified, the fee payer on the local bytes', async () => {
    const req = await prepared('entry_order', await entry());
    const signed = await signer.signAgentTransaction(req);
    assert.deepEqual(privy.signCalls, [{ walletId: 'wallet-1', idempotencyKey: req.attemptKey }]);
    const tx = getTransactionDecoder().decode(signed.wire);
    assert.ok(Buffer.from(tx.messageBytes).equals(Buffer.from(req.message)));
    for (const k of [feePayer.address, agentKey.address]) {
      const sig = tx.signatures[address(k)] as SignatureBytes;
      assert.ok(await verifySignature(await getPublicKeyFromAddress(address(k)), sig, req.message), `${k} signature`);
    }
    assert.ok(Buffer.from(getBase58Encoder().encode(signed.signature)).equals(Buffer.from(tx.signatures[address(feePayer.address)] as SignatureBytes)));
  });

  it('refuses an attempt key that is not the message hash, and an attempt that was not journaled first', async () => {
    const req = await prepared('entry_order', await entry());
    assert.equal(await refusal(signer.signAgentTransaction({ ...req, attemptKey: 'ab'.repeat(32) })), 'attempt_key_mismatch');
    const unjournaled = await prepared('exit_order', await exit(), { journal: false });
    assert.equal(await refusal(signer.signAgentTransaction(unjournaled)), 'attempt_not_recorded');
    assert.equal(await refusal(signer.signAgentTransaction({ ...req, purpose: 'increase_order' })), 'attempt_not_recorded');
    assert.equal(privy.signCalls.length, 0);
  });

  it('refuses a wallet that is not the owner\'s stored agent wallet', async () => {
    const req = await prepared('entry_order', await entry());
    assert.equal(await refusal(signer.signAgentTransaction({ ...req, wallet: { ...wallet(), walletId: 'wallet-2' } })), 'wallet_mismatch');
  });

  it('kill switch: refuses an entry, still signs a reduce-only exit (ruled 2026-12-03)', async () => {
    killSwitch = true;
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('entry_order', await entry()))), 'kill_switch');
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('exit_order', await exit()))), 'accepted');
  });

  it('a paused agent cannot add risk but can be flattened; a stopped agent signs nothing', async () => {
    await freshSigner('paused');
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('entry_order', await entry()))), 'agent_not_active');
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('exit_order', await exit()))), 'accepted');
    await freshSigner('stopped');
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('exit_order', await exit()))), 'agent_not_active');
  });

  it('refuses a stale blockhash and a message whose fee payer is not the 4lpha fee payer', async () => {
    chain.blockhashValid = false;
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('exit_order', await exit()))), 'stale_blockhash');
    chain.blockhashValid = true;
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('exit_order', await exit(), { payer: owner.address }))), 'signer_set');
  });

  it('maps Privy policy denials and outages, and refuses an answer with other bytes or a bad signature', async () => {
    privy.mode = 'policy';
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('exit_order', await exit()))), 'policy_rejected');
    await freshSigner();
    privy.mode = 'down';
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('exit_order', await exit()))), 'privy_unavailable');
    await freshSigner();
    privy.mode = 'other_bytes';
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('exit_order', await exit()))), 'response_mismatch');
    await freshSigner();
    privy.mode = 'bad_signature';
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('exit_order', await exit()))), 'response_mismatch');
  });

  it('fee budget blocks risk-adding purposes only', async () => {
    await freshSigner('running', { perAgent: 1_000n });
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('entry_order', await entry()))), 'fee_budget');
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('exit_order', await exit()))), 'accepted');
  });

  it('runs the inspector: an exit that is not reduce-only is refused before Privy is asked', async () => {
    const e = await exit();
    const plain = await builders.marketOrder({ ...parties(), symbol: 'SOL', side: 'buy', lots: 3n, limitTicks: ticks(101, 'buy'), reduceOnly: false });
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('exit_order', { ixs: [plain], intent: e.intent }))), 'not_reduce_only');
    assert.equal(privy.signCalls.length, 0);
  });

  it('refuses an intent for another market than the agent\'s (audit B1)', async () => {
    const e = await exit();
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('exit_order', { ixs: e.ixs, intent: { ...e.intent, market: 'BTC' } }))), 'market_mismatch');
  });

  it('refuses swap purposes while swaps are disabled (audit A6)', async () => {
    const e = await exit();
    const swap = { ...e.intent, reduceOnly: false, order: null, swap: { direction: 'buy' as const, amountInAtoms: 1n, minOutAtoms: 1n } };
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('swap_in', { ixs: e.ixs, intent: swap }))), 'swap_disabled');
  });

  it('refuses a journaled fee bound below the message\'s own bound (audit B2)', async () => {
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('exit_order', await exit(), { feeBound: '1' }))), 'fee_bound_mismatch');
  });

  for (const purpose of ['entry_order', 'grid_place', 'grid_stop'] as const) it('refuses cross-strategy purpose ' + purpose, async () => {
    await freshSigner('running', {}, purpose === 'entry_order' ? 'grid' : 'neutral-carry');
    assert.equal(await refusal(signer.signAgentTransaction(await prepared(purpose, await entry()))), 'grid_mismatch');
    assert.equal(privy.signCalls.length, 0);
  });

  // Smart Switch (docs/specs/regime-switch-worker.md section 5): only its grid leg's runtime presents the row as Grid.
  for (const purpose of ['grid_place', 'grid_stop'] as const) it('refuses ' + purpose + ' for a raw Smart Switch row', async () => {
    await freshSigner('running', {}, 'regime');
    assert.equal(await refusal(signer.signAgentTransaction(await prepared(purpose, await entry()))), 'grid_mismatch');
    assert.equal(privy.signCalls.length, 0);
  });

  for (const purpose of ['grid_stop', 'grid_place'] as const) it('refuses lookup tables for ' + purpose, async () => {
    await freshSigner('running', {}, 'grid');
    const order = { slot: 0, priceTicks: 100n, lots: 1n, side: 'buy' as const, clientOrderId: 1n, lastValidSlot: 1002n };
    const ixs = [purpose === 'grid_stop' ? await builders.cancelAllOrders({ ...parties(), symbol: 'SOL' }) :
      await builders.postOnly({ ...parties(), symbol: 'SOL', order })];
    const lifetime = await chain.latestBlockhash();
    const tx = compileTransaction(compressTransactionMessageUsingAddressLookupTables(pipe(createTransactionMessage({ version: 0 }),
      m => setTransactionMessageFeePayer(address(feePayer.address), m),
      m => setTransactionMessageLifetimeUsingBlockhash({ blockhash: lifetime.blockhash as never, lastValidBlockHeight: lifetime.lastValidBlockHeight }, m),
      m => appendTransactionMessageInstructions(ixs, m)), { [address(owner.address)]: [address(sol.orderbook)] }));
    const intent: AgentIntent = { intentId: 'alt', market: 'SOL', maxBaseLots: purpose === 'grid_stop' ? 0n : 1n,
      reduceOnly: purpose === 'grid_stop', stop: null, order: null, ...(purpose === 'grid_place' ? { gridOrders: [order] } : {}) };
    const req = await prepared(purpose, { intent, ixs }, { messageBytes: new Uint8Array(tx.messageBytes) });
    assert.equal(await refusal(signer.signAgentTransaction({ ...req, gridState: { owner: owner.address, delegate: agentKey.address,
      market: 'SOL', readAtMs: Date.now(), markMicro: 100n, oracleMicro: 100n, asOfMs: Date.now(), observedSlot: 1000n,
      positions: [], orders: [], stops: [], bestAskTicks: 104n, bestBidTicks: 99n } })), 'lookup_table_not_allowed');
    assert.equal(privy.signCalls.length, 0);
  });

  it('refuses lookup tables outside swaps, garbage bytes, and an extra required signer', async () => {
    const e = await exit();
    const lifetime = await chain.latestBlockhash();
    const table = 'AddressLookupTab1e1111111111111111111111111';
    const withAlt = compileTransaction(compressTransactionMessageUsingAddressLookupTables(pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(address(feePayer.address), m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: lifetime.blockhash as never, lastValidBlockHeight: lifetime.lastValidBlockHeight }, m),
      (m) => appendTransactionMessageInstructions(e.ixs, m),
    ), { [address(table)]: [address(sol.orderbook)] }));
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('exit_order', e, { messageBytes: new Uint8Array(withAlt.messageBytes) }))), 'lookup_table_not_allowed');
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('exit_order', e, { messageBytes: new Uint8Array([1, 2, 3]) }))), 'message_invalid');
    const extra: Instruction = { ...(e.ixs[0] as Instruction), accounts: [...((e.ixs[0] as Instruction).accounts ?? []), { address: address(owner.address), role: 3 }] };
    assert.equal(await refusal(signer.signAgentTransaction(await prepared('exit_order', { ixs: [extra], intent: e.intent }))), 'signer_set');
  });

  it('classifies Privy errors: only HTTP 400 naming policy_violation is a policy denial, and no Privy text is kept', () => {
    const denial = classifyPrivyError({ status: 400, error: { error: 'policy_violation: rule X denied' }, message: 'secret detail' });
    assert.equal(denial.policyViolation, true);
    assert.equal(denial.message, 'policy_violation');
    assert.equal(classifyPrivyError({ status: 400, error: { error: 'invalid_data' } }).policyViolation, false);
    assert.equal(classifyPrivyError({ status: 403, error: { error: 'policy_violation' } }).policyViolation, false);
    const net = classifyPrivyError(new Error('ECONNRESET https://api.privy.io/x'));
    assert.equal(net.status, null);
    assert.doesNotMatch(net.message, /privy\.io|ECONNRESET/);
  });

  describe('ensureAgentWallet', () => {
    it('creates once with the owner idempotency key and stores it; later calls do not ask Privy', async () => {
      journal = createMemoryExecutionStore();
      signer = createPrivyAgentSigner({ privy, feePayer, inspector, executionStore: journal, agents: store, chain, killSwitch: () => false, config: CFG });
      const w = await signer.ensureAgentWallet(owner.address);
      assert.deepEqual(w, wallet());
      assert.deepEqual(privy.createCalls, [{ idempotencyKey: `4lpha-agent-wallet:${owner.address}` }]);
      assert.deepEqual(await signer.ensureAgentWallet(owner.address), wallet());
      assert.equal(privy.createCalls.length, 1);
    });

    it('refuses a wallet Privy created with another owner, policy or signer, and stores nothing', async () => {
      for (const bad of [{ ownerId: 'other' }, { policyIds: ['policy-p', 'x'] }, { additionalSigners: [{ signerId: 'quorum-s', overridePolicyIds: [] }] }]) {
        journal = createMemoryExecutionStore();
        privy.wallet = { ...WALLET_SHAPE, address: agentKey.address, ...bad };
        signer = createPrivyAgentSigner({ privy, feePayer, inspector, executionStore: journal, agents: store, chain, killSwitch: () => false, config: CFG });
        assert.equal(await refusal(signer.ensureAgentWallet(owner.address)), 'wallet_misconfigured');
        assert.equal(await journal.getAgentWallet(owner.address), null);
      }
    });
  });

  it('fee payer secret: a malformed value is refused without echoing it', async () => {
    await assert.rejects(loadFeePayer('[1,2,3]'), (err: unknown) => err instanceof FeePayerConfigError && !err.message.includes('1,2,3'));
    await assert.rejects(loadFeePayer('not base58 !!'), FeePayerConfigError);
  });
});
