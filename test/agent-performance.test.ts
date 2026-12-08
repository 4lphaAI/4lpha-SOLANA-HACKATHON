import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentRecord } from '../src/store/types.ts';
import { createHash } from 'node:crypto';
import { valueRun, createAgentPerformance, liveDcaValuation, regimeValuation } from '../src/services/agent-performance.ts';
import { encodeDcaSession, type DcaSession } from '../src/store/dca-execution.ts';
import { startDcaFrame } from '../src/workers/futures-dca.ts';
import { archivedGridPnl } from '../src/venue/phoenix/archived-grid-pnl.ts';
import type { GridSession } from '../src/workers/grid-ledger.ts';
import { createPostgresStore } from '../src/store/postgres.ts';
import { createPostgresExecutionStore } from '../src/store/execution-postgres.ts';
import { initialCheckpoint } from '../src/store/carry.ts';
import pg from 'pg';

const start = '2026-12-06T00:00:00.000Z';
const end = '2026-12-06T01:10:00.000Z';
const a: AgentRecord = { agentId: 'ag_one', owner: 'owner', agentKey: 'key', portfolioIndex: 0, subaccountIndex: 0,
  market: 'SOL', state: 'running', heldReason: null, strategyId: 'grid', preset: 'custom', params: {},
  depositedMicro: 100_000_000n, createdAt: start, startedAt: start, stoppedAt: null, updatedAt: start };
const d = { opening: '150000000', slot: '12', signature: 'sig', executed: true };
const mark = { accountMicro: '178500000', slot: '150', at: end, terminal: true };
describe('deployment performance', () => {
  it('excludes existing owner capital and later transfers', () => {
    assert.deepEqual(valueRun(a, d, mark, 25_000_000n), { equityMicro: '103500000', pnlMicro: '3500000', valuationAt: end, final: false });
  });
  it('freezes a confirmed stopped run and keeps a loss signed', () => {
    assert.deepEqual(valueRun({ ...a, state: 'stopped', stoppedAt: end }, d, { ...mark, accountMicro: '135000000' }, -5_000_000n),
      { equityMicro: '90000000', pnlMicro: '-10000000', valuationAt: end, final: true });
    assert.equal(valueRun({ ...a, state: 'stopped', stoppedAt: end }, d, { ...mark, terminal: false }, 0n)?.final, false);
  });
  it('rejects missing cash-flow history and marks outside the deployment', () => {
    assert.equal(valueRun(a, d, mark, null), null);
    assert.equal(valueRun(a, d, { ...mark, slot: '11' }, 0n), null);
    assert.equal(valueRun({ ...a, stoppedAt: start }, d, mark, 0n), null);
    assert.equal(valueRun({ ...a, startedAt: null }, d, mark, 0n), null);
  });
  it('returns the confirmed allocation for a run whose journal contains no execution', () => {
    assert.equal(valueRun(a, { ...d, executed: false }, null, null)?.pnlMicro, '0');
    assert.equal(valueRun(a, { ...d, executed: false }, null, null)?.equityMicro, '100000000');
    assert.equal(valueRun(a, d, null, null), null);
  });
  it('recovers a legacy closed Grid only if every fill matches this run and the volumes reconcile', async () => {
    const s = { owner: 'owner', market: 'SOL', plan: { baseLotsDecimals: 2 },
      frame: { ledger: { startSlot: 100n, filledBuyLots: 10n, filledSellLots: 10n }, terminalSlot: 160n, observedSlot: 1000000n },
    } as unknown as GridSession;
    const trade = { slot: 140, marketSymbol: 'SOL', traderPdaIndex: 0, subaccountIndex: 0, signature: 'buy', baseLotsDelta: '0.1' };
    const rows = [trade, { ...trade, slot: 150, signature: 'sell', baseLotsDelta: '-0.1' }];
    const closed = { userPubkey: 'owner', traderPdaIndex: 0, subaccountIndex: 0, marketSymbol: 'SOL', positionId: 'p',
      openKey: { slot: 140 }, closeKey: { slot: 150 }, complete: true, netPnl: '-0.001533', entrySize: '0.1', exitSize: '0.1' };
    const client = { pda: { getTraderAddress: async () => 'main' }, api: {
      fetch: async () => Response.json({ data: rows, hasMore: false }),
      positions: () => ({ getUserPositions: async () => ({ data: [closed], hasMore: false }) }),
    } } as unknown as Parameters<typeof archivedGridPnl>[0];
    const attempts = ['buy', 'sell'].map(signature => ({ signature, placed: null }));
    assert.equal(await archivedGridPnl(client, s, attempts), -1533n);
    assert.equal(await archivedGridPnl(client, s, attempts.slice(0, 1)), null);
    closed.complete = false;
    assert.equal(await archivedGridPnl(client, s, attempts), null);
  });
});

