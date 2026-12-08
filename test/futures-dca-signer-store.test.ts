// The Futures DCA signer's own store (src/store/dca-signer.ts) and the signer's strategy-purpose allowlist (R21).
// Memory always; Postgres only when TEST_DATABASE_URL names a disposable database (as the execution store suite).
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { compileV0Message, computeBudgetInstructions, messageHashHex } from '../src/chain/transactions.ts';
import { DcaRefusedError, type DcaCheckRequest } from '../src/signer/privy/dca.ts';
import { loadFeePayer, type FeePayer } from '../src/signer/privy/fee-payer.ts';
import { createPrivyAgentSigner } from '../src/signer/privy/signer.ts';
import { type AgentIntent, type AgentTxPurpose, SignRefusedError } from '../src/signer/privy/types.ts';
import {
  createMemoryDcaSignerStore, createPostgresDcaSignerStore, DcaSignerConflict, type DcaSignerStore, EMPTY_DCA_SIGNER_DOC, mutateDoc,
} from '../src/store/dca-signer.ts';
import { createMemoryExecutionStore } from '../src/store/execution.ts';
import { createMemoryStore } from '../src/store/memory.ts';
import type { StrategyId } from '../src/domain/markets.ts';
import { createAgentBuilders } from '../src/venue/phoenix/agent-builders.ts';
import { createPhoenixInspector } from '../src/venue/phoenix/inspect.ts';
import { fakeChain, fakePrivy, installPhoenixReplay, newKey, phoenixClient, type TestKey } from './helpers/agent.ts';
import type { ReplayHandle } from './helpers/replay.ts';

function storeSuite(name: string, make: () => Promise<DcaSignerStore>) {
  describe(`dca signer store: ${name}`, () => {
    it('an untouched deployment reads as version 0 and the empty document', async () => {
      const s = await make();
      const id = 'dep-' + Math.random();
      assert.deepEqual(await s.load(id), { version: 0, doc: EMPTY_DCA_SIGNER_DOC });
    });
    it('compare-and-set: a stale version is a conflict and writes nothing', async () => {
      const s = await make();
      const id = 'dep-' + Math.random();
      const v1 = await s.save(id, 0, { ...EMPTY_DCA_SIGNER_DOC, kMicro: 5n });
      assert.equal(v1, 1);
      await assert.rejects(s.save(id, 0, { ...EMPTY_DCA_SIGNER_DOC, kMicro: 6n }), DcaSignerConflict);
      assert.equal((await s.load(id)).doc.kMicro, 5n);
    });
    it('bigints survive exactly; a no-op change writes nothing; a lost race retries on a fresh read', async () => {
      const s = await make();
      const id = 'dep-' + Math.random();
      const big = (1n << 100n) + 7n;
      await mutateDoc(s, id, (d) => ({ ...d, reservations: [{ clientOrderId: big, roundNo: 1, slot: 1, attempt: 0, attemptKey: 'k', phoenixOrdinal: 0, side: 'buy', priceTicks: 1n, signedLots: 2n, orderSeq: null, filledLots: null }] }));
      assert.equal((await s.load(id)).doc.reservations[0]!.clientOrderId, big);
      const before = (await s.load(id)).version;
      await mutateDoc(s, id, () => null);
      assert.equal((await s.load(id)).version, before);
      // a racing writer between load and save: mutateDoc reads again and applies its change on top
      let raced = false;
      const racy: DcaSignerStore = {
        kind: s.kind,
        load: (x) => s.load(x),
        async save(x, v, d) {
          if (!raced) {
            raced = true;
            await s.save(x, v, { ...(await s.load(x)).doc, kMicro: 42n });
          }
          return s.save(x, v, d);
        },
      };
      await mutateDoc(racy, id, (d) => ({ ...d, lastBasis: { sequence: 1, num: 3n, den: 1n, atMs: 1 } }));
      const doc = (await s.load(id)).doc;
      assert.equal(doc.kMicro, 42n);
      assert.equal(doc.lastBasis?.num, 3n);
    });
  });
}

storeSuite('memory', async () => createMemoryDcaSignerStore());
const pgUrl = process.env.TEST_DATABASE_URL;
if (pgUrl) {
  const pool = new pg.Pool({ connectionString: pgUrl, max: 2 });
  storeSuite('postgres', () => createPostgresDcaSignerStore(pool));
  process.on('beforeExit', () => void pool.end());
} else {
  describe('dca signer store: postgres', () => it('skipped: set TEST_DATABASE_URL to a disposable database to run it', { skip: true }, () => {}));
}

