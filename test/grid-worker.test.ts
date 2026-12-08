import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { it } from 'node:test';
import pg from 'pg';
import { EventEmitter } from 'node:events';
import { approvedDraft, rebuildPlan, WorkerRefusal } from '../scripts/lib/grid-plan.ts';
import { checkWorkerJournal, checkWorkerWallet, dryGridOutcome, gridArgs, gridDelay, gridLock, gridStatus, prepareGridSession, previewText,
  liveGridExecute, readGridAttempt, retryGridFileWrites, runGridLoop, unjournaledStepOutcome, watchGridConnection, withGridLocks, workerRpc } from '../scripts/lib/grid-worker.ts';
import { openFileJournal, SmokeRefusal } from '../scripts/lib/executor-smoke.ts';
import { prepareGridDecision } from '../src/store/grid-execution.ts';
import { createMemoryExecutionStore, type TxAttempt } from '../src/store/execution.ts';
import { fileGridLedger, postgresGridLedger, renameJournal, type GridSession } from '../src/workers/grid-ledger.ts';
import { requestGrid, startGrid, tickGrid, workerState, type GridDeps, type GridFrame, type JournalOutcome } from '../src/workers/grid.ts';
import { SCHEMA_SQL } from '../src/store/postgres.ts';
import { ORDER_TTL_SLOTS, RECONCILE_GRACE_TICKS } from '../src/strategies/grid/config.ts';
import type { GridAction, GridObservation } from '../src/strategies/grid/io.ts';
import type { VenueMarket } from '../src/venue/phoenix/types.ts';

const draft = approvedDraft({ strategyId: 'grid', market: 'SOL', preset: null, amountMicro: '100000000',
  params: { leverage: 1 }, range: { lowerPrice: '90', upperPrice: '110', gridCount: 4 }, stops: { lowerPrice: '80', upperPrice: '120' } });
const vm = { symbol: 'SOL', status: 'active', baseLotsDecimals: 2, tickSize: 100, takerFeeBps: 3.5, makerFeeBps: 0.5,
  maxLeverage: 25, leverageTiers: [{ maxSizeBaseLots: 100000, maxLeverage: 25 }], openInterestCapLots: 100000n,
  openInterestLots: 0n, isolatedOnly: false, maintenanceBps: 5000 } satisfies VenueMarket;
const plan = rebuildPlan(draft, vm, '100');
const owner = '11111111111111111111111111111111';
const session = (frame: GridFrame): GridSession => ({ owner, delegate: 'agent', walletId: 'wallet', plan, market: 'SOL', frame });

function harness(initialEquity: bigint | null = 130_000_000n) {
  const state = workerState(startGrid(plan, 900n, initialEquity));
  const logs: string[] = [];
  const actions: GridAction[] = [];
  const saved: GridFrame[] = [];
  const journal = new Map<string, JournalOutcome>();
  const reads = { slot: 1000n, mark: 10000n, equity: initialEquity, now: 1000,
    orders: [] as GridObservation['orders'][number][], positions: [] as GridObservation['positions'][number][],
    stops: [] as GridObservation['stops'][number][], fills: [] as GridObservation['fills'][number][] };
  const deps: GridDeps = { market: 'SOL', plan, watchdogMs: 120000, now: () => reads.now,
    log: line => logs.push(line), killSwitch: () => false,
    async chain() { return { observedSlot: reads.slot, orders: reads.orders, positions: reads.positions, stops: reads.stops,
      accountEquityMicro: reads.equity, bestBidTicks: reads.mark - 10n, bestAskTicks: reads.mark + 10n }; },
    async book(s) { return { bestBidTicks: s.bestBidTicks, bestAskTicks: s.bestAskTicks }; },
    async prices() { return { markTicks: reads.mark, oracleTicks: reads.mark, asOfMs: reads.now }; },
    async history(cursor) {
      const index = reads.fills.findIndex(f => f.fillId === cursor);
      return { fills: reads.fills.slice(index + 1), historyComplete: true, fillCursor: reads.fills.at(-1)?.fillId ?? cursor };
    },
    async statuses(ids) { return ids.map(orderSeq => ({ orderSeq, status: 'unknown', filledLots: 0n })); },
    async caps() { return { venueMarket: vm, platformUsedMicro: 0n }; },
    async attempt(id) { return journal.get(id) ?? { outcome: { kind: 'none' }, confirmedSlot: null }; },
    async save(f) { saved.push(structuredClone(f)); },
    async execute(action) {
      const before = saved.at(-1);
      assert.deepEqual(before?.action, action);
      assert.equal(before?.ledger.inFlight?.actionId, action.actionId);
      actions.push(action);
      const placed = [];
      switch (action.kind) {
        case 'place':
          for (const o of action.orders) {
            const orderSeq = o.clientOrderId + 100n;
            placed.push({ clientOrderId: o.clientOrderId, orderSeq });
            reads.orders.push({ ...o, orderSeq, remainingLots: o.lots, symbol: 'SOL' });
          }
          break;
        case 'place_stop': reads.stops = [{ symbol: 'SOL', side: action.side, triggerTicks: action.triggerTicks }]; break;
        case 'grid_stop': {
          const lots = reads.positions.find(p => p.symbol === 'SOL')?.lots ?? 0n;
          if (lots) reads.fills.push({ fillId: 'exit-' + action.actionId, symbol: 'SOL', slot: reads.slot,
            orderSeq: null, side: lots > 0n ? 'sell' : 'buy', priceTicks: reads.mark, lots: lots > 0n ? lots : -lots,
            baseLotsAfter: 0n, tradeType: 'trade' });
          reads.orders = [];
          reads.positions = [];
          break;
        }
        case 'cancel_stops': reads.stops = []; break;
        case 'cancel_orders': reads.orders = []; break;
        case 'cancel_by_id': reads.orders = reads.orders.filter(o => !action.orders.some(c => c.orderSeq === o.orderSeq)); break;
      }
      const report: JournalOutcome = { outcome: { kind: 'confirmed', actionId: action.actionId, placed }, confirmedSlot: reads.slot };
      journal.set(action.actionId, report);
      return report;
    },
  };
  return { state, deps, reads, actions, saved, logs, journal, async tick() {
    await tickGrid(deps, state);
    reads.slot++;
  } };
}