it('joins two deployments of one owner to their own observations in Postgres', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const url = process.env.TEST_DATABASE_URL!;
  const store = await createPostgresStore(url);
  const pool = new pg.Pool({ connectionString: url });
  try {
    const journal = await createPostgresExecutionStore(pool);
    const read = createAgentPerformance(pool, store, { cashFlow: async () => 0n, archivedGrid: async () => null });
    for (const [i, account] of ['151000000', '147000000'].entries()) {
      const id = 'ag_perf_' + process.pid + '_' + i;
      const run: AgentRecord = { ...a, agentId: id, owner: 'perf-' + process.pid, strategyId: 'neutral-carry', state: 'stopped', stoppedAt: end };
      await store.insertAgent(run);
      await store.insertOperation({ agentId: id, owner: run.owner, operationId: 'op_' + id, kind: 'deploy', status: 'confirmed',
        requestHash: id, createdAt: start, updatedAt: start, expiresAt: start, observed: { openingQuoteMicro: '150000000', readAtSlot: '12' },
        baseline: { traderExists: true, positionAuthority: run.owner, quoteCollateralRaw: '100000000', latestTraderSignature: null, readAtSlot: '10' },
        intent: { agentKey: run.agentKey, positionAuthorityTarget: run.agentKey, depositMicro: '50000000', amountMicro: String(a.depositedMicro), generation: i + 1 },
        transactions: [{ id: 'start-1', messageHash: id, lastValidBlockHeight: '42', signature: id, landed: true, slot: '12', error: null }] });
      await journal.insertAttempt({ agentId: id, attemptKey: id, purpose: 'swap_in', intentId: id, step: 'swap', blockhash: id,
        lastValidBlockHeight: '150', feeBoundLamports: '0', signature: id, status: 'confirmed', slot: '50', error: null, createdAt: start, updatedAt: start });
      const cp = initialCheckpoint(50000000n);
      cp.valuation = { ...mark, accountMicro: account };
      await store.commitCarry(run, {}, cp);
      const metrics = await read(run);
      assert.equal(metrics?.pnlMicro, i ? '-3000000' : '1000000');
      assert.equal(metrics?.equityMicro, i ? '97000000' : '101000000');
      assert.equal(metrics?.final, true);
    }
  } finally { await pool.end(); await store.close(); }
});

it('Futures DCA: reads the hosted worker valuation only for the agent its live ledger belongs to', async () => {
  const dca: AgentRecord = { ...a, strategyId: 'futures-dca', depositedMicro: 20_000_000n };
  const valuation = { accountMicro: '19995130', slot: '478468459', at: end, terminal: false };
  const session = (over: Partial<DcaSession> = {}, frameOver: Record<string, unknown> = {}): DcaSession => ({
    deploymentId: 'agent-ag_one', agentId: 'ag_one', owner: 'owner', walletId: 'w', delegate: 'key', market: 'SOL', draft: {}, amountMicro: 20_000_000n,
    startSlot: 1n, baselineMicro: 0n, frame: { ...startDcaFrame({ version: 1 } as never, 1n), valuation, valuationContaminated: false, ...frameOver }, ...over });
  const pool = (s: DcaSession | null) => ({ async query(sql: string, params: unknown[]) {
    assert.deepEqual(params, ['agent-ag_one']);
    if (sql.includes('dca_worker_ledgers')) return { rows: s ? [{ checkpoint: encodeDcaSession(s) }] : [] };
    return { rows: [] };
  } }) as never;
  assert.deepEqual(await liveDcaValuation(pool(session()), dca), valuation);
  assert.equal(await liveDcaValuation(pool(null), dca), null, 'no worker ledger yet');
  assert.equal(await liveDcaValuation(pool(session({ delegate: 'other' })), dca), null, 'another agent key');
  assert.equal(await liveDcaValuation(pool(session({ amountMicro: 10_000_000n })), dca), null, 'another amount');
  assert.equal(await liveDcaValuation(pool(session({}, { valuationContaminated: true })), dca), null, 'a contaminated run');
  // valued like Grid: the account minus the owner's outside capital, net of transfers
  assert.deepEqual(valueRun(dca, { opening: '20000000', slot: '1', signature: 's', executed: true }, valuation, 0n),
    { equityMicro: '19995130', pnlMicro: '-4870', valuationAt: end, final: false });
});

