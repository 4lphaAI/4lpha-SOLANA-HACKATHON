import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DcaLedger } from '../src/strategies/futures-dca/engine.ts';
import type {
  DcaAction, DcaChainView, DcaControls, DcaDecision, DcaEngineInput, DcaObservation, DcaSettlement, DcaWants,
} from '../src/strategies/futures-dca/io.ts';
import { DCA_SHAPES } from '../src/strategies/futures-dca/config.ts';
import { EMPTY_WANTS, type DcaFrame, type DcaJournalOutcome } from '../src/store/dca-execution.ts';
import { dcaWorkerState, nextRoundCapital, settlementLine, startDcaFrame, tickDca, type DcaDeps } from '../src/workers/futures-dca.ts';
import { dcaArgs, dcaStartGuard, newDeploymentRefusal, previewDcaRound } from '../scripts/lib/dca-worker.ts';
import { unjournaledDcaOutcome } from '../scripts/lib/dca-runtime.ts';
import { WorkerRefusal } from '../scripts/lib/grid-plan.ts';
import type { TxAttempt } from '../src/store/execution.ts';
import type { VenueMarket } from '../src/venue/phoenix/types.ts';
import type { DcaNormalizedDraft } from '../src/strategies/futures-dca/validate.ts';

const NOW = 1_800_000_000_000;
const ledger = (n: number) => ({ version: 1, n } as unknown as DcaLedger);
const input = { deploymentId: 'dca:o:1', market: 'SOL', side: 'long', leverage: 1, shape: DCA_SHAPES[1]!, amountMicro: 100_000_000n,
  facts: { tickSize: 100n, baseLotsDecimals: 2 }, maintenanceMicro: () => 0n } satisfies DcaEngineInput;

function chainView(over: Partial<DcaChainView> = {}): DcaChainView {
  return { observedSlot: 2000n, position: { lots: 0n, sequence: null }, otherPositions: [], orders: [], conditionalAccountExists: true,
    conditionalCapacity: 32, conditionalOccupied: 0, conditionals: [], accountEquityMicro: 150_000_000n, bestBidTicks: 6700n, bestAskTicks: 6701n, ...over };
}

type Decision = DcaDecision<DcaLedger>;
function decision(over: Partial<Decision> = {}): Decision {
  return { ledger: ledger(1), action: null, settlement: null, phase: 'running', roundPhase: 'idle', roundNo: 1, heldReason: null,
    stopReason: null, waiting: [], alerts: [], wants: EMPTY_WANTS, ...over };
}

interface Harness {
  deps: DcaDeps;
  calls: string[];
  seen: { obs: DcaObservation; controls: DcaControls }[];
  logs: string[];
}

function harness(next: (obs: DcaObservation, controls: DcaControls) => Decision, over: Partial<DcaDeps> = {}): Harness {
  const calls: string[] = [];
  const seen: Harness['seen'] = [];
  const logs: string[] = [];
  const deps: DcaDeps = {
    input, baselineMicro: 0n, watchdogMs: 60_000, now: () => NOW, log: (m) => { logs.push(m); },
    decide: (_i, _l, obs, controls) => { seen.push({ obs, controls }); return next(obs, controls); },
    chain: async () => { calls.push('chain'); return chainView(); },
    mark: async () => ({ markTicks: 6700n, oracleTicks: 6700n, asOfMs: NOW }),
    trades: async () => { calls.push('trades'); return { rows: [], complete: true, cursor: 'c1' }; },
    positions: async (w) => { calls.push('positions:' + w.positionIds.join(',')); return []; },
    orderHistory: async () => { calls.push('orders'); return []; },
    externalFlow: async () => false,
    signerState: async () => ({ stopLatched: false, backupFrozen: false, terminal: false }),
    caps: async (c) => { calls.push('caps:' + c); return true; },
    committedK: async () => 100_000_000n,
    attempt: async (id) => ({ outcome: { kind: 'confirmed', actionId: id, signature: 's', slot: 1999n, transactionIndex: 3 }, confirmedSlot: 1999n }),
    killSwitch: () => false, flagOn: () => true,
    save: async (_f, nd) => { calls.push(nd ? 'save:decision' : 'save'); },
    commitSettlement: async () => { calls.push('commit'); return 'committed'; },
    execute: async (a) => { calls.push('execute:' + a.kind); return { outcome: { kind: 'open' }, confirmedSlot: null }; },
    ...over,
  };
  return { deps, calls, seen, logs };
}

