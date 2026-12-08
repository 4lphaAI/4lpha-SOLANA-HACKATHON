// The Futures DCA signer checks (docs/specs/futures-dca.md v0.4.1 section 6), offline: fake reads, the memory signer
// store and the memory execution journal. The message inspection is faked here (it has its own suite); every case
// below is about the signer's own reads and its own state.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { getPhoenixProgramAddress } from '@ellipsis-labs/rise';
import {
  createDcaSignerChecks, dcaClientOrderId, DcaRefusedError, markHistoryProves, parseDcaClientOrderId, slotAllowance,
  type DcaDeployment, type DcaMarkBucket, type DcaSignerReads,
} from '../src/signer/privy/dca.ts';
import type { DcaShape } from '../src/strategies/futures-dca/config.ts';
import type {
  DcaAction, DcaBookOrder, DcaChainView, DcaConditionalView, DcaMark, DcaOrderRecord, DcaPositionRecord, DcaTrade,
} from '../src/strategies/futures-dca/io.ts';
import { bracketFor, planRound, provisionalBracket } from '../src/strategies/futures-dca/plan.ts';
import { createMemoryDcaSignerStore, type DcaSignerStore, mutateDoc } from '../src/store/dca-signer.ts';
import { createMemoryExecutionStore, type AttemptStatus, type ExecutionStore } from '../src/store/execution.ts';
import type { AgentRecord } from '../src/store/types.ts';
import type { AgentIntent, AgentTxPurpose, InspectableMessage } from '../src/signer/privy/types.ts';

const PHOENIX = String(getPhoenixProgramAddress());
const SHAPE: DcaShape = { stepBps: 500, stepScalePct: 100, adds: 2, baseWeight: 1, addWeight: 1, takeProfitBps: 100, stopLossBps: 300 };
const D: DcaDeployment = {
  deploymentId: 'dep-1', agentId: 'ag1', owner: 'OWNER', market: 'SOL', side: 'long', leverage: 1, shape: SHAPE,
  amountMicro: 1_000_000_000n, facts: { tickSize: 100n, baseLotsDecimals: 2 }, deploySlot: 100n, deployTransactionIndex: 0,
  equityBaselineMicro: 0n, maintenanceMicro: () => 0n,
};
const AGENT: AgentRecord = {
  agentId: 'ag1', owner: 'OWNER', portfolioIndex: 0, subaccountIndex: 0, agentKey: 'AGENTKEY', state: 'running', heldReason: null,
  strategyId: 'futures-dca', market: 'SOL', preset: 'custom', params: {}, depositedMicro: 1_000_000_000n,
  createdAt: '2026-12-06T00:00:00.000Z', startedAt: null, stoppedAt: null, updatedAt: '2026-12-06T00:00:00.000Z',
};
// Plan at anchor 10,000 ticks: base 330 lots (sized at 10,100), add 1 at 9,500 for 350, add 2 at 9,000 for 370.
const A0 = 10_000n;
const OPEN_ACTION = (roundNo = 1, baseLots = 330n): Extract<DcaAction, { kind: 'dca_open' }> => ({
  kind: 'dca_open', actionId: 'open-' + roundNo, roundNo, side: 'buy', baseLots, limitTicks: 10_100n, anchorTicks: A0,
  capitalMicro: 1_000_000_000n, bracket: provisionalBracket('long', SHAPE, A0),
});
const BASIS = { num: 10_000n, den: 1n }; // the base filled at 10,000
const WANT = bracketFor('long', SHAPE, BASIS); // TP 10,100 / 10,075, SL 9,700 / 9,215

function msg(phoenixCount: number): InspectableMessage {
  return { feePayer: 'FEE', signers: ['FEE', 'AGENTKEY'], instructions: Array.from({ length: phoenixCount }, () => ({ programAddress: PHOENIX, accounts: [], data: new Uint8Array() })) };
}

const leg = (side: 'buy' | 'sell', direction: 'greater' | 'less', t: { triggerTicks: bigint; executionTicks: bigint }, seq: number, active = true) =>
  ({ active, kind: 'ioc' as const, tradeSide: side, direction, triggerTicks: t.triggerTicks, executionTicks: t.executionTicks, positionSequenceNumber: seq });
const bracketView = (index: number, sequenceNumber: bigint, seq: number, b = WANT): DcaConditionalView => ({
  index, sequenceNumber, active: true, unattached: true, usePercent: true, percent: 100,
  greater: leg('sell', 'greater', b.takeProfit, seq), less: leg('sell', 'less', b.stopLoss, seq),
});

function chainView(o: Partial<DcaChainView> = {}): DcaChainView {
  return {
    observedSlot: 1_000n, position: { lots: 0n, sequence: null }, otherPositions: [], orders: [], conditionalAccountExists: true,
    conditionalCapacity: 32, conditionalOccupied: 0, conditionals: [], accountEquityMicro: 1_000_000_000n, bestBidTicks: 9_999n, bestAskTicks: 10_001n, ...o,
  };
}

const trade = (o: Partial<DcaTrade> & Pick<DcaTrade, 'slot' | 'side' | 'lots' | 'priceTicks'>): DcaTrade => ({
  key: `${o.slot}:${o.slotIndex ?? 0}:${o.instructionIndex ?? 0}:${o.eventIndex ?? 0}`, signature: null, slotIndex: 0, instructionIndex: 0, eventIndex: 0,
  symbol: 'SOL', orderSeq: null, baseLotsAfter: 0n, kind: 'trade', ...o,
});

interface World {
  chain: DcaChainView;
  mark: DcaMark;
  trades: DcaTrade[];
  positions: DcaPositionRecord[];
  orders: DcaOrderRecord[];
  flow: boolean;
  caps: { platformCapMicro: bigint; platformUsedExcludingAgentMicro: bigint; openInterestHeadroomLots: bigint; marketActive: boolean };
  ownerStop: boolean;
  history: DcaMarkBucket[];
  down: Set<string>;
  /** Sources that fail this many more reads, then answer (a transient failure). */
  flaky: Map<string, number>;
  now: number;
}