it('rebuilds only the exact normalized prices, amount, leverage and grid count; CLI defaults to dry and needs a deploy slot', () => {
  assert.equal(plan.lotsPerLevel, 25n);
  assert.throws(() => rebuildPlan({ ...draft, stops: { ...draft.stops, lowerPrice: '80.001' } }, vm, '100'));
  assert.throws(() => rebuildPlan({ ...draft, range: { ...draft.range, upperPrice: '110.03' } }, vm, '100'));
  assert.throws(() => approvedDraft({ ...draft, params: { leverage: 2 } }));
  assert.throws(() => approvedDraft({ ...draft, lotsPerLevel: 50 }));
  const args = ['--plan=test.json', '--owner=' + owner, '--agent-wallet=wallet'];
  assert.throws(() => gridArgs(args));
  assert.equal(gridArgs([...args, '--start-slot=1']).live, false);
  assert.equal(gridArgs([...args, '--start-slot=1']).interval, 15000);
});

it('each failed read skips the decision, persistence and send and retains the control', async () => {
  for (const stage of ['attempt', 'chain', 'book', 'prices', 'history', 'statuses', 'caps'] as const) {
    const h = harness();
    const l = h.state.frame.ledger;
    h.state.frame = { ...h.state.frame, ledger: { ...l, inFlight: { actionId: 'prior', kind: 'cancel_orders' },
      slots: [{ s: 'resting', side: 'buy', orderSeq: 42n, levelFilled: 0n, levelLots: 25n,
        missingTicks: RECONCILE_GRACE_TICKS - 1, expiresAtSlot: 4000n }, ...l.slots.slice(1)] } };
    const old = structuredClone(h.state.frame);
    h.deps[stage] = async () => { throw new Error('private upstream detail'); };
    requestGrid(h.state, 'pause');
    await h.tick();
    assert.deepEqual(h.state.frame, old, stage);
    assert.equal(h.saved.length, 0, stage);
    assert.equal(h.actions.length, 0, stage);
    assert.equal(h.state.request, 'pause', stage);
    assert.match(h.logs[0]!, /failed at/);
  }
  const h = harness();
  h.deps.history = async () => ({ fills: [], historyComplete: false, fillCursor: 'partial' });
  await h.tick();
  assert.equal(h.saved.length, 0);
});

it('uses the deploy slot and persists the cursor even on a no-action tick', async () => {
  const h = harness();
  requestGrid(h.state, 'pause');
  h.reads.fills.push({ fillId: '0001', symbol: 'SOL', slot: 900n, orderSeq: 1n, side: 'buy', priceTicks: 9500n,
    lots: 25n, baseLotsAfter: 25n, tradeType: 'trade' });
  await h.tick();
  assert.equal(h.saved.length, 1);
  assert.equal(h.saved[0]?.ledger.fillCursor, '0001');
  assert.equal(h.saved[0]?.ledger.filledBuyLots, 0n);
  assert.equal(h.saved[0]?.ledger.phase, 'paused');
  assert.equal(h.actions.length, 0);
});

it('commits the ledger and decision journal before calling the executor; failed commit sends nothing', async () => {
  const h = harness();
  const writes: boolean[] = [];
  const save = h.deps.save;
  h.deps.save = async (f, decision) => { writes.push(decision === true); await save(f); };
  await h.tick();
  assert.deepEqual(writes, [true, false]);
  assert.equal(h.actions.length, 1);
  const failed = harness();
  const old = failed.state.frame;
  failed.deps.save = async () => { throw new Error('disk full'); };
  await failed.tick();
  assert.equal(failed.actions.length, 0);
  assert.equal(failed.state.frame, old);
  assert.equal(failed.state.halted, true);
});

