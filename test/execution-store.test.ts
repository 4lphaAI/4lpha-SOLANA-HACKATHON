// The execution journal and agent-wallet registry, for every implementation. Postgres runs only when
// TEST_DATABASE_URL is set (a disposable database); by default the suite is offline (memory only).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import pg from 'pg';
import { createMemoryExecutionStore, type ExecutionStore, ExecutionStoreConflict, type TxAttempt } from '../src/store/execution.ts';
import { createPostgresExecutionStore } from '../src/store/execution-postgres.ts';

let n = 0;
/** Unique per run, so a reused disposable database never mixes runs. */
const RUN = `${process.pid}-${Date.now()}`;
function attempt(agentId: string, over: Partial<TxAttempt> = {}): TxAttempt {
  n++;
  const t = new Date(Date.UTC(2026, 11, 5, 0, 0, n)).toISOString();
  return {
    attemptKey: `${RUN}-${n}-${'a'.repeat(40)}`, agentId, purpose: 'exit_order', intentId: `i${n}`, step: 'close_position',
    blockhash: 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi', lastValidBlockHeight: '2000', feeBoundLamports: '25000',
    signature: null, status: 'prepared', slot: null, error: null, createdAt: t, updatedAt: t, ...over,
  };
}

function suite(name: string, make: () => Promise<ExecutionStore>) {
  describe(`execution store: ${name}`, () => {
    it('journals a key once and moves it only by compare-and-set', async () => {
      const s = await make();
      const a = attempt(`ag-${name}-${RUN}-1`);
      await s.insertAttempt(a);
      await assert.rejects(s.insertAttempt(a), ExecutionStoreConflict);
      await assert.rejects(s.updateAttempt(a.attemptKey, 'sending', { status: 'confirmed' }), ExecutionStoreConflict);
      const sending = await s.updateAttempt(a.attemptKey, 'prepared', { status: 'sending', signature: `sig-${a.attemptKey}` });
      assert.equal(sending.status, 'sending');
      assert.equal(sending.signature, `sig-${a.attemptKey}`);
      const done = await s.updateAttempt(a.attemptKey, 'sending', { status: 'confirmed', slot: '1000' });
      assert.equal(done.slot, '1000');
      assert.equal((await s.getAttempt(a.attemptKey))?.status, 'confirmed');
    });

    it('rejects a reused Grid action id after settlement even with a new message hash', async () => {
      const s = await make();
      const agentId = 'grid-action-' + name + RUN;
      const grid = { purpose: 'grid_place', step: 'place', intentId: 'place-1', gridCheckpoint: '{}' } as const;
      const first = attempt(agentId, grid);
      await s.insertAttempt(first);
      await s.updateAttempt(first.attemptKey, 'prepared', { status: 'abandoned' });
      const retry = attempt(agentId, grid);
      assert.notEqual(retry.attemptKey, first.attemptKey);
      await assert.rejects(s.insertAttempt(retry), ExecutionStoreConflict);
      await s.insertAttempt(attempt(agentId + '-other', grid));
    });

    it('round trips the prepared Grid checkpoint and settled identities without integer loss', async () => {
      const s = await make();
      const a = attempt(`grid-${name}-${RUN}`, { purpose: 'grid_place', step: 'place',
        gridCheckpoint: '{"ledger":{"nextClientOrderId":"1208925819614629174706176"}}' });
      await s.insertAttempt(a);
      assert.equal((await s.getAttempt(a.attemptKey))?.gridCheckpoint, a.gridCheckpoint);
      const placed = [{ clientOrderId: '1208925819614629174706176', orderSeq: '18446744073709551612' }];
      await s.updateAttempt(a.attemptKey, 'prepared', { status: 'sending', signature: 'grid-' + a.attemptKey });
      await s.updateAttempt(a.attemptKey, 'sending', { status: 'confirmed', slot: '20', placed });
      assert.deepEqual((await s.getAttempt(a.attemptKey))?.placed, placed);
    });

    it('lists by agent and status, oldest first', async () => {
      const s = await make();
      const agentId = `ag-${name}-${RUN}-2`;
      const a1 = attempt(agentId, { status: 'confirmed', signature: `sig-${RUN}-${n}-c1`, slot: '900' });
      const a2 = attempt(agentId, { status: 'sending', signature: `sig-${RUN}-${n}` });
      const other = attempt(`ag-${name}-${RUN}-other`, { status: 'sending', signature: `sig-${RUN}-${n}-o` });
      for (const a of [a2, a1, other]) await s.insertAttempt(a);
      const open = await s.listAttempts({ agentId, statuses: ['confirmed', 'sending'] });
      assert.deepEqual(open.map((a) => a.attemptKey), [a1.attemptKey, a2.attemptKey]);
      assert.deepEqual((await s.listAttempts({ agentId, statuses: ['unknown'] })).length, 0);
    });

    it('holds at most one open attempt per agent (prepared, sending or unknown), across processes (audit C2)', async () => {
      const s = await make();
      const agentId = `ag-${name}-${RUN}-open`;
      const first = attempt(agentId);
      await s.insertAttempt(first);
      await assert.rejects(s.insertAttempt(attempt(agentId)), ExecutionStoreConflict);
      await s.insertAttempt(attempt(`ag-${name}-${RUN}-open-other`));
      await s.updateAttempt(first.attemptKey, 'prepared', { status: 'abandoned' });
      await s.insertAttempt(attempt(agentId));
    });

    it('reports the highest settled slot of an agent', async () => {
      const s = await make();
      const agentId = `ag-${name}-${RUN}-slot`;
      assert.equal(await s.maxSettledSlot(agentId), null);
      await s.insertAttempt(attempt(agentId, { status: 'confirmed', signature: `sig-${RUN}-${n}-s1`, slot: '1200' }));
      await s.insertAttempt(attempt(agentId, { status: 'failed_on_chain', signature: `sig-${RUN}-${n}-s2`, slot: '1300' }));
      await s.insertAttempt(attempt(agentId, { status: 'expired', signature: `sig-${RUN}-${n}-s3`, slot: null }));
      assert.equal(await s.maxSettledSlot(agentId), 1300n);
    });

    it('counts fees only for attempts that were signed', async () => {
      const s = await make();
      const agentId = `ag-${name}-${RUN}-3`;
      await s.insertAttempt(attempt(agentId, { status: 'prepared', feeBoundLamports: '7' }));
      await s.insertAttempt(attempt(agentId, { status: 'refused', feeBoundLamports: '7' }));
      await s.insertAttempt(attempt(agentId, { status: 'confirmed', signature: `sig-${RUN}-${n}-c`, feeBoundLamports: '10' }));
      await s.insertAttempt(attempt(agentId, { status: 'expired', signature: `sig-${RUN}-${n}-e`, feeBoundLamports: '5' }));
      assert.equal(await s.feeSpentLamports(agentId, '2026-01-01T00:00:00.000Z'), 15n);
      assert.equal(await s.feeSpentLamports(agentId, '2030-01-01T00:00:00.000Z'), 0n);
    });

    it('stores one wallet per owner; a second insert returns the first', async () => {
      const s = await make();
      const owner = `owner-${name}-${RUN}-${n++}`;
      const first = await s.insertAgentWallet({ owner, walletId: `w-${owner}-1`, address: `addr-${owner}-1` });
      const second = await s.insertAgentWallet({ owner, walletId: `w-${owner}-2`, address: `addr-${owner}-2` });
      assert.deepEqual(second, first);
      assert.deepEqual(await s.getAgentWallet(owner), first);
    });
  });
}

suite('memory', async () => createMemoryExecutionStore());

const pgUrl = process.env.TEST_DATABASE_URL;
if (pgUrl) {
  const pool = new pg.Pool({ connectionString: pgUrl, max: 2 });
  suite('postgres', () => createPostgresExecutionStore(pool));
  process.on('beforeExit', () => void pool.end());
} else {
  describe('execution store: postgres', () => it('skipped: set TEST_DATABASE_URL to a disposable database to run it', { skip: true }, () => {}));
}