it('Smart Switch: values the run from its current leg only, and not at all while flat or after foreign activity', async () => {
  const sw: AgentRecord = { ...a, strategyId: 'regime', market: 'BTC', depositedMicro: 20_000_000n };
  const carryV = { accountMicro: '19907042', slot: '478700000', at: '2026-12-07T19:10:00.000Z', terminal: false };
  const gridV = { accountMicro: '20010000', slot: '478600000', at: '2026-12-07T18:30:00.000Z', terminal: true };
  const leg = (no: number, over: Record<string, unknown> = {}, frame: Record<string, unknown> = {}) => {
    const data = JSON.stringify({ owner: 'owner', walletId: 'w', delegate: 'key', market: 'BTC', plan: {}, frame: { valuation: gridV, ...frame }, ...over });
    return { key: 'agent-ag_one-leg' + no, checkpoint: JSON.stringify({ version: 1, sha256: createHash('sha256').update(data).digest('hex'), data }) };
  };
  const pool = (rows: { key: string; checkpoint: string }[]) => ({ async query(sql: string, params: unknown[]) {
    assert.match(sql, /grid_worker_ledgers WHERE starts_with\(owner, \$1\)/);
    assert.deepEqual(params, ['agent-ag_one-leg']);
    return { rows };
  } }) as never;
  const store = (cp: Partial<ReturnType<typeof initialCheckpoint>> | null) => ({ getCarry: async () => cp ? { ...initialCheckpoint(0n), ...cp } : null }) as never;
  const mode = (m: 'flat' | 'grid' | 'carry', legNo = 1) => async () => ({ mode: m, legNo, leg: null });
  assert.deepEqual(await regimeValuation(pool([leg(1)]), store({ valuation: carryV }), sw, mode('carry')), carryV, 'carry mode: the carry checkpoint');
  assert.deepEqual(await regimeValuation(pool([leg(1)]), store({ valuation: carryV }), sw, mode('grid')), gridV, 'grid mode: the current leg');
  assert.equal(await regimeValuation(pool([leg(1)]), store({ valuation: carryV }), sw, mode('grid', 2)), null, 'grid mode: an older leg is not the current one');
  assert.equal(await regimeValuation(pool([leg(1)]), store(null), sw, mode('flat')), null, 'flat: a past leg is never shown, final or not');
  assert.equal(await regimeValuation(pool([leg(1)]), store({ valuation: null }), sw, mode('carry')), null, 'carry mode before the leg is valued');
  assert.equal(await regimeValuation(pool([leg(1)]), store({ valuation: carryV }), sw, async () => null), null, 'no worker state');
  assert.equal(await regimeValuation(pool([leg(1)]), store({ valuation: carryV, valuationContaminated: true }), sw, mode('grid')), null, 'carry leg latched');
  assert.equal(await regimeValuation(pool([leg(1, {}, { valuationContaminated: true })]), store({ valuation: carryV }), sw, mode('carry')), null, 'grid leg latched');
  assert.equal(await regimeValuation(pool([leg(1, { delegate: 'other' })]), store(null), sw, mode('grid')), null, 'another key\'s leg is ignored');
});

it('keeps a final valuation of a stopped run instead of re-reading Phoenix every time; a running run is re-read', async () => {
  let flows = 0;
  const pool = { async query() { return { rows: [{ opening: '150000000', slot: '12', signature: 'sig', executed: true }] }; } } as never;
  const store = { async getCarry() { return { valuation: { ...mark, accountMicro: '151000000', terminal: true } }; } } as never;
  const read = createAgentPerformance(pool, store, { cashFlow: async () => { flows++; return 0n; }, archivedGrid: async () => null });
  const stopped: AgentRecord = { ...a, agentId: 'ag_final', strategyId: 'neutral-carry', state: 'stopped', stoppedAt: end, updatedAt: end };
  const first = await read(stopped);
  assert.equal(first?.final, true);
  assert.equal(first?.pnlMicro, '1000000');
  await read(stopped);
  await read(stopped);
  assert.equal(flows, 1, 'the final value is read once');
  const running: AgentRecord = { ...a, agentId: 'ag_live', strategyId: 'neutral-carry', state: 'running', updatedAt: end };
  assert.equal((await read(running))?.final, false);
  assert.equal(flows, 2);
});