const frame = (over: Partial<DcaFrame> = {}): DcaFrame => ({ ...startDcaFrame(ledger(0), 1500n), ...over });

test('a failed optional read marks only that source unavailable; the engine still decides', async () => {
  const h = harness(() => decision({ waiting: ['fills_lagging'] }), { trades: async () => { throw new Error('history 503'); } });
  const state = dcaWorkerState(frame());
  await tickDca(h.deps, state, 60_000);
  assert.equal(h.seen.length, 1);
  assert.equal(h.seen[0]!.obs.trades.available, false);
  assert.equal(h.seen[0]!.obs.chain.available, true);
  assert.deepEqual(h.seen[0]!.obs.positions, { available: true, value: [] }, 'nothing asked: an explicit empty answer, not unavailable');
  assert.ok(h.logs.at(-1)!.includes('unavailable: trades'));
  assert.equal(state.failures, 0);
});

test('a failed chain read skips the tick: an unreadable chain never reaches the engine as flat', async () => {
  const h = harness(() => decision(), { chain: async () => { throw new Error('rpc'); } });
  const state = dcaWorkerState(frame());
  await tickDca(h.deps, state, 60_000);
  assert.equal(h.seen.length, 0);
  assert.equal(state.failures, 1);
  assert.ok(h.logs.some((l) => l.startsWith('WATCHDOG: Futures DCA read failed at chain snapshot')));
});

test('a settlement is committed atomically with its frame, before any execution', async () => {
  const s: DcaSettlement = { kind: 'take_profit', deploymentId: 'dca:o:1', roundNo: 1, positionIds: ['p1'], netMicro: 1_000_000n,
    kBeforeMicro: 100_000_000n, kAfterMicro: 101_000_000n, closedAtMs: NOW, netLossHold: false };
  const h = harness(() => decision({ settlement: s }));
  await tickDca(h.deps, dcaWorkerState(frame({ roundPhase: 'closing' })), 60_000);
  assert.deepEqual(h.calls.filter((c) => c === 'commit' || c.startsWith('save') || c.startsWith('execute')), ['commit']);
  assert.ok(h.logs.some((l) => l.startsWith('ROUND SETTLED: round 1 take_profit, net 1000000')));
  // With an action in the same decision: commit, then the decision journal row, then the executor, then the outcome.
  const open: DcaAction = { kind: 'cancel_adds', actionId: 'a-1', mode: 'all', orders: [] };
  const h2 = harness(() => decision({ settlement: s, action: open }));
  await tickDca(h2.deps, dcaWorkerState(frame({ roundPhase: 'closing' })), 60_000);
  assert.deepEqual(h2.calls.filter((c) => c === 'commit' || c.startsWith('save') || c.startsWith('execute')), ['commit', 'save:decision', 'execute:cancel_adds', 'save']);
});

test('caps are computed at every eligible open with the round C, never only before the first placement (R4, S13)', async () => {
  const phases: Decision['roundPhase'][] = ['active', 'closing', 'idle', 'opening'];
  let i = 0;
  const h = harness(() => decision({ roundPhase: phases[i++] ?? 'idle' }), { chain: async () => chainView({ accountEquityMicro: 180_000_000n }) });
  const state = dcaWorkerState(frame({ roundPhase: 'idle' }));
  for (let t = 0; t < 4; t++) await tickDca(h.deps, state, 60_000);
  const caps = h.calls.filter((c) => c.startsWith('caps:'));
  // ticks 1 (idle before) and 4 (idle after the round settled) check caps; C = min(K 100, equity 180, cap 2000) = 100 USDC.
  assert.deepEqual(caps, ['caps:100000000', 'caps:100000000']);
  assert.deepEqual(h.seen.map((s) => s.controls.capsOk), [true, false, false, true]);
});

test('next round capital: min(K, verified equity, the round cap), and none without equity', () => {
  assert.equal(nextRoundCapital(100n, 150n, 0n), 100n);
  assert.equal(nextRoundCapital(100n, 150n, 70n), 80n, 'the owner baseline is not agent equity');
  assert.equal(nextRoundCapital(5_000_000_000n, 9_000_000_000n, 0n), 2_000_000_000n);
  assert.equal(nextRoundCapital(100n, null, 0n), null);
});