describe('signer: the Futures DCA strategy-purpose allowlist, both ways (R21)', () => {
  let replay: ReplayHandle;
  let owner: TestKey;
  let agentKey: TestKey;
  let feePayer: FeePayer;
  const client = phoenixClient();
  const builders = createAgentBuilders(client);
  before(async () => {
    replay = installPhoenixReplay();
    let feeKey: TestKey;
    [owner, agentKey, feeKey] = await Promise.all([newKey(), newKey(), newKey()]);
    feePayer = await loadFeePayer(feeKey.secretJson);
  });
  after(() => replay.restore());

  async function harness(strategyId: StrategyId, dcaCheck?: (r: DcaCheckRequest) => Promise<{ inspection: { programs: string[]; computeUnitLimit: number; computeUnitPrice: bigint }; commit: () => Promise<void> }>) {
    const agents = createMemoryStore();
    const journal = createMemoryExecutionStore();
    const chain = fakeChain();
    const privy = fakePrivy(agentKey, { id: 'wallet-1', chainType: 'solana', ownerId: 'q', policyIds: ['p'], additionalSigners: [{ signerId: 's', overridePolicyIds: ['p'] }] });
    const t = new Date().toISOString();
    await agents.insertAgent({
      agentId: 'ag1', owner: owner.address, portfolioIndex: 0, subaccountIndex: 0, agentKey: agentKey.address, state: 'running', heldReason: null,
      strategyId, market: 'SOL', preset: 'custom', params: {}, depositedMicro: 100_000_000n, createdAt: t, startedAt: t, stoppedAt: null, updatedAt: t,
    });
    await journal.insertAgentWallet({ owner: owner.address, walletId: 'wallet-1', address: agentKey.address });
    const signer = createPrivyAgentSigner({
      privy, feePayer, inspector: createPhoenixInspector(client), executionStore: journal, agents, chain, killSwitch: () => false,
      config: { policyId: 'p', ownerQuorumId: 'q', signerQuorumId: 's' },
      ...(dcaCheck ? { dca: { check: dcaCheck } } : {}),
    });
    async function request(purpose: AgentTxPurpose, intent: AgentIntent) {
      const lifetime = await chain.latestBlockhash();
      const ix = await builders.cancelAllOrders({ owner: owner.address, agent: agentKey.address, symbol: 'SOL' });
      const message = compileV0Message(feePayer.address, [...computeBudgetInstructions(150_000, 100_000n), ix], lifetime).messageBytes;
      const attemptKey = messageHashHex(message);
      await journal.insertAttempt({
        attemptKey, agentId: 'ag1', purpose, intentId: intent.intentId, step: 't', blockhash: lifetime.blockhash, lastValidBlockHeight: '2000',
        feeBoundLamports: '25000', signature: null, status: 'prepared', slot: null, error: null, createdAt: t, updatedAt: t,
      });
      return signer.signAgentTransaction({ agentId: 'ag1', wallet: { owner: owner.address, walletId: 'wallet-1', address: agentKey.address }, purpose, intent, message, attemptKey });
    }
    return { request, privy };
  }

  const intent = (dca: boolean): AgentIntent => ({
    intentId: 'i1', market: 'SOL', maxBaseLots: 0n, reduceOnly: true, order: null, stop: null, gridCancel: 'all',
    ...(dca ? { dca: { deploymentId: 'dep-1', agentId: 'ag1', action: { kind: 'cancel_adds', actionId: 'c', mode: 'all', orders: [] } } } : {}),
  });
  const reason = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'accepted';
    } catch (err) {
      if (err instanceof DcaRefusedError) return 'dca:' + err.dcaReason;
      if (err instanceof SignRefusedError) return err.reason;
      throw err;
    }
  };

  it('a Grid or Neutral Carry agent never signs a DCA purpose', async () => {
    for (const s of ['grid', 'neutral-carry'] as const) {
      const h = await harness(s, async () => ({ inspection: { programs: [], computeUnitLimit: 150_000, computeUnitPrice: 1n }, commit: async () => {} }));
      assert.equal(await reason(h.request('dca_cancel', intent(true))), 'dca:strategy_purpose', s);
    }
  });

  it('a Futures DCA agent never signs a legacy purpose, and without the DCA checks signs nothing', async () => {
    const h = await harness('futures-dca', async () => ({ inspection: { programs: [], computeUnitLimit: 150_000, computeUnitPrice: 1n }, commit: async () => {} }));
    assert.equal(await reason(h.request('cancel', intent(false))), 'dca:strategy_purpose');
    const bare = await harness('futures-dca');
    assert.equal(await reason(bare.request('dca_cancel', intent(true))), 'dca:strategy_purpose');
  });

  it('a DCA purpose goes through the DCA checks, whose state commits before Privy is asked', async () => {
    const order: string[] = [];
    let h: Awaited<ReturnType<typeof harness>>;
    h = await harness('futures-dca', async () => {
      order.push('check');
      return { inspection: { programs: [], computeUnitLimit: 150_000, computeUnitPrice: 1n }, commit: async () => {
        order.push('commit:' + h.privy.signCalls.length);
      } };
    });
    assert.equal(await reason(h.request('dca_cancel', intent(true))), 'accepted');
    assert.deepEqual(order, ['check', 'commit:0']);
    assert.equal(h.privy.signCalls.length, 1);
  });
});