function setup() {
  const w: World = {
    chain: chainView(), mark: { markTicks: A0, oracleTicks: A0, asOfMs: 1_000_000 }, trades: [], positions: [], orders: [], flow: false,
    caps: { platformCapMicro: 20_000_000_000n, platformUsedExcludingAgentMicro: 0n, openInterestHeadroomLots: 1_000_000n, marketActive: true },
    ownerStop: false, history: [], down: new Set(), flaky: new Map(), now: 1_000_000,
  };
  const gate = <T>(name: string, v: T): Promise<T> => {
    const left = w.flaky.get(name) ?? 0;
    if (left > 0) { w.flaky.set(name, left - 1); return Promise.reject(new Error(name + ' flaky')); }
    return w.down.has(name) ? Promise.reject(new Error(name + ' down')) : Promise.resolve(v);
  };
  const reads: DcaSignerReads = {
    chain: () => gate('chain', w.chain),
    mark: () => gate('mark', w.mark),
    markHistory: (_m, from, to) => gate('history', w.history.filter((b) => b.endMs > from && b.startMs < to)),
    trades: (_o, _m, since) => gate('trades', w.trades.filter((t) => t.slot >= since)),
    positions: () => gate('positions', w.positions),
    orderHistory: () => gate('orders', w.orders),
    externalFlow: () => gate('flow', w.flow),
    caps: () => gate('caps', w.caps),
    ownerStopRequested: () => gate('owner', w.ownerStop),
  };
  const store = createMemoryDcaSignerStore();
  const journal = createMemoryExecutionStore();
  const mk = (s: DcaSignerStore = store) => createDcaSignerChecks({
    store: s, reads, deployment: async (id) => (id === 'ag1' ? D : null), executionStore: journal,
    inspect: async () => ({ programs: [PHOENIX], computeUnitLimit: 150_000, computeUnitPrice: 1n }), killSwitch: () => false, flagOn: () => true, now: () => w.now,
    readRetryMs: 0,
  });
  return { w, store, journal, checks: mk(), mk };
}

async function journalAttempt(journal: ExecutionStore, key: string, purpose: AgentTxPurpose, status: AttemptStatus, extra: { signature?: string; slot?: bigint; transactionIndex?: number } = {}) {
  const t = new Date().toISOString();
  for (const a of await journal.listAttempts({ agentId: 'ag1', statuses: ['prepared', 'sending', 'unknown'] })) {
    await journal.updateAttempt(a.attemptKey, a.status, { status: 'abandoned' });
  }
  await journal.insertAttempt({
    attemptKey: key, agentId: 'ag1', purpose, intentId: key, step: 'test', blockhash: 'bh', lastValidBlockHeight: '1', feeBoundLamports: '1',
    signature: null, status: 'prepared', slot: null, error: null, createdAt: t, updatedAt: t,
  });
  if (status === 'prepared') return;
  if (status === 'confirmed') {
    await journal.updateAttempt(key, 'prepared', { status: 'sending', signature: extra.signature ?? 'sig-' + key });
    await journal.updateAttempt(key, 'sending', { status: 'confirmed', slot: String(extra.slot ?? 500n), ...(extra.transactionIndex !== undefined ? { transactionIndex: extra.transactionIndex } : {}) });
    return;
  }
  if (status === 'sending' || status === 'failed_on_chain' || status === 'expired' || status === 'unknown') {
    await journal.updateAttempt(key, 'prepared', { status: 'sending', signature: extra.signature ?? 'sig-' + key });
    if (status !== 'sending') await journal.updateAttempt(key, 'sending', { status });
    return;
  }
  await journal.updateAttempt(key, 'prepared', { status });
}

function req(action: DcaAction, attemptKey: string, phoenixCount: number, order: AgentIntent['order'] = null) {
  const purposes: Record<DcaAction['kind'], AgentTxPurpose> = {
    dca_open: 'dca_open', dca_place: 'dca_place', rebracket: 'dca_bracket', dca_stop: 'dca_stop', dca_exit: 'dca_exit', cancel_adds: 'dca_cancel', cancel_legs: 'dca_cancel',
  };
  return {
    agent: AGENT, owner: 'OWNER', agentKey: 'AGENTKEY', feePayer: 'FEE', purpose: purposes[action.kind], attemptKey, message: msg(phoenixCount),
    intent: { intentId: attemptKey, market: 'SOL', maxBaseLots: 0n, reduceOnly: action.kind === 'dca_exit', order, stop: null, dca: { deploymentId: 'dep-1', agentId: 'ag1', action } } as AgentIntent,
  };
}

async function refused(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof DcaRefusedError) return err.dcaReason;
    throw err;
  }
  return 'accepted';
}

/**
 * A signed, confirmed and bound round 1: open signed (pending), confirmed with signature `open-sig` at slot 500,
 * the base filled 330 lots at 10,000 (sequence 7), and the bracket owned at index 3.
 */
async function activeRound(env: ReturnType<typeof setup>) {
  const { w, journal, checks, store } = env;
  const open = await checks.check(req(OPEN_ACTION(), 'open-1', 2));
  await open.commit();
  await journalAttempt(journal, 'open-1', 'dca_open', 'confirmed', { signature: 'open-sig', slot: 500n, transactionIndex: 4 });
  w.trades = [trade({ slot: 500n, slotIndex: 4, signature: 'open-sig', side: 'buy', lots: 330n, priceTicks: 10_000n, baseLotsAfter: 330n })];
  w.positions = [{ positionId: 'pos-1', symbol: 'SOL', status: 'open', side: 'long', openKey: '500:4:0', closeReason: null, complete: true, netPnlMicro: 0n, trades: [{ key: '500:4:0', tpsl: null }] }];
  w.chain = chainView({ position: { lots: 330n, sequence: 7 }, conditionals: [bracketView(3, 77n, 7, provisionalBracket('long', SHAPE, A0))] });
  await checks.reconcileFor('ag1');
  // the provisional bracket was the open's: owned once the open confirmed; replace it with the exact one
  w.chain = chainView({ position: { lots: 330n, sequence: 7 }, conditionals: [bracketView(3, 78n, 7)] });
  await mutateDoc(store, 'dep-1', (doc) => ({ ...doc, ownedConditionals: [...doc.ownedConditionals, { index: 3, sequenceNumber: 78n, positionSequence: 7, attemptKey: 'rb-1' }] }));
  const doc = (await store.load('dep-1')).doc;
  assert.equal(doc.predecessor.s, 'activated');
  return doc;
}