test('flag off: the worker runs, the engine is told, risk-adding sends are blocked but protection still executes (R27, S14)', async () => {
  const open: DcaAction = { kind: 'dca_open', actionId: 'o-1', roundNo: 1, side: 'buy', baseLots: 1n, limitTicks: 1n, anchorTicks: 1n, capitalMicro: 1n,
    bracket: { takeProfit: { triggerTicks: 2n, executionTicks: 2n }, stopLoss: { triggerTicks: 1n, executionTicks: 1n } } };
  const exposure = chainView({ position: { lots: 10n, sequence: 4 } });
  const h = harness(() => decision({ action: open }), { flagOn: () => false, chain: async () => exposure });
  const state = dcaWorkerState(frame());
  await tickDca(h.deps, state, 60_000);
  assert.equal(h.seen[0]!.controls.flagOn, false);
  assert.ok(!h.calls.includes('execute:dca_open'));
  assert.equal(state.frame.immediate?.outcome.kind, 'failed');
  const cancel: DcaAction = { kind: 'cancel_adds', actionId: 'c-1', mode: 'all', orders: [] };
  const h2 = harness(() => decision({ action: cancel }), { flagOn: () => false, chain: async () => exposure });
  await tickDca(h2.deps, dcaWorkerState(frame()), 60_000);
  assert.ok(h2.calls.includes('execute:cancel_adds'));
});

test('the previous decision wants drive this tick reads', async () => {
  const wants: DcaWants = { ...EMPTY_WANTS, positionIds: ['pos-9'], orderSeqs: [7n] };
  const h = harness(() => decision());
  await tickDca(h.deps, dcaWorkerState(frame({ wants })), 60_000);
  assert.ok(h.calls.includes('positions:pos-9'));
  assert.ok(h.calls.includes('orders'));
});

test('terminal final watch: a reported foreign position is not an alert; any other position is (R57)', async () => {
  const chain = async () => chainView({ position: { lots: 5n, sequence: 9 } });
  const h = harness(() => decision({ phase: 'stopped_out', waiting: ['foreign_position_left'] }), { chain });
  await tickDca(h.deps, dcaWorkerState(frame()), 60_000);
  assert.ok(!h.logs.some((l) => l.startsWith('ALERT: live order or position')));
  const h2 = harness(() => decision({ phase: 'stopped_out' }), { chain });
  await tickDca(h2.deps, dcaWorkerState(frame()), 60_000);
  assert.ok(h2.logs.some((l) => l.startsWith('ALERT: live order or position')));
});

test('an attempt outcome for another action halts nothing but skips the tick', async () => {
  const h = harness(() => decision(), {
    attempt: async (): Promise<DcaJournalOutcome> => ({ outcome: { kind: 'confirmed', actionId: 'other', signature: 's', slot: 1n, transactionIndex: 0 }, confirmedSlot: 1n }),
  });
  const pending: DcaAction = { kind: 'cancel_adds', actionId: 'mine', mode: 'all', orders: [] };
  const state = dcaWorkerState(frame({ action: pending }));
  await tickDca(h.deps, state, 60_000);
  assert.equal(h.seen.length, 0);
  assert.equal(state.failures, 1);
});

test('settlement lines name the actual reason', () => {
  assert.match(settlementLine({ kind: 'open_unfilled', openSignature: 'x'.repeat(88), roundNo: 2 }, 60_000), /round 2 open_unfilled/);
  assert.match(settlementLine({ kind: 'take_profit', deploymentId: 'd', roundNo: 3, positionIds: ['p'], netMicro: -5n, kBeforeMicro: 10n,
    kAfterMicro: 5n, closedAtMs: NOW, netLossHold: true }, 60_000), /round 3 take_profit.*round_net_loss/);
});

// ---------------------------------------------------------------- the operator script's pure parts

test('start guard: dry always; a new live deployment needs the flag; a resume or existing exposure starts with it off', () => {
  const base = { live: true, flagOn: false, resuming: false, exposure: false, signerConfigured: true };
  assert.equal(dcaStartGuard({ ...base, live: false }), null);
  assert.match(dcaStartGuard(base) ?? '', /STRATEGY_FUTURES_DCA_ENABLED/);
  assert.equal(dcaStartGuard({ ...base, resuming: true }), null);
  assert.equal(dcaStartGuard({ ...base, exposure: true }), null);
  assert.equal(dcaStartGuard({ ...base, flagOn: true }), null);
  assert.match(dcaStartGuard({ ...base, flagOn: true, signerConfigured: false }) ?? '', /signer/);
});