it('reads the in-flight action from the journal, rejects an older chain slot and ignores a stale immediate outcome', async () => {
  const h = harness();
  await h.tick();
  const id = h.actions[0]!.actionId;
  const settled = h.journal.get(id)!;
  const keys: string[] = [];
  h.state.frame = { ...h.state.frame, immediate: { outcome: { kind: 'failed', actionId: id, reason: 'refused' }, confirmedSlot: null } };
  h.deps.attempt = async key => { keys.push(key); return { ...settled, confirmedSlot: 1010n }; };
  const chain = h.deps.chain;
  h.deps.chain = async min => { assert.equal(min, 1010n); return chain(min); };
  const old = h.state.frame;
  await h.tick();
  assert.equal(h.state.frame, old);
  h.reads.slot = 1010n;
  await h.tick();
  assert.deepEqual(keys, [id, id]);
  assert.ok(h.state.frame.ledger.slots.some(s => s.s === 'resting' && s.orderSeq === 101n));
});

it('subtracts the fixed owner baseline from chain equity and leaves either unknown input unknown', async () => {
  const h = harness();
  assert.equal(h.state.frame.baseline, 30_000_000n);
  h.reads.equity = 119_000_000n;
  await h.tick();
  assert.equal(h.state.frame.ledger.stopReason, 'equity_stop');
  for (const baselineKnown of [true, false]) {
    const h = harness(baselineKnown ? 130_000_000n : null);
    h.reads.equity = baselineKnown ? null : 1n;
    await h.tick();
    assert.equal(h.state.frame.ledger.stopReason, null);
  }
});

