// One suite for every Store implementation. Postgres runs only when TEST_DATABASE_URL is set (a disposable
// database); by default the suite is offline and runs against the memory store only.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { initialCheckpoint } from '../src/store/carry.ts';
import { createMemoryStore } from '../src/store/memory.ts';
import { createPostgresStore } from '../src/store/postgres.ts';
import { type AgentRecord, type Store, StoreConflictError } from '../src/store/types.ts';

let n = 0;
function agent(owner: string, over: Partial<AgentRecord> = {}): AgentRecord {
  n++;
  const t = new Date(Date.UTC(2026, 11, 5, 0, 0, n)).toISOString();
  return {
    agentId: `ag_test_${process.pid}_${n}`,
    owner,
    portfolioIndex: 0,
    subaccountIndex: 0,
    agentKey: `key_${n}`,
    state: 'running',
    heldReason: null,
    strategyId: 'neutral-carry',
    market: 'SOL',
    preset: 'standard',
    params: { bufferBps: 2000 },
    depositedMicro: 100_000_000n,
    createdAt: t,
    startedAt: t,
    stoppedAt: null,
    updatedAt: t,
    ...over,
  };
}

function suite(name: string, make: () => Promise<Store>) {
  describe(`store: ${name}`, () => {
    it('creates one session per challenge and preserves replay protection after revocation', async () => {
      const s = await make();
      const id = 'sign-in-' + process.pid + '-' + n++;
      try {
        const tokens = [id + '-a', id + '-b'];
        const results = await Promise.all(tokens.map((t) => s.createOwnerSession(id, t, 'owner', 5000, 1000)));
        assert.deepEqual([...results].sort(), [false, true]);
        const token = tokens[results.indexOf(true)]!;
        assert.equal(await s.sessionOwner(token, 4999), 'owner');
        assert.equal(await s.sessionOwner(token, 5000), null);
        await s.revokeOwnerSession(token);
        assert.equal(await s.sessionOwner(token, 4999), null);
        assert.equal(await s.createOwnerSession(id, id + '-c', 'owner', 6000, 4999), false);
      } finally {
        await s.close();
      }
    });
    it('allows one active agent per owner (ruling 7)', async () => {
      const s = await make();
      const owner = `owner_a_${process.pid}_${n}`;
      await s.insertAgent(agent(owner));
      await assert.rejects(s.insertAgent(agent(owner)), (e: unknown) => e instanceof StoreConflictError && e.reason === 'agent_exists');
      await s.insertAgent(agent(owner, { state: 'stopped', stoppedAt: new Date().toISOString() }));
      await s.close();
    });

    it('counts running and held rows across wallets and presets for each strategy and market', async () => {
      const s = await make();
      const total = async () => (await s.runningCounts()).find(group =>
        group.strategyId === 'futures-dca' && group.market === 'HYPE')?.count ?? 0;
      try {
        const before = await total();
        const created: string[] = [];
        for (const state of ['running', 'running', 'paused', 'held', 'stopping', 'stopped', 'preparing', 'error'] as const) {
          const row = agent('marketplace_' + process.pid + '_' + n, {
            state, market: 'HYPE', strategyId: 'futures-dca', preset: String(n),
          });
          await s.insertAgent(row);
          if (state === 'running' || state === 'held') created.push(row.agentId);
        }
        await s.insertAgent(agent('marketplace_grid_' + n, { market: 'HYPE', strategyId: 'grid' }));
        await s.insertAgent(agent('marketplace_btc_' + n, { market: 'BTC', strategyId: 'futures-dca' }));
        assert.equal(await total(), before + 3);
        const group = (await s.runningCounts()).find(g => g.market === 'HYPE' && g.strategyId === 'futures-dca');
        assert.deepEqual(group?.agentIds.filter(id => created.includes(id)), created.reverse());
      } finally {
        await s.close();
      }
    });

    it('lists active agents and recently stopped ones, newest first', async () => {
      const s = await make();
      const owner = `owner_b_${process.pid}_${n}`;
      const old = agent(owner, { state: 'stopped', stoppedAt: '2026-10-01T00:00:00.000Z' });
      const recent = agent(owner, { state: 'stopped', stoppedAt: '2026-12-04T00:00:00.000Z' });
      const live = agent(owner);
      for (const a of [old, recent, live]) await s.insertAgent(a);
      const list = await s.listAgentsByOwner(owner, '2026-11-05T00:00:00.000Z');
      assert.deepEqual(list.map((a) => a.agentId), [live.agentId, recent.agentId]);
      assert.equal(list[0]?.depositedMicro, 100_000_000n);
      await s.close();
    });

    it('updates with an expected state and refuses a stale one', async () => {
      const s = await make();
      const a = agent(`owner_c_${process.pid}_${n}`);
      await s.insertAgent(a);
      const paused = await s.updateAgent(a.agentId, { state: 'paused' }, 'running');
      assert.equal(paused?.state, 'paused');
      await assert.rejects(s.updateAgent(a.agentId, { state: 'stopping' }, 'running'), StoreConflictError);
      assert.equal(await s.updateAgent('ag_unknown', { state: 'paused' }), null);
      await s.close();
    });

    it('locks the carry process and commits state and checkpoint together', async () => {
      const store = await make();
      const a = agent('carry-' + process.pid + '-' + n);
      await store.insertAgent(a);
      const lock = await store.lockCarry(a.agentId);
      assert.ok(lock);
      try {
        assert.equal(await store.lockCarry(a.agentId), null);
        await lock.check();
        const checkpoint = initialCheckpoint(43n);
        const current = await store.commitCarry(a, { state: 'stopping', heldReason: 'swap_unavailable' }, checkpoint);
        assert.equal(current.heldReason, 'swap_unavailable');
        const all = { pausedFrom: { state: 'held' as const, reason: 'cap_reached' as const }, resumeToken: 'test-resume',
          startedAt: a.createdAt, depositedMicro: 72000000n };
        // The allocation is immutable after insert (deploy spec v0.5, B14): commitCarry never writes it.
        const changed = await store.commitCarry(current, all, checkpoint);
        for (const key of ['pausedFrom', 'resumeToken', 'startedAt'] as const) assert.deepEqual(changed[key], all[key]);
        assert.equal(changed.depositedMicro, a.depositedMicro);
        const cleared = await store.commitCarry(changed, { pausedFrom: null, resumeToken: null, startedAt: null }, checkpoint);
        assert.equal(cleared.pausedFrom, null); assert.equal(cleared.resumeToken, null); assert.equal(cleared.startedAt, null);
        assert.deepEqual(await store.getAgent(a.agentId), cleared);
        await assert.rejects(store.commitCarry(a, {}, { ...checkpoint, ownQ: '98' }), StoreConflictError);
        assert.deepEqual(await store.getCarry(a.agentId), checkpoint);
        const event = { agentId: a.agentId, kind: 'held' as const, text: 'Stop waiting.', t: a.createdAt, signature: null, receipt: 'stop-wait' };
        assert.equal((await store.appendActivity(event)).seq, (await store.appendActivity(event)).seq);
      } finally { await lock.release(); await store.close(); }
      await assert.rejects(lock.check(), /lock_lost/);
    });

    it('pages activity newest first', async () => {
      const s = await make();
      const a = agent(`owner_d_${process.pid}_${n}`);
      await s.insertAgent(a);
      for (let i = 0; i < 5; i++) await s.appendActivity({ agentId: a.agentId, t: new Date(Date.UTC(2026, 11, 5, i)).toISOString(), kind: 'rebalanced', text: `r${i}`, signature: null });
      const p1 = await s.listActivity(a.agentId, null, 2);
      assert.deepEqual(p1.items.map((x) => x.text), ['r4', 'r3']);
      assert.ok(p1.nextCursor);
      const p3 = await s.listActivity(a.agentId, (await s.listActivity(a.agentId, p1.nextCursor, 2)).nextCursor, 2);
      assert.deepEqual(p3.items.map((x) => x.text), ['r0']);
      assert.equal(p3.nextCursor, null);
      await s.close();
    });

    it('sums active deposits per market for the 4lpha-wide cap; stale prepares do not count', async () => {
      const s = await make();
      const since = '2026-12-05T00:00:00.000Z';
      const before = await s.activeDepositsMicro('HYPE', since);
      await s.insertAgent(agent(`owner_e_${process.pid}_${n}`, { market: 'HYPE', depositedMicro: 70_000_000n }));
      await s.insertAgent(agent(`owner_f_${process.pid}_${n}`, { market: 'HYPE', depositedMicro: 30_000_000n }));
      await s.insertAgent(agent(`owner_g_${process.pid}_${n}`, { market: 'HYPE', state: 'stopped', stoppedAt: new Date().toISOString() }));
      await s.insertAgent(agent(`owner_h_${process.pid}_${n}`, { market: 'HYPE', state: 'preparing', startedAt: null, createdAt: '2026-12-04T00:00:00.000Z', depositedMicro: 2_000_000_000n }));
      await s.insertAgent(agent(`owner_i_${process.pid}_${n}`, { market: 'HYPE', state: 'preparing', startedAt: null, depositedMicro: 5_000_000n }));
      assert.equal((await s.activeDepositsMicro('HYPE', since)) - before, 105_000_000n);
      await s.close();
    });

    it('creates operations once and updates them only from the expected status', async () => {
      const s = await make();
      const op = {
        operationId: `op_${process.pid}_${n++}`,
        kind: 'deploy' as const,
        agentId: 'ag_x',
        owner: 'o',
        status: 'awaiting_signatures' as const,
        requestHash: 'cd'.repeat(32),
        baseline: { traderExists: false, positionAuthority: null, quoteCollateralRaw: null, latestTraderSignature: null, readAtSlot: '476921772' },
        transactions: [{ id: 'start-1', messageHash: 'ab'.repeat(32), lastValidBlockHeight: '300000000', signature: null, landed: false, error: null }],
        expiresAt: '2026-12-05T03:05:00.000Z',
        createdAt: '2026-12-05T03:00:00.000Z',
        updatedAt: '2026-12-05T03:00:00.000Z',
      };
      await s.insertOperation(op);
      await assert.rejects(s.insertOperation(op), StoreConflictError);
      const next = await s.updateOperation(op.operationId, 'awaiting_signatures', { status: 'submitted', transactions: op.transactions, updatedAt: '2026-12-05T03:01:00.000Z' });
      assert.equal(next.status, 'submitted');
      assert.equal(next.transactions[0]?.messageHash, 'ab'.repeat(32));
      assert.equal(next.requestHash, 'cd'.repeat(32));
      assert.equal(next.baseline.traderExists, false);
      await assert.rejects(s.updateOperation(op.operationId, 'awaiting_signatures', { status: 'confirmed', transactions: op.transactions, updatedAt: '2026-12-05T03:02:00.000Z' }), StoreConflictError);
      assert.equal(await s.getOperation('op_missing'), null);
      await s.close();
    });
  });
}

const shared = createMemoryStore();
suite('memory', async () => ({ ...shared, close: async () => {} }));

const pgUrl = process.env.TEST_DATABASE_URL;
if (pgUrl) suite('postgres', () => createPostgresStore(pgUrl));
else describe('store: postgres', () => it('skipped: set TEST_DATABASE_URL to a disposable database to run it', { skip: true }, () => {}));