test('a new deployment needs a flat account with the allocation', () => {
  assert.equal(newDeploymentRefusal(chainView(), 100_000_000n), null);
  assert.match(newDeploymentRefusal(chainView({ position: { lots: 1n, sequence: 2 } }), 100_000_000n) ?? '', /flat/);
  assert.match(newDeploymentRefusal(chainView({ accountEquityMicro: 50_000_000n }), 100_000_000n) ?? '', /allocation/);
  assert.match(newDeploymentRefusal(chainView({ orders: [{ symbol: 'SOL', orderSeq: 1n, side: 'buy', priceTicks: 1n, remainingLots: 1n, lastValidSlot: null }] }), 1n) ?? '', /flat/);
});

test('worker args: dry by default, --ticks only in dry mode', () => {
  const owner = '11111111111111111111111111111111';
  const a = dcaArgs(['--plan=p.json', '--owner=' + owner, '--agent-wallet=w', '--start-slot=10', '--ticks=5']);
  assert.equal(a.live, false);
  assert.equal(a.ticks, 5);
  assert.throws(() => dcaArgs(['--plan=p.json', '--owner=' + owner, '--agent-wallet=w', '--start-slot=10', '--ticks=5', '--live']), /dry mode/);
  assert.throws(() => dcaArgs(['--plan=p.json', '--owner=' + owner, '--agent-wallet=w']), /start-slot/);
});

test('the dry preview prints the round-1 plan at the mark', () => {
  const vm: VenueMarket = { symbol: 'SOL', status: 'active', baseLotsDecimals: 2, tickSize: 100, takerFeeBps: 3.5, makerFeeBps: 0.5, maxLeverage: 25,
    leverageTiers: [{ maxSizeBaseLots: 1e12, maxLeverage: 25 }], openInterestCapLots: 10n ** 12n, openInterestLots: 0n, isolatedOnly: false, maintenanceBps: 5000 };
  const s = DCA_SHAPES.find((x) => x.id === 'ladder-3-15')!;
  const draft: DcaNormalizedDraft = { strategyId: 'futures-dca', market: 'SOL', side: 'long', shape: 'ladder-3-15',
    params: { leverage: 2, stepBps: s.stepBps, stepScalePct: s.stepScalePct, adds: s.adds, baseWeight: s.baseWeight, addWeight: s.addWeight,
      takeProfitBps: s.takeProfitBps, stopLossBps: s.stopLossBps }, amountMicro: '100000000' };
  const lines = previewDcaRound(draft, vm, '67.15');
  assert.ok(lines.some((l) => l === 'base 0.42 SOL at market, limit 67.82 USD'));
  assert.ok(lines.some((l) => l === 'add 1: 0.32 SOL at 65.13 USD'));
  assert.ok(lines.some((l) => l.startsWith('provisional take profit 68.84 USD | stop 59.69 USD')));
  assert.ok(lines.some((l) => l.startsWith('admission worst loss')));
});

