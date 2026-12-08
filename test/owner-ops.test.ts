// One suite for every owner-operation store (docs/specs/deploy-builder.md v0.7 sections 1, 2, 2.3, 4, 6 and 8).
// Postgres runs only when TEST_DATABASE_URL is set (a disposable database); by default the suite is offline and runs
// against the memory implementation only. Owners and markets deltas are unique per run, so a reused database never
// mixes runs.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import pg from 'pg';
import type { AgentTxPurpose } from '../src/signer/privy/types.ts';
import { createMemoryExecutionStore, type ExecutionStore, ExecutionStoreConflict, type TxAttempt } from '../src/store/execution.ts';
import { createPostgresExecutionStore } from '../src/store/execution-postgres.ts';
import { createMemoryStore } from '../src/store/memory.ts';
import { initialCheckpoint } from '../src/store/carry.ts';
import { CapReachedError, createMemoryOwnerOps, MAX_LOCKED_PREPARES, OwnerBusyError, type OwnerOpsStore, OwnerOpsSaturatedError } from '../src/store/owner-ops.ts';
import { createPostgresOwnerOps } from '../src/store/owner-ops-postgres.ts';
import { createPostgresStore } from '../src/store/postgres.ts';
import { type AgentRecord, type CarrySwapState, type OperationRecord, type Store, StoreConflictError, SwapInFlightError } from '../src/store/types.ts';

const RUN = `${process.pid}-${Date.now()}`;
let n = 0;
const at = () => new Date(Date.UTC(2026, 11, 5, 0, 0, ++n)).toISOString();
const uid = (p: string) => `${p}_${RUN}_${++n}`;

function agent(owner: string, over: Partial<AgentRecord> = {}): AgentRecord {
  const t = at();
  return {
    agentId: uid('ag'), owner, portfolioIndex: 0, subaccountIndex: 0, agentKey: uid('key'), state: 'preparing', heldReason: null,
    strategyId: 'grid', market: 'SOL', preset: 'custom', params: { leverage: 1 }, depositedMicro: 10_000_000n,
    createdAt: t, startedAt: null, stoppedAt: null, updatedAt: t, generation: 1, ...over,
  };
}

function operation(a: AgentRecord, over: Partial<OperationRecord> = {}): OperationRecord {
  const t = at();
  return {
    operationId: uid('op'), kind: 'deploy', agentId: a.agentId, owner: a.owner, status: 'awaiting_signatures', requestHash: uid('rh'),
    baseline: { traderExists: true, positionAuthority: a.owner, quoteCollateralRaw: '0', latestTraderSignature: null, readAtSlot: '1' },
    transactions: [{ id: 'start-1', messageHash: uid('mh'), lastValidBlockHeight: '1000', signature: null, landed: false, error: null }],
    expiresAt: t, createdAt: t, updatedAt: t, identityHash: uid('id'),
    intent: { agentKey: a.agentKey, positionAuthorityTarget: a.agentKey, generation: a.generation ?? 1 }, prepared: { ok: true }, hints: [], ...over,
  };
}

function attempt(agentId: string, over: Partial<TxAttempt> = {}): TxAttempt {
  const t = at();
  return {
    attemptKey: uid('ak') + 'a'.repeat(20), agentId, purpose: 'grid_place', intentId: uid('i'), step: 'place',
    blockhash: 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi', lastValidBlockHeight: '2000', feeBoundLamports: '25000',
    signature: null, status: 'prepared', slot: null, error: null, createdAt: t, updatedAt: t, ...over,
  };
}

const BIG = { allStrategyCapMicro: 10n ** 18n, strategyCapMicro: null };

interface Fixture {
  readonly ops: OwnerOpsStore;
  readonly store: Store;
  readonly exec: ExecutionStore;
  close(): Promise<void>;
}

const isConflict = (reason: 'agent_exists' | 'state_changed') => (e: unknown) => e instanceof StoreConflictError && e.reason === reason;