describe('Futures DCA signer', () => {
  let env: ReturnType<typeof setup>;
  beforeEach(() => {
    env = setup();
  });

  it('client order ids carry the deployment tag, round, slot and attempt', () => {
    const id = dcaClientOrderId('dep-1', 3, 2, 5);
    const p = parseDcaClientOrderId(id);
    assert.deepEqual([p.roundNo, p.slot, p.attempt], [3, 2, 5]);
    assert.notEqual(p.tag, parseDcaClientOrderId(dcaClientOrderId('dep-2', 3, 2, 5)).tag);
  });

  it('signs the first open, writes pending only at commit, and refuses any open while pending (RL31)', async () => {
    const r = await env.checks.check(req(OPEN_ACTION(), 'open-1', 2));
    assert.equal((await env.store.load('dep-1')).doc.predecessor.s, 'untouched', 'nothing written before commit');
    await r.commit();
    const doc = (await env.store.load('dep-1')).doc;
    assert.equal(doc.predecessor.s, 'pending');
    assert.equal(await refused(env.checks.check(req(OPEN_ACTION(), 'open-2', 2))), 'predecessor_blocked');
  });

  it('RL31: a base closed by its stop before indexing keeps pending, then becomes terminal; no further open', async () => {
    await (await env.checks.check(req(OPEN_ACTION(), 'open-1', 2))).commit();
    await journalAttempt(env.journal, 'open-1', 'dca_open', 'confirmed', { signature: 'open-sig', slot: 500n, transactionIndex: 4 });
    // chain already flat, nothing indexed yet: still pending, still refused
    assert.equal(await refused(env.checks.check(req(OPEN_ACTION(), 'open-2', 2))), 'predecessor_blocked');
    assert.equal((await env.store.load('dep-1')).doc.predecessor.s, 'pending');
    // indexed: opened by our signature, closed by Phoenix's stop
    env.w.trades = [
      trade({ slot: 500n, slotIndex: 4, signature: 'open-sig', side: 'buy', lots: 330n, priceTicks: 10_000n, baseLotsAfter: 330n }),
      trade({ slot: 520n, side: 'sell', lots: 330n, priceTicks: 9_650n, baseLotsAfter: 0n, kind: 'conditional' }),
    ];
    env.w.positions = [{ positionId: 'pos-1', symbol: 'SOL', status: 'closed', side: 'long', openKey: '500:4:0', closeReason: 'stopLoss', complete: true, netPnlMicro: -12_000_000n, trades: [] }];
    assert.equal(await refused(env.checks.check(req(OPEN_ACTION(), 'open-2', 2))), 'terminal');
    assert.equal((await env.store.load('dep-1')).doc.predecessor.s, 'retired_terminal');
  });

  it('open_signer_rejects_underfilled_intent_even_with_valid_bracket (B9)', async () => {
    assert.equal(await refused(env.checks.check(req(OPEN_ACTION(1, 1n), 'open-1', 2))), 'plan_mismatch');
  });

  it('an otherwise valid open with insufficient per-market cap room is refused (R63)', async () => {
    env.w.caps = { ...env.w.caps, platformCapMicro: 1_000_000_000n, platformUsedExcludingAgentMicro: 960_000_000n };
    assert.equal(await refused(env.checks.check(req(OPEN_ACTION(), 'open-1', 2))), 'caps');
  });

  it('an open needs reconciled equity, no external flow, a fresh mark near the anchor and a flat market', async () => {
    env.w.chain = chainView({ accountEquityMicro: 1_500_000_000n });
    assert.equal(await refused(env.checks.check(req(OPEN_ACTION(), 'o', 2))), 'equity_unreconciled');
    env.w.chain = chainView();
    env.w.flow = true;
    assert.equal(await refused(env.checks.check(req(OPEN_ACTION(), 'o', 2))), 'external_flow');
    env.w.flow = false;
    env.w.mark = { ...env.w.mark, markTicks: 10_500n, oracleTicks: 10_500n };
    assert.equal(await refused(env.checks.check(req(OPEN_ACTION(), 'o', 2))), 'anchor_off_mark');
    env.w.mark = { ...env.w.mark, markTicks: A0, oracleTicks: A0 };
    env.w.chain = chainView({ orders: [{ symbol: 'SOL', orderSeq: 1n, side: 'buy', priceTicks: 9_000n, remainingLots: 1n, lastValidSlot: null }] });
    assert.equal(await refused(env.checks.check(req(OPEN_ACTION(), 'o', 2))), 'market_not_flat');
    env.w.chain = chainView();
    env.w.down.add('caps');
    assert.equal(await refused(env.checks.check(req(OPEN_ACTION(), 'o', 2))), 'evidence_unavailable');
  });

  it('a take-profit predecessor: net loss holds until cleared, then the cooldown, then round 2', async () => {
    await mutateDoc(env.store, 'dep-1', (d) => ({ ...d, kMicro: 999_000_000n, predecessor: { s: 'retired_take_profit', roundNo: 1, retiredAtMs: env.w.now, netMicro: -1_000_000n, netLossCleared: false } }));
    env.w.chain = chainView({ accountEquityMicro: 999_000_000n });
    const p999 = planRound(D.facts, { side: 'long', leverage: 1, shape: SHAPE, capitalMicro: 999_000_000n, anchorTicks: A0 });
    const open2 = { ...OPEN_ACTION(2, p999.baseLots), capitalMicro: 999_000_000n };
    assert.equal(await refused(env.checks.check(req(open2, 'o2', 2))), 'net_loss_hold');
    await env.checks.clearNetLossHold('dep-1');
    assert.equal(await refused(env.checks.check(req(open2, 'o2', 2))), 'cooldown');
    env.w.now += 60_000;
    env.w.mark = { ...env.w.mark, asOfMs: env.w.now };
    const r = await env.checks.check(req({ ...open2, bracket: provisionalBracket('long', SHAPE, A0) }, 'o2', 2));
    await r.commit();
    assert.equal((await env.store.load('dep-1')).doc.predecessor.s, 'pending');
  });

  it('a stop 99 % below the basis is refused, as a bracket and as a one-leg stop', async () => {
    await activeRound(env);
    const bad = { takeProfit: WANT.takeProfit, stopLoss: { triggerTicks: 100n, executionTicks: 95n } };
    assert.equal(await refused(env.checks.check(req({ kind: 'rebracket', actionId: 'rb', cancelIndex: 3, bracket: bad }, 'rb', 2))), 'bracket_mismatch');
    assert.equal(await refused(env.checks.check(req({ kind: 'dca_stop', actionId: 's', positionSequence: 7, triggerTicks: 100n, executionTicks: 95n }, 's', 1))), 'price_out_of_bounds');
    const ok = await env.checks.check(req({ kind: 'rebracket', actionId: 'rb2', cancelIndex: 3, bracket: WANT }, 'rb2', 2));
    await ok.commit();
  });

  it('a standalone cancel of the last protective bracket of a live position is refused (R62)', async () => {
    await activeRound(env);
    const cancel: DcaAction = { kind: 'cancel_legs', actionId: 'c', indices: [{ index: 3, sequenceNumber: 78n }] };
    assert.equal(await refused(env.checks.check(req(cancel, 'c', 1))), 'last_bracket');
    env.w.chain = chainView({ position: { lots: 0n, sequence: null }, conditionals: [bracketView(3, 78n, 7)] });
    await (await env.checks.check(req(cancel, 'c2', 1))).commit();
  });

  it('signer_crossing_refuses_current_add_and_converges_with_worker (B3)', async () => {
    await activeRound(env);
    const place: DcaAction = { kind: 'dca_place', actionId: 'p', roundNo: 1, orders: [{ slot: 1, side: 'buy', priceTicks: 9_500n, lots: 350n, clientOrderId: dcaClientOrderId('dep-1', 1, 1, 0), lastValidSlot: 5_000n }] };
    env.w.mark = { markTicks: 9_690n, oracleTicks: 9_690n, asOfMs: env.w.now };
    assert.equal(await refused(env.checks.check(req(place, 'p1', 1))), 'stop_latched');
    // the worker relays the durable decision
    assert.deepEqual(await env.checks.state('ag1'), { stopLatched: true, backupFrozen: false, terminal: false, openNotBeforeMs: null });
    // the mark recovers: the add is still refused, and the close is signed under the latch (they converge)
    env.w.mark = { markTicks: 9_800n, oracleTicks: 9_800n, asOfMs: env.w.now };
    assert.equal(await refused(env.checks.check(req(place, 'p2', 1))), 'stop_latched');
    const close: DcaAction = { kind: 'dca_exit', actionId: 'x', reason: 'dca_close', positionSequence: 7, lots: 330n, worstPriceTicks: null };
    await (await env.checks.check(req(close, 'x1', 1, { side: 'sell', worstPriceTicks: 9_702n }))).commit();
  });

  it('backup_freeze_blocks_add_before_ioc (B3)', async () => {
    await activeRound(env);
    await mutateDoc(env.store, 'dep-1', (d) => ({ ...d, lastBasis: { sequence: 7, num: 10_000n, den: 1n, atMs: env.w.now } }));
    env.w.mark = { markTicks: 10_110n, oracleTicks: 10_110n, asOfMs: env.w.now };
    await (await env.checks.check(req({ kind: 'cancel_adds', actionId: 'c', mode: 'all', orders: [] }, 'c1', 1))).commit();
    // the mark falls back before the IOC: an add is still refused
    env.w.mark = { markTicks: 10_000n, oracleTicks: 10_000n, asOfMs: env.w.now };
    const place: DcaAction = { kind: 'dca_place', actionId: 'p', roundNo: 1, orders: [{ slot: 1, side: 'buy', priceTicks: 9_500n, lots: 350n, clientOrderId: dcaClientOrderId('dep-1', 1, 1, 0), lastValidSlot: 5_000n }] };
    assert.equal(await refused(env.checks.check(req(place, 'p1', 1))), 'backup_frozen');
    assert.equal((await env.checks.state('ag1')).backupFrozen, true);
    // the backup's IOC is signed at the take-profit execution price, then settles with no fill: the freeze lifts
    const tp: DcaAction = { kind: 'dca_exit', actionId: 't', reason: 'take_profit', positionSequence: 7, lots: 330n, worstPriceTicks: WANT.takeProfit.executionTicks };
    await (await env.checks.check(req(tp, 'tp1', 1, { side: 'sell', worstPriceTicks: WANT.takeProfit.executionTicks }))).commit();
    await journalAttempt(env.journal, 'tp1', 'dca_exit', 'failed_on_chain');
    await (await env.checks.check(req(place, 'p2', 1))).commit();
  });

  it('the floor rule: an exit of the open bound position is only the take profit, unless a stop is latched', async () => {
    await activeRound(env);
    const close: DcaAction = { kind: 'dca_exit', actionId: 'x', reason: 'round_close', positionSequence: 7, lots: 330n, worstPriceTicks: null };
    assert.equal(await refused(env.checks.check(req(close, 'x1', 1, { side: 'sell', worstPriceTicks: 9_900n }))), 'stop_unverified');
    const cheapTp: DcaAction = { kind: 'dca_exit', actionId: 't', reason: 'take_profit', positionSequence: 7, lots: 330n, worstPriceTicks: 10_000n };
    assert.equal(await refused(env.checks.check(req(cheapTp, 't1', 1, { side: 'sell', worstPriceTicks: 10_000n }))), 'floor_rule');
    const partial: DcaAction = { kind: 'dca_exit', actionId: 't', reason: 'take_profit', positionSequence: 7, lots: 100n, worstPriceTicks: WANT.takeProfit.executionTicks };
    assert.equal(await refused(env.checks.check(req(partial, 't2', 1, { side: 'sell', worstPriceTicks: WANT.takeProfit.executionTicks }))), 'size_mismatch');
  });

  it('mark_history_excludes_preopen_and_previous_basis_extrema (B6)', async () => {
    const b = (startMs: number, endMs: number, low: bigint, native = true): DcaMarkBucket => ({ startMs, endMs, native, lowTicks: low, highTicks: low + 100n });
    // the position and its trigger were effective from 1,000 to 5,000; the stop is 9,700
    assert.equal(markHistoryProves('long', [b(0, 999, 9_600n)], 9_700n, 1_000, 5_000), false, 'before the open');
    assert.equal(markHistoryProves('long', [b(900, 1_100, 9_600n)], 9_700n, 1_000, 5_000), false, 'straddles the open: ambiguous');
    assert.equal(markHistoryProves('long', [b(1_000, 1_060, 9_600n, false)], 9_700n, 1_000, 5_000), false, 'a trade-price bucket');
    assert.equal(markHistoryProves('long', [b(1_000, 1_060, 9_750n)], 9_700n, 1_000, 5_000), false, 'never reached');
    assert.equal(markHistoryProves('long', [b(1_000, 1_060, 9_700n)], 9_700n, 1_000, 5_000), true);
    // through the signer: a pre-basis extremum does not latch; an in-interval one does
    await activeRound(env);
    await mutateDoc(env.store, 'dep-1', (d) => ({ ...d, lastBasis: { sequence: 7, num: 10_000n, den: 1n, atMs: env.w.now } }));
    env.w.mark = { markTicks: 9_800n, oracleTicks: 9_800n, asOfMs: env.w.now + 120_000 };
    env.w.history = [b(env.w.now - 60_000, env.w.now, 9_600n)];
    env.w.now += 120_000;
    const close: DcaAction = { kind: 'dca_exit', actionId: 'x', reason: 'round_close', positionSequence: 7, lots: 330n, worstPriceTicks: null };
    assert.equal(await refused(env.checks.check(req(close, 'x1', 1, { side: 'sell', worstPriceTicks: 9_702n }))), 'stop_unverified');
    env.w.history.push(b(env.w.now - 60_000, env.w.now - 1, 9_690n));
    await (await env.checks.check(req(close, 'x2', 1, { side: 'sell', worstPriceTicks: 9_702n }))).commit();
  });

  it('stop_unverified_without_bracket_repairs_or_honors_owner_stop (B6)', async () => {
    await activeRound(env);
    env.w.chain = chainView({ position: { lots: 330n, sequence: 7 }, conditionals: [] });
    env.w.mark = { markTicks: 9_800n, oracleTicks: 9_800n, asOfMs: env.w.now };
    const close: DcaAction = { kind: 'dca_exit', actionId: 'x', reason: 'dca_close', positionSequence: 7, lots: 330n, worstPriceTicks: null };
    assert.equal(await refused(env.checks.check(req(close, 'x1', 1, { side: 'sell', worstPriceTicks: 9_702n }))), 'stop_unverified');
    // a bounded protective repair at the verified basis is allowed with no bracket on chain
    await (await env.checks.check(req({ kind: 'rebracket', actionId: 'rb', cancelIndex: null, bracket: WANT }, 'rb1', 1))).commit();
    // a durable owner stop is honoured on its own
    env.w.ownerStop = true;
    await (await env.checks.check(req(close, 'x2', 1, { side: 'sell', worstPriceTicks: 9_702n }))).commit();
  });

  it('reservation_committed_before_signature_survives_restart (B10)', async () => {
    await activeRound(env);
    const id = dcaClientOrderId('dep-1', 1, 1, 0);
    const place: DcaAction = { kind: 'dca_place', actionId: 'p', roundNo: 1, orders: [{ slot: 1, side: 'buy', priceTicks: 9_500n, lots: 350n, clientOrderId: id, lastValidSlot: 5_000n }] };
    await (await env.checks.check(req(place, 'p1', 1))).commit();
    const restarted = env.mk(env.store);
    const again: DcaAction = { ...place, orders: [{ ...place.orders[0]!, clientOrderId: dcaClientOrderId('dep-1', 1, 1, 1) }] };
    assert.equal(await refused(restarted.check(req(again, 'p2', 1))), 'allowance_exceeded');
    const res = (await env.store.load('dep-1')).doc.reservations;
    assert.equal(res.length, 1);
    assert.equal(res[0]!.signedLots, 350n);
  });

  it('signer_recovers_filled_add_identity_after_restart (B8)', async () => {
    await activeRound(env);
    const id = dcaClientOrderId('dep-1', 1, 1, 0);
    const place: DcaAction = { kind: 'dca_place', actionId: 'p', roundNo: 1, orders: [{ slot: 1, side: 'buy', priceTicks: 9_500n, lots: 350n, clientOrderId: id, lastValidSlot: 5_000n }] };
    await (await env.checks.check(req(place, 'p1', 1))).commit();
    await journalAttempt(env.journal, 'p1', 'dca_place', 'confirmed', { signature: 'place-sig', slot: 600n, transactionIndex: 2 });
    // it filled before any chain read showed it resting; only the indexed order history knows its sequence
    env.w.orders = [{ slot: 600n, slotIndex: 2, instructionIndex: 0, clientOrderId: id, orderSeq: 4242n, status: 'filled', placedOrderPresent: true, fillsBeforePlacement: 0, filledLots: 350n, terminal: true }];
    const restarted = env.mk(env.store);
    const doc = await restarted.reconcileFor('ag1');
    assert.equal(doc.reservations[0]!.orderSeq, 4242n);
    assert.equal(doc.reservations[0]!.filledLots, 350n);
  });

  it('slot_reservation_partial_fill_terminal_replay_is_idempotent (R65)', async () => {
    await activeRound(env);
    const id = dcaClientOrderId('dep-1', 1, 1, 0);
    const place: DcaAction = { kind: 'dca_place', actionId: 'p', roundNo: 1, orders: [{ slot: 1, side: 'buy', priceTicks: 9_500n, lots: 350n, clientOrderId: id, lastValidSlot: 5_000n }] };
    await (await env.checks.check(req(place, 'p1', 1))).commit();
    await journalAttempt(env.journal, 'p1', 'dca_place', 'confirmed', { signature: 'place-sig', slot: 600n, transactionIndex: 2 });
    env.w.orders = [{ slot: 600n, slotIndex: 2, instructionIndex: 0, clientOrderId: id, orderSeq: 4242n, status: 'cancelled', placedOrderPresent: true, fillsBeforePlacement: 0, filledLots: 100n, terminal: true }];
    await env.checks.reconcileFor('ag1');
    await env.checks.reconcileFor('ag1'); // replay
    const res = (await env.store.load('dep-1')).doc.reservations;
    assert.equal(slotAllowance(350n, res), 250n);
    assert.equal(slotAllowance(350n, [...res, { ...res[0]!, filledLots: null }]), -100n, 'a live order counts in full');
    env.w.chain = chainView({ position: { lots: 430n, sequence: 7 }, conditionals: [bracketView(3, 78n, 7)] });
    env.w.trades.push(trade({ slot: 601n, side: 'buy', lots: 100n, priceTicks: 9_500n, orderSeq: 4242n, baseLotsAfter: 430n }));
    const basis = bracketFor('long', SHAPE, { num: 330n * 10_000n + 100n * 9_500n, den: 430n });
    env.w.chain = chainView({ position: { lots: 430n, sequence: 7 }, conditionals: [bracketView(3, 78n, 7, basis)] });
    // below the new take-profit trigger (about 9,983), above the new stop
    env.w.mark = { markTicks: 9_900n, oracleTicks: 9_900n, asOfMs: env.w.now };
    const tooMuch: DcaAction = { kind: 'dca_place', actionId: 'p', roundNo: 1, orders: [{ slot: 1, side: 'buy', priceTicks: 9_500n, lots: 251n, clientOrderId: dcaClientOrderId('dep-1', 1, 1, 1), lastValidSlot: 5_000n }] };
    assert.equal(await refused(env.checks.check(req(tooMuch, 'p2', 1))), 'allowance_exceeded');
    const fits: DcaAction = { ...tooMuch, orders: [{ ...tooMuch.orders[0]!, lots: 250n }] };
    await (await env.checks.check(req(fits, 'p3', 1))).commit();
  });

  it('landing_identity_unproved_blocks_booking (R61, B10)', async () => {
    await activeRound(env);
    const tp: DcaAction = { kind: 'dca_exit', actionId: 't', reason: 'take_profit', positionSequence: 7, lots: 330n, worstPriceTicks: WANT.takeProfit.executionTicks };
    await (await env.checks.check(req(tp, 'tp1', 1, { side: 'sell', worstPriceTicks: WANT.takeProfit.executionTicks }))).commit();
    await journalAttempt(env.journal, 'tp1', 'dca_exit', 'confirmed', { signature: 'tp-sig', slot: 700n, transactionIndex: 1 });
    env.w.chain = chainView({ accountEquityMicro: 1_003_000_000n });
    env.w.positions = [{ positionId: 'pos-1', symbol: 'SOL', status: 'closed', side: 'long', openKey: '500:4:0', closeReason: 'closed', complete: true, netPnlMicro: 3_000_000n,
      trades: [{ key: '500:4:0', tpsl: null }, { key: '700:1:0', tpsl: null }] }];
    // our exit's trades are not indexed yet: no booking
    let doc = await env.checks.reconcileFor('ag1');
    assert.equal(doc.predecessor.s, 'activated');
    env.w.trades.push(trade({ slot: 700n, slotIndex: 1, signature: 'tp-sig', side: 'sell', lots: 330n, priceTicks: 10_090n, baseLotsAfter: 0n }));
    doc = await env.checks.reconcileFor('ag1');
    assert.equal(doc.predecessor.s, 'retired_take_profit');
    assert.equal(doc.kMicro, 1_003_000_000n);
  });

  it('signer_retirement_waits_for_late_add_and_final_residual_net (B2)', async () => {
    await activeRound(env);
    const id = dcaClientOrderId('dep-1', 1, 1, 0);
    const place: DcaAction = { kind: 'dca_place', actionId: 'p', roundNo: 1, orders: [{ slot: 1, side: 'buy', priceTicks: 9_500n, lots: 350n, clientOrderId: id, lastValidSlot: 5_000n }] };
    await (await env.checks.check(req(place, 'p1', 1))).commit();
    await journalAttempt(env.journal, 'p1', 'dca_place', 'confirmed', { signature: 'place-sig', slot: 600n, transactionIndex: 2 });
    env.w.orders = [{ slot: 600n, slotIndex: 2, instructionIndex: 0, clientOrderId: id, orderSeq: 4242n, status: 'open', placedOrderPresent: true, fillsBeforePlacement: 0, filledLots: null, terminal: false }];
    // Phoenix's take profit closes the bound position (+2 USDC); the account reads flat, but our add still rests
    const resting: DcaBookOrder = { symbol: 'SOL', orderSeq: 4242n, side: 'buy', priceTicks: 9_500n, remainingLots: 350n, lastValidSlot: null };
    env.w.chain = chainView({ accountEquityMicro: 1_002_000_000n, orders: [resting] });
    env.w.trades.push(trade({ slot: 650n, side: 'sell', lots: 330n, priceTicks: 10_080n, baseLotsAfter: 0n, kind: 'conditional' }));
    env.w.positions = [{ positionId: 'pos-1', symbol: 'SOL', status: 'closed', side: 'long', openKey: '500:4:0', closeReason: 'takeProfit', complete: true, netPnlMicro: 2_000_000n,
      trades: [{ key: '500:4:0', tpsl: null }, { key: '650:0:0', tpsl: 'takeProfit' }] }];
    let doc = await env.checks.reconcileFor('ag1');
    assert.equal(doc.predecessor.s, 'activated', 'a live owned add blocks retirement');
    // the add fills: an owned residual opens
    env.w.chain = chainView({ accountEquityMicro: 1_002_000_000n, position: { lots: 350n, sequence: 8 } });
    env.w.trades.push(trade({ slot: 660n, side: 'buy', lots: 350n, priceTicks: 9_500n, orderSeq: 4242n, baseLotsAfter: 350n }));
    env.w.orders = [{ ...env.w.orders[0]!, status: 'filled', filledLots: 350n, terminal: true }];
    env.w.positions.push({ positionId: 'pos-2', symbol: 'SOL', status: 'open', side: 'long', openKey: '660:0:0', closeReason: null, complete: true, netPnlMicro: 0n, trades: [{ key: '660:0:0', tpsl: null }] });
    doc = await env.checks.reconcileFor('ag1');
    assert.equal(doc.predecessor.s, 'activated', 'an open owned residual blocks retirement');
    assert.deepEqual(doc.residuals.map((r) => r.positionId), ['pos-2']);
    // the residual closes at a 3 USDC loss: the round net is -1 USDC, booked, and the successor holds
    env.w.chain = chainView({ accountEquityMicro: 999_000_000n });
    env.w.positions[1] = { ...env.w.positions[1]!, status: 'closed', closeReason: 'closed', netPnlMicro: -3_000_000n };
    doc = await env.checks.reconcileFor('ag1');
    assert.equal(doc.predecessor.s, 'retired_take_profit');
    if (doc.predecessor.s === 'retired_take_profit') assert.equal(doc.predecessor.netMicro, -1_000_000n);
    assert.equal(doc.kMicro, 999_000_000n);
    env.w.now += 120_000;
    env.w.mark = { ...env.w.mark, asOfMs: env.w.now };
    env.w.chain = chainView({ accountEquityMicro: 999_000_000n });
    assert.equal(await refused(env.checks.check(req({ ...OPEN_ACTION(2), capitalMicro: 999_000_000n }, 'o2', 2))), 'net_loss_hold');
  });

  it('cancels need only the chain and verified identities (R59)', async () => {
    await activeRound(env);
    await mutateDoc(env.store, 'dep-1', (d) => ({ ...d, reservations: [{ clientOrderId: 9n, roundNo: 1, slot: 1, attempt: 0, attemptKey: 'k', phoenixOrdinal: 0, side: 'buy', priceTicks: 9_500n, signedLots: 350n, orderSeq: 4242n, filledLots: null }] }));
    env.w.chain = chainView({ position: { lots: 330n, sequence: 7 }, conditionals: [bracketView(3, 78n, 7)], orders: [{ symbol: 'SOL', orderSeq: 4242n, side: 'buy', priceTicks: 9_500n, remainingLots: 350n, lastValidSlot: null }] });
    for (const s of ['trades', 'positions', 'orders', 'flow', 'mark', 'history', 'caps', 'owner']) env.w.down.add(s);
    await (await env.checks.check(req({ kind: 'cancel_adds', actionId: 'c', mode: 'by_id', orders: [{ orderSeq: 4242n, side: 'buy', priceTicks: 9_500n }] }, 'c1', 1))).commit();
    await (await env.checks.check(req({ kind: 'cancel_adds', actionId: 'c', mode: 'all', orders: [] }, 'c2', 1))).commit();
    // a live order that is not ours forbids cancel-all
    env.w.chain = chainView({ position: { lots: 330n, sequence: 7 }, orders: [{ symbol: 'SOL', orderSeq: 1n, side: 'buy', priceTicks: 9_000n, remainingLots: 1n, lastValidSlot: null }] });
    assert.equal(await refused(env.checks.check(req({ kind: 'cancel_adds', actionId: 'c', mode: 'all', orders: [] }, 'c3', 1))), 'foreign_order_present');
    assert.equal(await refused(env.checks.check(req({ kind: 'cancel_adds', actionId: 'c', mode: 'by_id', orders: [{ orderSeq: 1n, side: 'buy', priceTicks: 9_000n }] }, 'c4', 1))), 'not_owned');
  });

  it('a required read that fails once is read again before refusing; failing twice refuses (operator, 2026-12-07)', async () => {
    await activeRound(env);
    const book = chainView({ position: { lots: 330n, sequence: 7 }, conditionals: [bracketView(3, 78n, 7)],
      orders: [{ symbol: 'SOL', orderSeq: 4242n, side: 'buy', priceTicks: 9_500n, remainingLots: 350n, lastValidSlot: null }] });
    await mutateDoc(env.store, 'dep-1', (d) => ({ ...d, reservations: [{ clientOrderId: 9n, roundNo: 1, slot: 1, attempt: 0, attemptKey: 'k', phoenixOrdinal: 0, side: 'buy', priceTicks: 9_500n, signedLots: 350n, orderSeq: 4242n, filledLots: null }] }));
    env.w.chain = book;
    const cancel: DcaAction = { kind: 'cancel_adds', actionId: 'c', mode: 'by_id', orders: [{ orderSeq: 4242n, side: 'buy', priceTicks: 9_500n }] };
    env.w.flaky.set('chain', 1);
    await (await env.checks.check(req(cancel, 'c1', 1))).commit();
    env.w.flaky.set('chain', 2);
    assert.equal(await refused(env.checks.check(req(cancel, 'c2', 1))), 'evidence_unavailable');
  });

  describe('an add Phoenix order history never lists (F8b, E1; live 2026-12-07)', () => {
    const id = dcaClientOrderId('dep-1', 1, 1, 0);
    const place: DcaAction = { kind: 'dca_place', actionId: 'p', roundNo: 1, orders: [{ slot: 1, side: 'buy', priceTicks: 9_500n, lots: 350n, clientOrderId: id, lastValidSlot: 5_000n }] };
    const ours = (o: Partial<DcaBookOrder> = {}): DcaBookOrder => ({ symbol: 'SOL', orderSeq: 4242n, side: 'buy', priceTicks: 9_500n, remainingLots: 350n, lastValidSlot: 5_000n, ...o });
    const book = (orders: DcaBookOrder[], observedSlot = 1_000n) =>
      chainView({ observedSlot, position: { lots: 330n, sequence: 7 }, conditionals: [bracketView(3, 78n, 7)], orders });
    const cancel = (seq: bigint): DcaAction => ({ kind: 'cancel_adds', actionId: 'c', mode: 'by_id', orders: [{ orderSeq: seq, side: 'buy', priceTicks: 9_500n }] });
    async function signed(confirm = true) {
      await activeRound(env);
      await (await env.checks.check(req(place, 'p1', 1))).commit();
      assert.equal((await env.store.load('dep-1')).doc.reservations[0]!.lastValidSlot, 5_000n, 'the signed expiry is stored');
      await journalAttempt(env.journal, 'p1', 'dca_place', confirm ? 'confirmed' : 'sending', { signature: 'place-sig', slot: 600n, transactionIndex: 2 });
      env.w.orders = []; // the history has no row for it, and no journaled placement either
    }

    it('binds it from the chain by its signed side, price and expiry; it can be cancelled; expired on the book, it settles and frees the slot', async () => {
      await signed();
      env.w.chain = book([ours()]);
      await (await env.checks.check(req(cancel(4242n), 'c1', 1))).commit();
      assert.equal((await env.store.load('dep-1')).doc.reservations[0]!.orderSeq, 4242n);
      // the cancel did not land; the order expires on the book with 100 lots filled before its expiry
      env.w.chain = book([ours({ remainingLots: 250n })], 5_001n);
      const doc = await env.checks.reconcileFor('ag1');
      assert.equal(doc.reservations[0]!.filledLots, 100n);
      assert.equal(slotAllowance(350n, doc.reservations), 250n);
      const again: DcaAction = { ...place, orders: [{ ...place.orders[0]!, lots: 250n, clientOrderId: dcaClientOrderId('dep-1', 1, 1, 1), lastValidSlot: 9_000n }] };
      env.w.chain = book([ours({ remainingLots: 250n })], 5_001n);
      env.w.mark = { ...env.w.mark, asOfMs: env.w.now };
      await (await env.checks.check(req(again, 'p2', 1))).commit();
    });

    it('a bound add that left the book is not settled from the chain: it waits for the history', async () => {
      await signed();
      env.w.chain = book([ours()]);
      await env.checks.reconcileFor('ag1');
      env.w.chain = book([], 5_001n);
      const doc = await env.checks.reconcileFor('ag1');
      assert.equal(doc.reservations[0]!.orderSeq, 4242n);
      assert.equal(doc.reservations[0]!.filledLots, null);
    });

    it('never binds an unconfirmed placement, two candidates, another expiry, a larger order, or a reservation without a stored expiry', async () => {
      await signed(false);
      env.w.chain = book([ours()]);
      assert.equal(await refused(env.checks.check(req(cancel(4242n), 'c1', 1))), 'not_owned', 'unconfirmed');
      await env.journal.updateAttempt('p1', 'sending', { status: 'confirmed', slot: '600', transactionIndex: 2 });
      for (const orders of [[ours(), ours({ orderSeq: 4243n })], [ours({ lastValidSlot: 6_000n })], [ours({ lastValidSlot: null })], [ours({ remainingLots: 351n })]]) {
        env.w.chain = book(orders);
        assert.equal(await refused(env.checks.check(req(cancel(orders[0]!.orderSeq), 'c2', 1))), 'not_owned', JSON.stringify(orders, (_k, v) => (typeof v === 'bigint' ? String(v) : v)));
      }
      await mutateDoc(env.store, 'dep-1', (d) => ({ ...d, reservations: d.reservations.map(({ lastValidSlot: _l, ...r }) => r) }));
      env.w.chain = book([ours()]);
      assert.equal(await refused(env.checks.check(req(cancel(4242n), 'c3', 1))), 'not_owned', 'signed before the expiry was stored');
      assert.equal((await env.store.load('dep-1')).doc.reservations[0]!.orderSeq, null);
    });

    it('two unbound reservations at the same side, price and expiry are ambiguous: neither is bound', async () => {
      await signed();
      await mutateDoc(env.store, 'dep-1', (d) => ({ ...d, reservations: [...d.reservations, { ...d.reservations[0]!, clientOrderId: 77n, slot: 2, attemptKey: 'p1' }] }));
      env.w.chain = book([ours()]);
      const doc = await env.checks.reconcileFor('ag1');
      assert.deepEqual(doc.reservations.map((r) => r.orderSeq), [null, null]);
    });

    it('a chain binding the history contradicts is never settled from that row', async () => {
      await signed();
      env.w.chain = book([ours()]);
      await env.checks.reconcileFor('ag1');
      env.w.orders = [{ slot: 600n, slotIndex: 2, instructionIndex: 0, clientOrderId: id, orderSeq: 5555n, status: 'filled', placedOrderPresent: true, fillsBeforePlacement: 0, filledLots: 350n, terminal: true }];
      const doc = await env.checks.reconcileFor('ag1');
      assert.equal(doc.reservations[0]!.orderSeq, 4242n);
      assert.equal(doc.reservations[0]!.filledLots, null);
    });
  });

  it('a payload that does not match the deployment, or another strategy, is refused', async () => {
    const r = req(OPEN_ACTION(), 'o', 2);
    assert.equal(await refused(env.checks.check({ ...r, intent: { ...r.intent, dca: { deploymentId: 'other', agentId: 'ag1', action: OPEN_ACTION() } } })), 'payload_mismatch');
    assert.equal(await refused(env.checks.check({ ...r, purpose: 'dca_place' })), 'payload_mismatch');
    assert.equal(await refused(env.checks.check({ ...r, agent: { ...AGENT, strategyId: 'grid' } })), 'strategy_purpose');
  });
});