it('recovers the exact executor row from disk, including placement identity and confirmation slot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'grid-reconcile-'));
  try {
    const path = join(dir, 'execution.json');
    const h = harness();
    await h.tick();
    const f = h.saved[0]!;
    const row: TxAttempt = { agentId: 'g', intentId: f.action!.actionId, step: 'place', purpose: 'grid_place', attemptKey: 'test-message',
      blockhash: 'test', signature: null, slot: null, error: null, status: 'prepared', lastValidBlockHeight: '100', feeBoundLamports: '0',
      createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() };
    const store = await openFileJournal(path);
    await prepareGridDecision(store, row, f.action!, plan, f.ledger);
    await store.updateAttempt(row.attemptKey, 'prepared', { status: 'sending', signature: 'offline-only' });
    await store.updateAttempt(row.attemptKey, 'sending', { status: 'confirmed', slot: '1010', placed: [{ clientOrderId: '1', orderSeq: '101' }] });
    await store.insertAttempt({ ...row, status: 'expired', attemptKey: 'unrelated', intentId: 'other', createdAt: new Date(20).toISOString() });
    const recovered = await openFileJournal(path);
    assert.deepEqual(await readGridAttempt(recovered, 'g', row.intentId, f, async () => true), {
      confirmedSlot: 1010n, outcome: { kind: 'confirmed', actionId: row.intentId, placed: [{ clientOrderId: 1n, orderSeq: 101n }] } });
    await assert.rejects(readGridAttempt(recovered, 'g', 'other', f, async () => true));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('rechecks caps at the current mark and blocks the first placement', async () => {
  const h = harness();
  // Same empty line. The upper stop fits at 100 but exceeds 1.9x at a mark of 99.
  h.deps.plan = rebuildPlan({ ...draft, stops: { ...draft.stops, upperPrice: '189' } }, vm, '100');
  h.state.frame = startGrid(h.deps.plan, 900n, 130_000_000n);
  h.reads.mark = 9900n;
  await h.tick();
  assert.equal(h.state.frame.ledger.heldReason, 'needs_review');
  assert.equal(h.actions.length, 0);
});

it('rings on each failed read, backs off to four intervals and resumes protective ticks without a command', async () => {
  const h = harness();
  const read = h.deps.chain;
  h.deps.chain = async () => { throw new Error('private upstream detail'); };
  for (let i = 0; i < 5; i++) {
    await h.tick();
    assert.match(h.logs[i]!, /^WATCHDOG: .*chain snapshot.*\x07$/);
    assert.doesNotMatch(h.logs[i]!, /private/);
    assert.equal(gridDelay(1000, h.state.failures), i === 0 ? 2000 : 4000);
  }
  assert.equal(h.saved.length, 0);
  assert.equal(h.state.halted, false);
  h.deps.chain = async min => { h.reads.now += h.deps.watchdogMs; return read(min); };
  await h.tick();
  assert.equal(h.saved.length, 0);
  assert.equal(h.state.halted, false);
  h.deps.chain = read;
  h.reads.positions.push({ symbol: 'SOL', lots: 1n });
  await h.tick();
  assert.equal(h.actions[0]?.kind, 'place_stop');
  assert.equal(gridDelay(1000, h.state.failures), 1000);
});

it('observes a full terminal TTL across restart, alerts on late orders or positions and ignores expired orders', async () => {
  const h = harness();
  requestGrid(h.state, 'stop');
  await h.tick();
  assert.equal(h.state.frame.terminalSlot, 1000n);
  h.reads.orders.push({ symbol: 'BTC', orderSeq: 3n, side: 'sell', priceTicks: 4n, remainingLots: 6n, lastValidSlot: 1200n });
  await h.tick();
  const restarted = workerState(structuredClone(h.state.frame));
  h.reads.slot = 1000n + ORDER_TTL_SLOTS - 1n;
  await tickGrid(h.deps, restarted);
  assert.equal(restarted.finished, false);
  assert.equal(h.logs.filter(x => x.startsWith('ALERT')).length, 1);
  h.reads.slot++;
  h.reads.positions = [{ symbol: 'SOL', lots: 1n }];
  await tickGrid(h.deps, restarted);
  assert.equal(restarted.finished, true);
  assert.equal(h.logs.filter(x => x.startsWith('ALERT')).length, 2);
  assert.equal(h.actions.length, 0);
});

it('discards hung reads after the deadline and finishes an already started send before processing Stop', async () => {
  const h = harness();
  const original = h.deps.chain;
  h.deps.watchdogMs = 15;
  h.deps.chain = () => new Promise(() => {});
  await h.tick();
  assert.equal(h.state.halted, false);
  assert.equal(h.state.failures, 1);
  assert.equal(h.saved.length, 0);
  h.deps.chain = original;
  h.deps.watchdogMs = 120000;
  requestGrid(h.state, 'resume');
  const execute = h.deps.execute;
  h.deps.execute = async (a, f) => {
    requestGrid(h.state, 'stop');
    await tickGrid(h.deps, h.state); // must not reenter
    assert.equal(h.actions.length, 0);
    return execute(a, f);
  };
  await h.tick();
  assert.equal(h.state.request, 'stop');
  h.deps.execute = execute;
  await h.tick();
  assert.deepEqual(h.actions.map(a => a.kind), ['place', 'grid_stop']);
});

it('offline foreground dry run places, binds, fills, protects, refills, then stops and completes the watch', async t => {
  const h = harness();
  for (let i = 0; i < 5; i++) await h.tick();
  const buy = h.reads.orders.find(o => o.priceTicks === 9500n)!;
  h.reads.orders = h.reads.orders.filter(o => o !== buy);
  h.reads.mark = 9600n;
  h.reads.positions = [{ symbol: 'SOL', lots: buy.remainingLots }];
  h.reads.fills.push({ fillId: 'buy-fill', symbol: 'SOL', slot: h.reads.slot, orderSeq: buy.orderSeq, side: 'buy',
    priceTicks: buy.priceTicks, lots: buy.remainingLots, baseLotsAfter: buy.remainingLots, tradeType: 'trade' });
  await h.tick();
  assert.equal(h.state.frame.ledger.filledBuyLots, 25n);
  assert.equal(h.actions.at(-1)?.kind, 'place_stop');
  await h.tick();
  const refill = h.actions.at(-1);
  assert.ok(refill?.kind === 'place');
  assert.deepEqual(refill.orders.map(o => [o.side, o.lots, o.priceTicks]), [['sell', 25n, 10000n]]);
  requestGrid(h.state, 'stop');
  await h.tick();
  await h.tick();
  await h.tick();
  h.reads.slot = h.state.frame.terminalSlot! + ORDER_TTL_SLOTS;
  await h.tick();
  assert.deepEqual(h.actions.map(a => a.kind), ['place', 'place', 'place', 'place', 'place_stop', 'place', 'grid_stop', 'cancel_stops']);
  assert.ok(h.state.finished);
  t.diagnostic(h.logs.join('\n'));
});

it('file checkpoint survives reopening with exact bigints, opaque cursor and isolated dry state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'grid-ledger-test-'));
  try {
    const h = harness();
    await h.tick();
    const s = session(h.state.frame);
    const store = fileGridLedger(dir, owner, false);
    await store.save(s, true);
    assert.deepEqual(await fileGridLedger(dir, owner, false).load(), s);
    const live = fileGridLedger(dir, owner, true);
    assert.equal(await live.load(), null);
    assert.deepEqual(await live.load(true), s);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('Postgres decision and ledger roll back together; a second worker cannot acquire the owner', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const db = await pool.connect();
  const other = await pool.connect();
  try {
    const h = harness();
    await h.tick();
    const s = { ...session(h.state.frame), owner: 'worker-' + process.pid };
    await db.query(SCHEMA_SQL);
    const store = await postgresGridLedger(db, s.owner, true);
    await assert.rejects(postgresGridLedger(other, s.owner, true));
    await store.save(s, true);
    await assert.rejects(store.save({ ...s, frame: { ...s.frame, observedSlot: 9999n } }, true));
    assert.deepEqual(await store.load(), s);
    assert.equal(await store.otherAllocations('SOL') >= 0n, true);
  } finally { db.release(true); other.release(true); await pool.end(); }
});

const args = gridArgs(['--plan=approved.json', '--owner=' + owner, '--agent-wallet=wallet', '--start-slot=900']);
const sampleRow: TxAttempt = { agentId: 'g', intentId: 'old', step: 'place', purpose: 'grid_place', attemptKey: 'key',
  blockhash: 'offline', signature: null, slot: null, error: null, status: 'prepared', lastValidBlockHeight: '100', feeBoundLamports: '0',
  createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() };

function startup() {
  const view = { delegate: 'agent', traderAddress: owner, observedSlot: 901n, positions: [] as GridObservation['positions'][number][],
    allConditionalCount: 0, orders: [], accountEquityMicro: plan.amountMicro };
  const trader = { authority: owner, positionAuthority: 'agent', disablePositionAuthoritySwap: true, spotCollaterals: [] as { balance: bigint }[] };
  const mark = { markPrice: '100', asOf: new Date(1000).toISOString() };
  const reads = { async chain() { return view; }, async trader() { return trader; }, async market() { return vm; },
    async mark() { return mark; }, now: () => 1000 };
  const saved: { current: GridSession | null; preview: GridSession | null } = { current: null, preview: null };
  const store = { async load(preview = false) { return preview ? saved.preview : saved.current; },
    async save() { assert.fail('preflight wrote a decision'); }, async otherAllocations() { return 0n; } };
  return { view, trader, mark, saved, run: (live = false) => prepareGridSession({ ...args, live }, draft, store, reads) };
}

it('startup requires a matching dry preview, fixed plan and deployment identity', async () => {
  const f = startup();
  await assert.rejects(f.run(true), /dry preview/);
  const { session } = await f.run();
  f.saved.preview = session;
  assert.deepEqual((await f.run(true)).session.plan, plan);
  f.saved.preview = { ...session, plan: { ...plan, lotsPerLevel: 999n } };
  await assert.rejects(f.run(true), /Approved numbers differ/);
  f.saved.current = { ...session, walletId: 'different' };
  await assert.rejects(f.run(), /Deployment identity differs from journal/);
});

it('startup refuses enabled swaps, spot collateral and a non-flat account', async () => {
  const f = startup();
  f.trader.disablePositionAuthoritySwap = false;
  await assert.rejects(f.run(), /swaps disabled/);
  f.trader.disablePositionAuthoritySwap = true;
  f.trader.spotCollaterals.push({ balance: 1n });
  await assert.rejects(f.run(), /delegated USDC/);
  f.trader.spotCollaterals = [];
  f.view.positions.push({ symbol: 'SOL', lots: 1n });
  await assert.rejects(f.run(), /flat account/);
});

it('startup checks the open journal row and the registered wallet, including racing inserts', async () => {
  const journal = createMemoryExecutionStore();
  await journal.insertAttempt(sampleRow);
  await assert.rejects(checkWorkerJournal(journal, 'g', harness().state.frame, true), /Unmatched open/);
  await journal.insertAgentWallet({ owner, address: 'agent', walletId: 'wrong' });
  await assert.rejects(checkWorkerWallet(journal, owner, 'agent', 'wallet', 'agent'), /Registered Privy/);
  await assert.rejects(checkWorkerWallet({ ...journal, async getAgentWallet() { return null; } }, owner, 'agent', 'wallet', 'agent'), /registry mismatch/);
});

it('sizing and tick reads accept 5000 ms of future skew and report 5001 ms', async () => {
  const f = startup();
  f.mark.asOf = new Date(6000).toISOString();
  const { session } = await f.run();
  assert.match(previewText(session, 4000), /sizing mark 100 USD \| preview age 3 s/);
  f.mark.asOf = new Date(6001).toISOString();
  await assert.rejects(f.run(), /ahead by 5001 ms/);
  const h = harness();
  const prices = await h.deps.prices();
  assert.ok(prices);
  h.deps.prices = async () => ({ ...prices, asOfMs: 6001 });
  await h.tick();
  assert.match(h.logs[0]!, /ahead by 5001 ms/);
  assert.equal(h.saved.length, 0);
  h.deps.prices = async () => ({ ...prices, asOfMs: 6000 });
  await h.tick();
  assert.equal(h.actions.length, 1);
});

it('live requires SOLANA_RPC_URL and only the dry fallback warns; npm loads the optional env file', async () => {
  const logs: string[] = [];
  const out = (s: string) => logs.push(s);
  assert.throws(() => workerRpc(true, null, out), /SOLANA_RPC_URL/);
  assert.equal(workerRpc(false, null, out), 'https://api.mainnet-beta.solana.com');
  assert.match(logs.join(''), /WARNING.*public/i);
  assert.equal(workerRpc(true, 'https://rpc.example.test', out), 'https://rpc.example.test');
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts['grid:worker'], 'node --env-file-if-exists=.env scripts/grid-worker.ts');
});

it('abandons a pre-journal busy refusal only after a clear reconciliation; a matching row wins', async () => {
  const h = harness();
  h.deps.execute = async () => ({ outcome: { kind: 'open' }, confirmedSlot: null });
  await h.tick();
  const f = h.state.frame;
  const id = f.action!.actionId;
  const journal = createMemoryExecutionStore();
  await assert.rejects(readGridAttempt(journal, 'g', id, f, async () => false), /unsettled/);
  const read = () => readGridAttempt(journal, 'g', id, f, async () => true);
  assert.deepEqual((await read()).outcome, { kind: 'failed', actionId: id, reason: 'abandoned' });
  await journal.insertAttempt({ ...sampleRow, intentId: id, status: 'sending' });
  assert.deepEqual((await read()).outcome, { kind: 'open' });
});

it('reports unknown equity in status and on tick 20 with an open position; known equity resets the streak', async () => {
  const h = harness();
  h.reads.equity = null;
  h.reads.positions.push({ symbol: 'SOL', lots: 1n });
  for (let i = 0; i < 19; i++) await h.tick();
  assert.match(gridStatus(h.state), /equity unknown/);
  assert.match(h.logs.at(-1)!, /equity unknown/);
  assert.equal(h.logs.filter(s => s.startsWith('WATCHDOG:')).length, 0);
  await h.tick();
  assert.match(h.logs.join('\n'), /WATCHDOG: equity unknown for 20 ticks/);
  assert.equal(h.state.halted, false);
  h.reads.equity = 130_000_000n;
  await h.tick();
  assert.equal(h.state.unknownTicks, 0);
  assert.doesNotMatch(gridStatus(h.state), /equity unknown/);
  h.reads.equity = null;
  h.reads.positions = [];
  await h.tick();
  assert.equal(h.state.unknownTicks, 0);
});

it('kill switch cancels resting orders, blocks placements and still protects a position', async () => {
  const h = harness();
  await h.tick();
  h.deps.killSwitch = () => true;
  await h.tick();
  assert.equal(h.actions.at(-1)?.kind, 'cancel_orders');
  await h.tick();
  assert.equal(h.actions.length, 2);
  h.reads.positions = [{ symbol: 'SOL', lots: 1n }];
  await h.tick();
  assert.equal(h.actions.at(-1)?.kind, 'place_stop');
});

it('bounded dry preview executes exactly five fake ticks', async t => {
  const h = harness();
  const cli = ['--plan=test.json', '--owner=' + owner, '--agent-wallet=wallet', '--start-slot=900'];
  for (const bad of ['0', '-2', '1.5', '1e2', '9007199254740992']) assert.throws(() => gridArgs([...cli, '--ticks=' + bad]));
  assert.throws(() => gridArgs([...cli, '--ticks=5', '--live']), /dry mode/);
  const a = gridArgs([...cli, '--ticks=5']);
  const journal = createMemoryExecutionStore();
  h.deps.execute = async action => dryGridOutcome(action, h.deps.log);
  h.deps.attempt = (id, frame) => readGridAttempt(journal, 'dry', id, frame, async () => true);
  await runGridLoop({ ...a, interval: 1 }, async () => h, () => () => {}, s => h.logs.push(s));
  assert.equal(h.logs.filter(s => s.startsWith('slot ')).length, 5);
  assert.match(h.logs.at(-1)!, /ended after 5 ticks/);
  assert.ok(h.logs.some(s => s.startsWith('DRY would send')));
  assert.deepEqual(h.reads.orders, []);
  t.diagnostic(h.logs.join('\n'));
});

it('dry quit and SIGINT finish the active tick and release both locks', async () => {
  for (const cmd of ['quit', 'SIGINT']) {
    const dir = await mkdtemp(join(tmpdir(), 'grid-locks-'));
    const h = harness();
    let quit = () => {};
    let detached = false;
    const save = h.deps.save;
    h.deps.save = async f => { await save(f); quit(); };
    try {
      const path = join(dir, 'owner');
      await withGridLocks(path, join(dir, 'journal'), () => runGridLoop(args, async () => h, controls => {
        assert.throws(() => gridLock(path), /Another worker holds/);
        controls.line('nonsense');
        quit = cmd === 'quit' ? () => controls.line('quit') : controls.interrupt;
        return () => { detached = true; };
      }, s => h.logs.push(s)));
      assert.ok(detached);
      assert.equal(h.saved.length, 2);
      assert.equal(h.state.frame.terminalSlot, null);
      assert.deepEqual(await readdir(dir), []);
      assert.match(h.logs.join('\n'), /Unknown command.*status.*stop.*quit/);
      assert.ok(h.logs.includes('Accepted: quit'));
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
});

it('live interrupt drives Stop and waits for the full terminal watch under fakes', async () => {
  const h = harness();
  const chain = h.deps.chain;
  const execute = h.deps.execute;
  let interrupt = () => {};
  h.deps.execute = async (action, f) => { if (action.kind === 'place') interrupt(); return execute(action, f); };
  h.deps.chain = async min => {
    if (h.state.frame.terminalSlot) h.reads.slot = h.state.frame.terminalSlot + ORDER_TTL_SLOTS;
    return chain(min);
  };
  await runGridLoop({ live: true, interval: 1, ticks: null }, async () => h, controls => {
    interrupt = controls.interrupt;
    controls.line('quit');
    return () => {};
  }, s => h.logs.push(s));
  assert.ok(h.logs.includes('Accepted: stop'));
  assert.match(h.logs.join('\n'), /Unknown command/);
  assert.ok(h.state.finished);
  assert.deepEqual(h.actions.map(a => a.kind), ['place', 'grid_stop']);
});

it('hosted live: detach and an interrupt finish the tick and exit without Stop; quit is not a hosted command', async () => {
  for (const how of ['detach', 'interrupt'] as const) {
    const h = harness();
    const execute = h.deps.execute;
    let trigger = () => {};
    h.deps.execute = async (action, f) => { if (action.kind === 'place') trigger(); return execute(action, f); };
    await runGridLoop({ live: true, hosted: true, interval: 1, ticks: null }, async () => h, controls => {
      controls.line('quit');
      trigger = how === 'detach' ? () => controls.line('detach') : controls.interrupt;
      return () => {};
    }, s => h.logs.push(s));
    assert.match(h.logs.join('\n'), /Unknown command\. Valid commands: status, pause, resume, clear_hold, stop, detach/);
    assert.ok(h.logs.includes('Accepted: detach'));
    assert.match(h.logs.at(-1)!, /Hosted worker detached after 1 ticks/);
    assert.equal(h.state.finished, false);
    assert.equal(h.state.request, 'none');
    assert.deepEqual(h.actions.map(a => a.kind), ['place'], 'no grid_stop: orders and the stop stay for the next worker');
  }
});

it('hard halts repeat the bell with exposure and commands until an operator reopens the journal', { timeout: 4000 }, async () => {
  for (const stage of ['save', 'execute', 'pg'] as const) {
    const h = harness();
    const recovered = harness();
    const db = new EventEmitter();
    if (stage !== 'pg') h.deps[stage] = async () => { throw new Error(); };
    else h.deps.chain = async () => { db.emit('error', new Error('private')); throw new Error(); };
    let resume = () => {};
    let opens = 0;
    let exit = () => {};
    let pulses = 0;
    await runGridLoop({ live: false, interval: 2, ticks: null }, async failure => {
      if (++opens === 1) { watchGridConnection(db, failure); return h; }
      recovered.deps.log = () => exit();
      return recovered;
    }, controls => {
      resume = () => { controls.line('status'); controls.line('resume'); };
      exit = () => controls.line('quit');
      return () => {};
    }, line => {
      h.logs.push(line);
      if (line.startsWith('WATCHDOG:') && ++pulses === 3) resume();
    });
    assert.equal(opens, 2);
    assert.ok(h.state.halted);
    assert.ok(pulses >= 3);
    assert.match(h.logs.join('\n'), /Orders, position and stop may be open.*status.*stop.*\x07/);
    assert.match(h.logs.join('\n'), /watchdog halted/);
    assert.ok(recovered.saved.length);
  }
});

it('retries transient rename errors three times and never replays the journal mutation', async () => {
  for (const code of ['EPERM', 'EBUSY', 'EIO']) {
    let calls = 0;
    const err = Object.assign(new Error(), { code, syscall: 'rename', path: 'journal.tmp', dest: 'journal' });
    await assert.rejects(renameJournal('tmp', 'path', () => { calls++; throw err; }));
    assert.equal(calls, code === 'EIO' ? 1 : 3);
    const journal = createMemoryExecutionStore();
    let writes = 0;
    const store = retryGridFileWrites({ ...journal, async insertAttempt(row) {
      writes++; await journal.insertAttempt(row); throw err;
    } }, 'journal', () => { if (++calls === 4) throw err; });
    if (code === 'EIO') await assert.rejects(store.insertAttempt(sampleRow));
    else { await store.insertAttempt(sampleRow); assert.equal(calls, 5); }
    assert.equal(writes, 1);
  }
});

it('documents the operator run order, recovery commands and executor checkpoint ordering', { skip: !existsSync(new URL('../docs/specs/grid.md', import.meta.url)) }, async () => {
  const spec = await readFile(new URL('../docs/specs/grid.md', import.meta.url), 'utf8');
  const worker = spec.split('7. **Worker.**')[1]!.split('8. **Live gate')[0]!;
  const steps = ['npm run gate:g2', 'POST /v1/drafts/validate', '--ticks=5', 'In a watched terminal', 'End with `stop`', 'npm run gate:g7'];
  let cursor = 0;
  for (const step of steps) {
    const pos = worker.indexOf(step, cursor);
    assert.ok(pos >= cursor, step);
    cursor = pos + step.length;
  }
  for (const term of ['20 USDC', 'DATABASE_URL', 'SOLANA_RPC_URL', 'WATCHDOG', 'needs_review', 'clear_hold', 'un-halt']) {
    assert.ok(worker.includes(term), term);
  }
  const io = await readFile(new URL('../src/strategies/grid/io.ts', import.meta.url), 'utf8');
  assert.match(io, /before the executor's journal row, which carries a checkpoint copy/);
});

it('read retries share a slow reconciliation until its journal work settles', async () => {
  const h = harness();
  await h.tick();
  const report = h.state.frame.immediate!;
  let settle!: (outcome: JournalOutcome) => void;
  const pending = new Promise<JournalOutcome>(resolve => { settle = resolve; });
  let attempts = 0;
  h.deps.attempt = () => { attempts++; return pending; };
  h.deps.watchdogMs = 5;
  await h.tick();
  await h.tick();
  assert.equal(attempts, 1);
  assert.equal(h.state.failures, 2);
  assert.equal(h.actions.length, 1);
  settle(report);
  await h.state.reconciliation;
  await h.tick();
  assert.equal(h.state.failures, 0);
  assert.equal(h.actions.length, 2);
});

it('a bounded dry preview also releases the terminal when its journal stays halted', { timeout: 1000 }, async () => {
  const h = harness();
  h.deps.save = async () => { throw new Error(); };
  let detached = false;
  await assert.rejects(runGridLoop({ ...args, interval: 1, ticks: 3 }, async () => h,
    () => () => { detached = true; }, s => h.logs.push(s)), /tick limit while halted/);
  assert.ok(detached);
  assert.equal(h.actions.length, 0);
  assert.ok(h.logs.filter(s => s.startsWith('WATCHDOG:')).length >= 2);
});

it('a step that threw before the executor journaled it is reported failed; a row, a halt or a deliberate refusal still halts', async () => {
  const blip = new Error('fetch failed');
  const failed = (actionId: string): JournalOutcome => ({ outcome: { kind: 'failed', actionId, reason: 'abandoned' }, confirmedSlot: null });
  const journal = createMemoryExecutionStore();
  assert.deepEqual(await unjournaledStepOutcome(journal, 'g', 'place-1', blip, false), failed('place-1'));
  // Another action's row, or another agent's row for the same action id, does not count.
  await journal.insertAttempt({ ...sampleRow, intentId: 'place-0', status: 'confirmed' });
  await journal.insertAttempt({ ...sampleRow, agentId: 'other', attemptKey: 'other', intentId: 'place-1', status: 'confirmed' });
  assert.deepEqual(await unjournaledStepOutcome(journal, 'g', 'place-1', blip, false), failed('place-1'));
  // Any row for the action: its outcome is not known here.
  for (const status of ['prepared', 'refused', 'sending', 'confirmed', 'failed_on_chain', 'expired', 'unknown', 'abandoned'] as const) {
    const j = createMemoryExecutionStore();
    await j.insertAttempt({ ...sampleRow, intentId: 'place-1', status });
    assert.equal(await unjournaledStepOutcome(j, 'g', 'place-1', blip, false), null, status);
  }
  const empty = createMemoryExecutionStore();
  assert.equal(await unjournaledStepOutcome(empty, 'g', 'place-1', blip, true), null);
  assert.equal(await unjournaledStepOutcome(empty, 'g', 'place-1', new WorkerRefusal('Executor action differs from the durable decision'), false), null);
  assert.equal(await unjournaledStepOutcome(empty, 'g', 'place-1', new SmokeRefusal('journal'), false), null);
  assert.equal(await unjournaledStepOutcome({ async listAttempts() { throw new Error('database down'); } }, 'g', 'place-1', blip, false), null);
});

it('a live step that throws before the journal is retried after the backoff and the worker keeps running; after a row it halts', async () => {
  const run = async (throwOn: 'none' | 'first' | 'first_after_row') => {
    const h = harness();
    const journal = createMemoryExecutionStore();
    const real = h.deps.execute;
    let calls = 0;
    h.deps.attempt = (id, frame) => readGridAttempt(journal, 'g', id, frame, async () => true);
    h.deps.execute = liveGridExecute(async (_agent, step) => {
      const action = step as GridAction;
      if (++calls === 1 && throwOn !== 'none') {
        if (throwOn === 'first_after_row') await journal.insertAttempt({ ...sampleRow, intentId: action.actionId, status: 'sending' });
        throw new Error('fetch failed');
      }
      const r = await real(action, h.state.frame);
      if (r.outcome.kind !== 'confirmed' || r.confirmedSlot === null) throw new Error('fake executor');
      return { status: 'confirmed', signature: 'sig-' + calls, slot: r.confirmedSlot, ...(r.outcome.placed ? { placed: r.outcome.placed } : {}) };
    }, journal, 'g', () => h.state.halted, line => h.logs.push(line));
    for (let i = 0; i < 12; i++) {
      await h.tick();
      h.reads.now += 31_000;
    }
    return h;
  };
  const clean = await run('none');
  assert.ok(clean.reads.orders.length > 0);
  const blip = await run('first');
  assert.equal(blip.state.halted, false);
  assert.ok(blip.logs.some(s => /^place-\S+ not sent: a read failed before anything was journaled/.test(s)), blip.logs.join('\n'));
  assert.equal(blip.reads.orders.length, clean.reads.orders.length);
  const journaled = await run('first_after_row');
  assert.equal(journaled.state.halted, true);
  assert.match(journaled.logs.join('\n'), /Grid tick failed at executor or outcome journal/);
  assert.equal(journaled.reads.orders.length, 0);
});