function suite(name: string, make: () => Promise<Fixture>) {
  describe(`owner ops: ${name}`, () => {
    it('atomically binds one deposit variant, preserves the unsigned message and first refusal', async () => {
      const f = await make();
      try {
        const a = agent(uid('owner'));
        const tx = { id:'manual-1', messageHash:'prepared', lastValidBlockHeight:'123', signature:null, landed:false, error:null };
        const op = operation(a,{agentId:'',kind:'manual_deposit',transactions:[tx],expiresAt:'2099-01-01T00:00:00.000Z'});
        await f.store.insertOperation(op);
        const record = { hash:'refused1',count:1,lengths:[3],programs:['test'] };
        await f.ops.rememberDepositRefusal(op.operationId,record);
        await f.ops.rememberDepositRefusal(op.operationId,{...record,hash:'refused2'});
        const bind = (n: number) => f.ops.bindDeposit(op.operationId,'prepared',
          { hash:'variant'+n,signature:'sig'+n,messageBase64:'bytes'+n },at());
        const attempts = await Promise.allSettled([bind(1),bind(2)]);
        assert.equal(attempts.filter(r=>r.status==='fulfilled').length,1);
        const saved = (await f.ops.getOperation(op.operationId))!;
        assert.equal(saved.status,'submitted');
        assert.deepEqual(saved.transactions[0]?.depositRefusal,record);
        assert.equal(saved.transactions[0]?.messageHash,'prepared');
        assert.equal(saved.transactions[0]?.depositBinding?.signature,saved.hints?.[0]?.signature);
        await assert.rejects(bind(3));
      } finally { await f.close(); }
    });
    it('binds an agent action whose only hint is the same signature; another hint or a manual order still refuses', async () => {
      const f = await make();
      try {
        const owner = uid('owner');
        const tx = { id:'start-1', messageHash:'prepared', lastValidBlockHeight:'123', signature:null, landed:false, error:null };
        const same = operation(agent(owner),{agentId:'',kind:'deploy',status:'submitted',transactions:[tx],
          hints:[{ txId:'start-1',signature:'sigA',status:'pending' }],expiresAt:'2099-01-01T00:00:00.000Z'});
        await f.store.insertOperation(same);
        await f.ops.bindDeposit(same.operationId,'prepared',{ hash:'variant',signature:'sigA',messageBase64:'v' },at());
        const bound = (await f.ops.getOperation(same.operationId))!;
        assert.equal(bound.transactions[0]?.depositBinding?.signature,'sigA');
        assert.deepEqual(bound.hints,[{ txId:'start-1',signature:'sigA',status:'pending' }]);
        const otherHint = operation(agent(owner),{agentId:'',kind:'revoke',status:'submitted',transactions:[{ ...tx,id:'revoke-1' }],
          hints:[{ txId:'revoke-1',signature:'sigB',status:'pending' }],expiresAt:'2099-01-01T00:00:00.000Z'});
        await f.store.insertOperation(otherHint);
        await assert.rejects(f.ops.bindDeposit(otherHint.operationId,'prepared',{ hash:'variant',signature:'sigC',messageBase64:'v' },at()));
        const order = operation(agent(owner),{agentId:'',kind:'manual_order',status:'submitted',transactions:[{ ...tx,id:'manual-1' }],prepared:{bindOrder:true},
          hints:[{ txId:'manual-1',signature:'sigD',status:'pending' }],expiresAt:'2099-01-01T00:00:00.000Z'});
        await f.store.insertOperation(order);
        await assert.rejects(f.ops.bindDeposit(order.operationId,'prepared',{ hash:'variant',signature:'sigD',messageBase64:'v' },at()));
      } finally { await f.close(); }
    });
    it('binds one order message (exact or changed) atomically, refuses after a hint, and tracks orders needing review', async () => {
      const f = await make();
      try {
        const owner = uid('owner');
        const tx = { id:'manual-1', messageHash:'prepared', lastValidBlockHeight:'123', signature:null, landed:false, error:null };
        for (const kind of ['manual_order','manual_close','manual_cancel'] as const) {
          const op = operation(agent(owner),{agentId:'',kind,transactions:[tx],prepared:{bindOrder:true},expiresAt:'2099-01-01T00:00:00.000Z'});
          await f.store.insertOperation(op);
          await f.ops.rememberDepositRefusal(op.operationId,{ hash:'refused',count:4,lengths:[5,9,1,26],programs:['test'] });
          // Exact and changed submissions race for the one bind.
          const results = await Promise.allSettled([
            f.ops.bindDeposit(op.operationId,'prepared',{ hash:'prepared',signature:'exact-'+kind,messageBase64:'a' },at()),
            f.ops.bindDeposit(op.operationId,'prepared',{ hash:'variant',signature:'variant-'+kind,messageBase64:'b' },at()),
          ]);
          assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
          const saved = (await f.ops.getOperation(op.operationId))!;
          assert.equal(saved.status,'submitted');
          assert.equal(saved.transactions[0]?.depositRefusal?.count,4);
          assert.equal(saved.hints?.length,1);
        }
        // A record that already carries a hint cannot be bound.
        const hinted = operation(agent(owner),{agentId:'',kind:'manual_order',transactions:[tx],prepared:{bindOrder:true},
          hints:[{ txId:'manual-1',signature:'early',status:'pending' }],expiresAt:'2099-01-01T00:00:00.000Z'});
        await f.store.insertOperation(hinted);
        await assert.rejects(f.ops.bindDeposit(hinted.operationId,'prepared',{ hash:'variant',signature:'late',messageBase64:'c' },at()));
        assert.equal(await f.ops.withOwnerLock(owner, (w) => w.orderNeedsReview(owner)), false);
        const review = operation(agent(owner),{agentId:'',kind:'manual_order',transactions:[tx],expiresAt:'2099-01-01T00:00:00.000Z'});
        await f.store.insertOperation(review);
        await f.store.updateOperation(review.operationId,'awaiting_signatures',{ status:'failed',transactions:[tx],updatedAt:at(),
          observed:{ orderNeedsReview:true } });
        assert.equal(await f.ops.withOwnerLock(owner, (w) => w.orderNeedsReview(owner)), true);
        assert.equal(await f.ops.withOwnerLock(owner, (w) => w.depositNeedsReview(owner)), false);
      } finally { await f.close(); }
    });
    it('try-locks per owner, never waits, and limits concurrent locked prepares', async () => {
      const f = await make();
      try {
        const owner = uid('owner');
        await f.ops.withOwnerLock(owner, async () => {
          await assert.rejects(f.ops.withOwnerLock(owner, async () => 1), OwnerBusyError);
        });
        assert.equal(await f.ops.withOwnerLock(owner, async () => 7), 7, 'released after use');
        let release: () => void = () => {};
        const gate = new Promise<void>((r) => { release = r; });
        const held = Array.from({ length: MAX_LOCKED_PREPARES }, () => f.ops.withOwnerLock(uid('owner'), () => gate));
        await new Promise((r) => setTimeout(r, 50));
        await assert.rejects(f.ops.withOwnerLock(uid('owner'), async () => 1), OwnerOpsSaturatedError);
        release();
        await Promise.all(held);
        assert.equal(await f.ops.withOwnerLock(uid('owner'), async () => 2), 2, 'slots freed');
        await assert.rejects(f.ops.withOwnerLock(owner, async () => { throw new Error('boom'); }), /boom/);
        assert.equal(await f.ops.withOwnerLock(owner, async () => 3), 3, 'released after a failure');
      } finally { await f.close(); }
    });

    it('inserts a deployment atomically under the cap, counting every strategy and old preparing rows', async () => {
      const f = await make();
      try {
        const market = 'HYPE';
        const base = await f.ops.marketUsageMicro(market);
        const stopped = agent(uid('owner'), { market, state: 'stopped', stoppedAt: at(), depositedMicro: 900_000_000n });
        await f.store.insertAgent(stopped);
        const oldPreparing = agent(uid('owner'), { market, strategyId: 'neutral-carry', createdAt: '2026-01-01T00:00:00.000Z', depositedMicro: 30_000_000n });
        await f.ops.withOwnerLock(oldPreparing.owner, (w) => w.insertDeployment(oldPreparing, operation(oldPreparing), BIG));
        assert.equal(await f.ops.marketUsageMicro(market), base + 30_000_000n, 'stopped rows do not count, old preparing rows do');
        const grid = agent(uid('owner'), { market, depositedMicro: 20_000_000n });
        const used = base + 30_000_000n;
        await assert.rejects(f.ops.withOwnerLock(grid.owner, (w) => w.insertDeployment(grid, operation(grid),
          { allStrategyCapMicro: used + 20_000_000n - 1n, strategyCapMicro: null })), CapReachedError);
        await assert.rejects(f.ops.withOwnerLock(grid.owner, (w) => w.insertDeployment(grid, operation(grid),
          { allStrategyCapMicro: BIG.allStrategyCapMicro, strategyCapMicro: used + 20_000_000n - 1n })), CapReachedError);
        assert.equal(await f.store.getAgent(grid.agentId), null, 'a refused insert stores nothing');
        const op = operation(grid);
        await f.ops.withOwnerLock(grid.owner, (w) => w.insertDeployment(grid, op, { allStrategyCapMicro: used + 20_000_000n, strategyCapMicro: used + 20_000_000n }));
        assert.equal((await f.store.getAgent(grid.agentId))?.generation, 1);
        assert.equal((await f.ops.getOperation(op.operationId))?.identityHash, op.identityHash);
        assert.equal(await f.ops.marketUsageMicro(market, grid.agentId), used, 'exclusion removes exactly one agent');
      } finally { await f.close(); }
    });

    it('allocates generations one by one and refuses a racing or skipped generation', async () => {
      const f = await make();
      try {
        const owner = uid('owner');
        const skipped = agent(owner, { generation: 2 });
        await assert.rejects(f.ops.withOwnerLock(owner, (w) => w.insertDeployment(skipped, operation(skipped), BIG)), isConflict('agent_exists'));
        const first = agent(owner);
        await f.ops.withOwnerLock(owner, (w) => w.insertDeployment(first, operation(first), BIG));
        const again = agent(owner, { generation: 1 });
        await assert.rejects(f.ops.withOwnerLock(owner, (w) => w.insertDeployment(again, operation(again), BIG)), isConflict('agent_exists'));
        const second = agent(owner, { generation: 2 });
        await assert.rejects(f.ops.withOwnerLock(owner, (w) => w.insertDeployment(second, operation(second), BIG)), isConflict('agent_exists'),
          'one active agent per owner');
        assert.equal((await f.ops.currentAgent(owner))?.agentId, first.agentId);
        const listed = await f.ops.withOwnerLock(owner, (w) => w.agentsOfOwner(owner));
        assert.deepEqual(listed.map((a) => a.agentId), [first.agentId]);
      } finally { await f.close(); }
    });

    it('settles an operation, its agent change and its activity together; the agent change may not apply', async () => {
      const f = await make();
      try {
        const owner = uid('owner');
        const a = agent(owner);
        const op = operation(a);
        await f.ops.withOwnerLock(owner, (w) => w.insertDeployment(a, op, BIG));
        const receipt = uid('receipt');
        const r = await f.ops.settleOperation(op.operationId, 'awaiting_signatures',
          { status: 'confirmed', transactions: op.transactions, updatedAt: at(), landedSignature: uid('sig') },
          { agentId: a.agentId, fromStates: ['preparing'], patch: { state: 'running', startedAt: at() } },
          [{ agentId: a.agentId, t: at(), kind: 'deployed', text: 'Deployed.', signature: null, receipt }]);
        assert.equal(r.agentApplied, true);
        assert.equal(r.operation.status, 'confirmed');
        const running = await f.store.getAgent(a.agentId);
        assert.equal(running?.state, 'running');
        assert.equal(running?.controlRevision, 1);
        await assert.rejects(f.ops.settleOperation(op.operationId, 'awaiting_signatures',
          { status: 'failed', transactions: op.transactions, updatedAt: at() }, null, []), isConflict('state_changed'));

        await f.store.updateAgent(a.agentId, { state: 'stopped', stoppedAt: at() });
        const late = operation(a, { kind: 'revoke' });
        await f.ops.withOwnerLock(owner, (w) => w.insertOwnerOperation(late));
        const r2 = await f.ops.settleOperation(late.operationId, 'awaiting_signatures',
          { status: 'expired', transactions: late.transactions, updatedAt: at() },
          { agentId: a.agentId, fromStates: ['preparing'], patch: { state: 'running' } },
          [{ agentId: a.agentId, t: at(), kind: 'deployed', text: 'Again.', signature: null, receipt }]);
        assert.equal(r2.agentApplied, false, 'a stopped agent stays stopped');
        assert.equal(r2.operation.status, 'expired');
        assert.equal((await f.store.getAgent(a.agentId))?.state, 'stopped');
        const page = await f.store.listActivity(a.agentId, null, 50);
        assert.equal(page.items.filter((i) => i.receipt === receipt || i.text === 'Deployed.' || i.text === 'Again.').length, 1, 'one receipt, one row');
      } finally { await f.close(); }
    });

    it('lets a signature land for one operation only', async () => {
      const f = await make();
      try {
        const owner = uid('owner');
        const a = agent(owner);
        const op1 = operation(a);
        await f.ops.withOwnerLock(owner, (w) => w.insertDeployment(a, op1, BIG));
        const op2 = operation(a, { kind: 'revoke' });
        await f.ops.withOwnerLock(owner, (w) => w.insertOwnerOperation(op2));
        const sig = uid('sig');
        await f.ops.settleOperation(op1.operationId, 'awaiting_signatures', { status: 'confirmed', transactions: op1.transactions, updatedAt: at(), landedSignature: sig }, null, []);
        await assert.rejects(f.ops.settleOperation(op2.operationId, 'awaiting_signatures',
          { status: 'confirmed', transactions: op2.transactions, updatedAt: at(), landedSignature: sig }, null, []), isConflict('state_changed'));
        assert.equal((await f.ops.getOperation(op2.operationId))?.status, 'awaiting_signatures', 'rolled back');
      } finally { await f.close(); }
    });

    it('records hints, moves awaiting_signatures to submitted, refuses hints while unpublished, and publishes once', async () => {
      const f = await make();
      try {
        const owner = uid('owner');
        const a = agent(owner, { strategyId: 'neutral-carry' });
        const op = operation(a, { status: 'unpublished' });
        await f.ops.withOwnerLock(owner, (w) => w.insertDeployment(a, op, BIG));
        const hint = { txId: 'start-1', signature: uid('sig'), status: 'pending' as const };
        await assert.rejects(f.ops.addHints(op.operationId, [hint], at()), isConflict('state_changed'));
        const open = await f.ops.listOpenOperations(1000);
        assert.ok(open.some((o) => o.operationId === op.operationId), 'unpublished is open');
        const published = await f.ops.publishOperation(op.operationId, at());
        assert.equal(published.status, 'awaiting_signatures');
        await assert.rejects(f.ops.publishOperation(op.operationId, at()), isConflict('state_changed'));
        const hinted = await f.ops.addHints(op.operationId, [hint], at());
        assert.equal(hinted.status, 'submitted');
        assert.deepEqual(hinted.hints, [hint]);
        const again = await f.ops.addHints(op.operationId, [hint, { ...hint, signature: uid('sig') }], at());
        assert.equal(again.status, 'submitted');
        assert.equal(again.hints?.length, 2);
        const scanned = await f.ops.saveScan(op.operationId, 'submitted', { expirySlot: '500', cursor: uid('cur') }, at());
        assert.equal(scanned.scan?.expirySlot, '500');
        await assert.rejects(f.ops.saveScan(op.operationId, 'awaiting_signatures', { expirySlot: '1', cursor: null }, at()), isConflict('state_changed'));
        assert.deepEqual((await f.ops.withOwnerLock(owner, (w) => w.openOperationsOfOwner(owner))).map((o) => o.operationId), [op.operationId]);
      } finally { await f.close(); }
    });

    it('reports the highest lastValidBlockHeight of every attempt of older generations', async () => {
      const f = await make();
      try {
        const owner = uid('owner');
        const g1 = agent(owner, { state: 'stopped', stoppedAt: at(), generation: 1 });
        const g2 = agent(owner, { state: 'stopped', stoppedAt: at(), generation: 2 });
        await f.store.insertAgent(g1);
        await f.store.insertAgent(g2);
        await f.exec.insertAttempt(attempt(g1.agentId, { status: 'confirmed', signature: uid('sig'), lastValidBlockHeight: '250' }));
        await f.exec.insertAttempt(attempt(g1.agentId, { status: 'abandoned', lastValidBlockHeight: '100' }));
        await f.exec.insertAttempt(attempt(g2.agentId, { status: 'confirmed', signature: uid('sig'), lastValidBlockHeight: '900' }));
        const [three, two, one] = await f.ops.withOwnerLock(owner, async (w) => [
          await w.maxLastValidOfOlderAgents(owner, 3), await w.maxLastValidOfOlderAgents(owner, 2), await w.maxLastValidOfOlderAgents(owner, 1)]);
        assert.equal(three, 900n);
        assert.equal(two, 250n);
        assert.equal(one, null);
      } finally { await f.close(); }
    });

    it('fences the send transition by generation, state and control revision', async () => {
      const f = await make();
      try {
        const owner = uid('owner');
        const old = agent(owner, { state: 'stopped', stoppedAt: at(), generation: 1 });
        const cur = agent(owner, { state: 'running', startedAt: at(), generation: 2 });
        await f.store.insertAgent(old);
        await f.store.insertAgent(cur);
        const send = (a: AgentRecord, t: TxAttempt, decidedRevision: number, purpose: AgentTxPurpose = t.purpose) =>
          f.ops.beginSend({ agentId: a.agentId, decidedRevision, purpose, attemptKey: t.attemptKey, signature: uid('sig'), updatedAt: at() });
        const settle = (t: TxAttempt) => f.exec.updateAttempt(t.attemptKey, 'prepared', { status: 'abandoned' });

        const t0 = attempt(old.agentId, { purpose: 'stop' });
        await f.exec.insertAttempt(t0);
        assert.deepEqual(await send(old, t0, 0), { ok: false, reason: 'superseded' });
        assert.equal((await f.exec.getAttempt(t0.attemptKey))?.status, 'prepared', 'a refused fence changes nothing');

        const t1 = attempt(cur.agentId);
        await f.exec.insertAttempt(t1);
        assert.deepEqual(await send(cur, t1, 1), { ok: false, reason: 'revision_changed' });
        assert.deepEqual(await send(cur, t1, 0, 'grid_stop'), { ok: false, reason: 'unknown_agent' }, 'purpose must match the attempt');
        const sig = uid('sig');
        assert.deepEqual(await f.ops.beginSend({ agentId: cur.agentId, decidedRevision: 0, purpose: 'grid_place', attemptKey: t1.attemptKey, signature: sig, updatedAt: at() }), { ok: true });
        const sent = await f.exec.getAttempt(t1.attemptKey);
        assert.equal(sent?.status, 'sending');
        assert.equal(sent?.signature, sig, 'status and signature written together');
        await assert.rejects(send(cur, t1, 0), ExecutionStoreConflict, 'only a prepared attempt moves');
        await f.exec.updateAttempt(t1.attemptKey, 'sending', { status: 'confirmed', slot: '10' });

        await f.store.updateAgent(cur.agentId, { state: 'paused' });
        const t2 = attempt(cur.agentId);
        await f.exec.insertAttempt(t2);
        assert.deepEqual(await send(cur, t2, 1), { ok: false, reason: 'not_running' });
        await settle(t2);

        await f.store.updateAgent(cur.agentId, { state: 'running' });
        const t3 = attempt(cur.agentId);
        await f.exec.insertAttempt(t3);
        assert.deepEqual(await send(cur, t3, 0), { ok: false, reason: 'revision_changed' }, 'pause and resume bumped the revision');
        await settle(t3);

        await f.store.updateAgent(cur.agentId, { state: 'stopping' });
        const t4 = attempt(cur.agentId, { purpose: 'grid_stop' });
        await f.exec.insertAttempt(t4);
        assert.deepEqual(await send(cur, t4, 0), { ok: true }, 'protective sends stay allowed while stopping');
        await f.exec.updateAttempt(t4.attemptKey, 'sending', { status: 'confirmed', slot: '11' });

        await f.store.updateAgent(cur.agentId, { state: 'stopped', stoppedAt: at() });
        const t5 = attempt(cur.agentId, { purpose: 'grid_stop' });
        await f.exec.insertAttempt(t5);
        assert.deepEqual(await send(cur, t5, 0), { ok: false, reason: 'stopped' });
        assert.deepEqual(await f.ops.beginSend({ agentId: uid('nobody'), decidedRevision: 0, purpose: 'stop', attemptKey: t5.attemptKey, signature: uid('sig'), updatedAt: at() }),
          { ok: false, reason: 'unknown_agent' });
      } finally { await f.close(); }
    });

    // ---------- Owner-signed swaps (docs/specs/owner-swaps.md sections 3.1 and 4.1) ----------
    const swapRecord = (phase: CarrySwapState['phase'], over: Partial<CarrySwapState> = {}): CarrySwapState => ({
      generation: 1, phase, ownedSpotAtoms: '0', remainingOwnedAtoms: '0', unattributedAtoms: '0', debitedOperations: [], receiptSignature: null,
      receiptSlot: null, landedAt: null, hedgeIncompleteSince: null, swapInDeadline: new Date(Date.UTC(2026, 11, 6, 12)).toISOString(),
      receiptMismatch: false, updatedAt: at(), ...over,
    });
    const carry = (owner: string, phase: CarrySwapState['phase'], state: AgentRecord['state'] = 'held') =>
      agent(owner, { strategyId: 'neutral-carry', preset: 'standard', params: { bufferBps: 2000 }, state, carrySwap: swapRecord(phase) });

    it('persists the swap record through insert, update, commitCarry and a guarded settle', async () => {
      const f = await make();
      try {
        const a = carry(uid('owner'), 'awaiting_swap_in');
        await f.store.insertAgent(a);
        assert.equal((await f.store.getAgent(a.agentId))?.carrySwap?.phase, 'awaiting_swap_in');
        await f.store.updateAgent(a.agentId, { carrySwap: swapRecord('awaiting_swap_in', { remainingOwnedAtoms: '5' }) });
        assert.equal((await f.store.getAgent(a.agentId))?.carrySwap?.remainingOwnedAtoms, '5');
        const cur = (await f.store.getAgent(a.agentId))!;
        await f.store.commitCarry(cur, { carrySwap: swapRecord('awaiting_swap_in', { remainingOwnedAtoms: '6' }) }, initialCheckpoint(0n));
        assert.equal((await f.store.getAgent(a.agentId))?.carrySwap?.remainingOwnedAtoms, '6');
        const op = operation(a, { kind: 'swap_in' });
        await f.store.insertOperation(op);
        // The swap guard: another generation or phase leaves the agent untouched; the operation still settles.
        const wrong = await f.ops.settleOperation(op.operationId, op.status,
          { status: 'confirmed', transactions: op.transactions, updatedAt: at() },
          { agentId: a.agentId, fromStates: ['held'], patch: { state: 'running', carrySwap: swapRecord('hedging') }, swapGuard: { generation: 2, fromPhases: ['awaiting_swap_in'] } }, []);
        assert.equal(wrong.agentApplied, false);
        assert.equal((await f.store.getAgent(a.agentId))?.state, 'held');
        const op2 = operation(a, { kind: 'swap_in' });
        await f.store.insertOperation(op2);
        const right = await f.ops.settleOperation(op2.operationId, op2.status, { status: 'confirmed', transactions: op2.transactions, updatedAt: at() },
          { agentId: a.agentId, fromStates: ['held'], patch: { state: 'running', carrySwap: swapRecord('hedging') }, swapGuard: { generation: 1, fromPhases: ['awaiting_swap_in'] } }, []);
        assert.equal(right.agentApplied, true);
        const after = await f.store.getAgent(a.agentId);
        assert.equal(after?.state, 'running');
        assert.equal(after?.carrySwap?.phase, 'hedging');
      } finally { await f.close(); }
    });

    it('refuses Stop and Pause while a swap operation is open, under the row lock', async () => {
      const f = await make();
      try {
        const a = carry(uid('owner'), 'awaiting_swap_in');
        await f.store.insertAgent(a);
        assert.equal(await f.store.hasOpenSwapOperation(a.agentId), false);
        const op = operation(a, { kind: 'swap_in' });
        await f.store.insertOperation(op);
        assert.equal(await f.store.hasOpenSwapOperation(a.agentId), true);
        await assert.rejects(f.store.updateAgentUnlessSwapOpen(a.agentId, { state: 'stopping' }, 'held'), SwapInFlightError);
        await assert.rejects(f.store.updateAgentUnlessSwapOpen(a.agentId, { state: 'stopping' }, 'running'), isConflict('state_changed'));
        await f.ops.settleOperation(op.operationId, op.status, { status: 'expired', transactions: op.transactions, updatedAt: at() }, null, []);
        assert.equal(await f.store.hasOpenSwapOperation(a.agentId), false);
        const next = await f.store.updateAgentUnlessSwapOpen(a.agentId, { state: 'stopping' }, 'held');
        assert.equal(next?.state, 'stopping');
        assert.equal(next?.controlRevision, (a.controlRevision ?? 0) + 1);
      } finally { await f.close(); }
    });

    it('publishes a swap operation only when the locked agent row matches the guard and nothing else is open', async () => {
      const f = await make();
      try {
        const owner = uid('owner');
        const a = carry(owner, 'awaiting_swap_in');
        await f.store.insertAgent(a);
        const guard = { agentId: a.agentId, generation: 1, states: ['held' as const], controlRevision: 0, phase: 'awaiting_swap_in' as const,
          deadlineMs: Date.UTC(2026, 11, 6, 12), nowMs: Date.UTC(2026, 11, 6, 11) };
        const bad = [
          { ...guard, phase: 'hedging' as const }, { ...guard, controlRevision: 1 }, { ...guard, generation: 2 },
          { ...guard, states: ['running' as const] }, { ...guard, nowMs: Date.UTC(2026, 11, 6, 12) },
        ];
        for (const g of bad) {
          await f.ops.withOwnerLock(owner, (w) => assert.rejects(w.insertSwapOperation(operation(a, { kind: 'swap_in' }), g), isConflict('state_changed')));
        }
        const op = operation(a, { kind: 'swap_in' });
        await f.ops.withOwnerLock(owner, (w) => w.insertSwapOperation(op, guard));
        assert.equal((await f.ops.getOperation(op.operationId))?.status, 'awaiting_signatures');
        await f.ops.withOwnerLock(owner, (w) => assert.rejects(w.insertSwapOperation(operation(a, { kind: 'swap_in' }), guard), OwnerBusyError));
      } finally { await f.close(); }
    });

    it('records the worker heartbeat', async () => {
      const f = await make();
      try {
        const a = carry(uid('owner'), 'awaiting_swap_in');
        await f.store.insertAgent(a);
        assert.equal(await f.store.carryBeat(a.agentId), null);
        await f.store.beatCarry(a.agentId, 1, 1_000);
        await f.store.beatCarry(a.agentId, 1, 2_000);
        assert.deepEqual(await f.store.carryBeat(a.agentId), { generation: 1, atMs: 2_000 });
      } finally { await f.close(); }
    });
  });
}

suite('memory', async () => {
  const store = createMemoryStore();
  const exec = createMemoryExecutionStore();
  return { ops: createMemoryOwnerOps(store, exec), store, exec, close: async () => {} };
});

const pgUrl = process.env.TEST_DATABASE_URL;
if (pgUrl) {
  suite('postgres', async () => {
    const store = await createPostgresStore(pgUrl);
    const pool = new pg.Pool({ connectionString: pgUrl, max: 2 });
    const exec = await createPostgresExecutionStore(pool);
    const ops = await createPostgresOwnerOps(pgUrl);
    return { ops, store, exec, close: async () => { await ops.close(); await pool.end(); await store.close(); } };
  });
} else {
  describe('owner ops: postgres', () => it('skipped: set TEST_DATABASE_URL to a disposable database to run it', { skip: true }, () => {}));
}