test('a round opened after foreign evidence starts the valuation clean again; one still running from before stays out (mainnet 2026-12-08)', async () => {
  const at = (openedMs: number | null) => ({ version: 1, n: 1, round: openedMs === null ? null : { openFirstConfirmedMs: openedMs } } as unknown as DcaLedger);
  const equity = { chain: async () => chainView({ accountEquityMicro: 20_554_607n, observedSlot: 2100n }) };
  // the hold: contaminated, dated now
  const s = dcaWorkerState(frame());
  await tickDca(harness(() => decision({ phase: 'held', heldReason: 'foreign_fill', ledger: at(null) }), equity).deps, s, 60_000);
  assert.deepEqual([s.frame.valuationContaminated, s.frame.contaminatedAtMs, s.frame.valuation], [true, NOW, null]);
  // lifted, but the round in progress opened before the evidence: still out
  await tickDca(harness(() => decision({ ledger: at(NOW - 60_000), roundPhase: 'active' }), equity).deps, s, 60_000);
  assert.deepEqual([s.frame.valuationContaminated, s.frame.valuation], [true, null]);
  // a round the engine opened after it: clean, the equity counts again
  await tickDca(harness(() => decision({ ledger: at(NOW + 1), roundPhase: 'active' }), equity).deps, s, 60_000);
  assert.equal(s.frame.valuationContaminated, false);
  assert.equal(s.frame.contaminatedAtMs, null);
  assert.equal(s.frame.valuation?.accountMicro, '20554607');
  // a frame contaminated before the date existed: a round open now and running came after it (no Resume back then)
  const legacy = dcaWorkerState(frame({ valuationContaminated: true }));
  await tickDca(harness(() => decision({ ledger: at(NOW - 5_000), roundPhase: 'opening' }), equity).deps, legacy, 60_000);
  assert.equal(legacy.frame.valuationContaminated, false);
  // ... but not while held, nor between rounds
  const held = dcaWorkerState(frame({ valuationContaminated: true }));
  await tickDca(harness(() => decision({ phase: 'held', heldReason: 'allocation_changed', ledger: at(NOW - 5_000) }), equity).deps, held, 60_000);
  assert.equal(held.frame.valuationContaminated, true);
  const idle = dcaWorkerState(frame({ valuationContaminated: true }));
  await tickDca(harness(() => decision({ ledger: at(null) }), equity).deps, idle, 60_000);
  assert.equal(idle.frame.valuationContaminated, true);
});

test('each tick records the account equity at its slot for the dashboard; foreign activity contaminates it', async () => {
  const h = harness(() => decision(), { chain: async () => chainView({ accountEquityMicro: 19_995_130n, observedSlot: 2100n, position: { lots: -5n, sequence: 10 } }) });
  const state = dcaWorkerState(frame());
  await tickDca(h.deps, state, 60_000);
  assert.deepEqual(state.frame.valuation, { accountMicro: '19995130', slot: '2100', at: new Date(NOW).toISOString(), terminal: false });
  assert.equal(state.frame.valuationContaminated, false);
  // no equity in the read: no valuation this tick
  const h2 = harness(() => decision(), { chain: async () => chainView({ accountEquityMicro: null }) });
  const s2 = dcaWorkerState(frame());
  await tickDca(h2.deps, s2, 60_000);
  assert.equal(s2.frame.valuation, null);
  // a foreign position hold contaminates the run; it stays contaminated after the hold clears
  const h3 = harness(() => decision({ phase: 'held', heldReason: 'foreign_positions' }));
  const s3 = dcaWorkerState(frame());
  await tickDca(h3.deps, s3, 60_000);
  assert.equal(s3.frame.valuation, null);
  assert.equal(s3.frame.valuationContaminated, true);
  const h4 = harness(() => decision());
  await tickDca(h4.deps, s3, 60_000);
  assert.equal(s3.frame.valuation, null);
  // flat after the final watch: the run's final value
  const h5 = harness(() => decision({ phase: 'stopped' }), { chain: async () => chainView({ observedSlot: 1500n + 10_000n }) });
  const s5 = dcaWorkerState(frame({ phase: 'stopped', terminalSlot: 1500n }));
  await tickDca(h5.deps, s5, 60_000);
  assert.equal(s5.frame.valuation?.terminal, true);
});
test('a step the signer refuses names its refusal code in the log line; a sent step adds nothing', async () => {
  const cancel: DcaAction = { kind: 'cancel_adds', actionId: 'cancel_adds-4', mode: 'by_id', orders: [{ orderSeq: 7n, side: 'sell', priceTicks: 6800n }] };
  const h = harness(() => decision({ action: cancel, roundPhase: 'active' }), {
    execute: async (a) => ({ outcome: { kind: 'failed', actionId: a.actionId, reason: 'refused', refusal: 'dca:not_owned' }, confirmedSlot: null }),
  });
  await tickDca(h.deps, dcaWorkerState(frame()), 60_000);
  assert.ok(h.logs.some((l) => l.startsWith('round 1 | active | cancel_adds-4 | not sent: dca:not_owned | running')), h.logs.join('\n'));
  const h2 = harness(() => decision({ action: cancel, roundPhase: 'active' }));
  await tickDca(h2.deps, dcaWorkerState(frame()), 60_000);
  assert.ok(h2.logs.some((l) => l.startsWith('round 1 | active | cancel_adds-4 | running')), h2.logs.join('\n'));
});

test('a step that threw before the journal: no row for this action and agent means failed, anything else means halt (operator, 2026-12-08)', async () => {
  const row = (agentId: string, intentId: string, status: TxAttempt['status']) => ({ agentId, intentId, status } as TxAttempt);
  const journal = (rows: TxAttempt[]) => ({ listAttempts: async (f: { agentId?: string }) => rows.filter((r) => r.agentId === f.agentId) });
  const failed = { outcome: { kind: 'failed', actionId: 'dca_place-5', reason: 'abandoned' }, confirmedSlot: null };
  assert.deepEqual(await unjournaledDcaOutcome(journal([]), 'ag1', 'dca_place-5', new Error('rpc')), failed);
  assert.deepEqual(await unjournaledDcaOutcome(journal([row('ag1', 'dca_place-4', 'confirmed'), row('ag2', 'dca_place-5', 'sending')]), 'ag1', 'dca_place-5', new Error('rpc')), failed,
    "another action's row or another agent's row does not count");
  for (const status of ['prepared', 'refused', 'sending', 'confirmed', 'failed_on_chain', 'expired', 'unknown', 'abandoned'] as const) {
    assert.equal(await unjournaledDcaOutcome(journal([row('ag1', 'dca_place-5', status)]), 'ag1', 'dca_place-5', new Error('rpc')), null, status);
  }
  assert.equal(await unjournaledDcaOutcome(journal([]), 'ag1', 'dca_place-5', new WorkerRefusal('agent row mismatch')), null);
  assert.equal(await unjournaledDcaOutcome({ listAttempts: async () => { throw new Error('db down'); } }, 'ag1', 'dca_place-5', new Error('rpc')), null);
});

test('the worker retries a step that threw before the journal, and halts as before when the hook says so, is absent, or the worker already halted (operator, 2026-12-08)', async () => {
  const place: DcaAction = { kind: 'dca_place', actionId: 'dca_place-5', roundNo: 1, orders: [{ slot: 0, side: 'buy', priceTicks: 6600n, lots: 10n, clientOrderId: 1n, lastValidSlot: 5000n }] };
  const run = async (over: Partial<DcaDeps>) => {
    const frames: DcaFrame[] = [];
    const h = harness(() => decision({ action: place, roundPhase: 'active' }), { save: async (f) => { frames.push(f); }, ...over });
    const state = dcaWorkerState(frame());
    await tickDca(h.deps, state, 60_000);
    return { state, frames, logs: h.logs };
  };
  const failed: DcaJournalOutcome = { outcome: { kind: 'failed', actionId: 'dca_place-5', reason: 'abandoned' }, confirmedSlot: null };
  const thrown = async () => { throw new Error('rpc blip'); };
  const ok = await run({ execute: thrown, unjournaled: async () => failed });
  assert.equal(ok.state.halted, false);
  assert.deepEqual(ok.frames.at(-1)?.immediate, failed, 'the outcome is saved for a restart');
  assert.ok(ok.logs.some((l) => l === 'dca_place-5 not sent: a read failed before anything was journaled. The engine retries it.'), ok.logs.join('\n'));
  assert.ok(ok.logs.some((l) => l.includes('dca_place-5 | not sent: abandoned')), ok.logs.join('\n'));
  for (const over of [{ execute: thrown, unjournaled: async () => null }, { execute: thrown }] as Partial<DcaDeps>[]) {
    const r = await run(over);
    assert.equal(r.state.halted, true);
    assert.equal(r.state.haltReason, 'Futures DCA tick failed at executor or outcome journal');
    assert.equal(r.frames.at(-1)?.immediate ?? null, null);
  }
  let asked = 0;
  const watchdog = await run({ unjournaled: async () => { asked++; return failed; } });
  assert.equal(watchdog.state.halted, false, 'a clean step never consults the hook');
  assert.equal(asked, 0);
  let st: { halted: boolean } | null = null;
  const already = harness(() => decision({ action: place, roundPhase: 'active' }), {
    execute: async () => { st!.halted = true; throw new Error('rpc blip'); }, unjournaled: async () => { asked++; return failed; },
  });
  const s2 = dcaWorkerState(frame());
  st = s2;
  await tickDca(already.deps, s2, 60_000);
  assert.equal(s2.halted, true);
  assert.equal(asked, 0, 'a worker halted during the step (the watchdog) is not retried');
});
