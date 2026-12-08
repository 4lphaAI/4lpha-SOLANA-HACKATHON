// The Futures DCA worker tick (docs/specs/futures-dca.md v0.4.1 sections 5.1, 7 and 3.7). FULL-CHAIN ITEM.
// One foreground tick at a time, as workers/grid.ts: read timeouts, a watchdog, halt on a failed write, the persisted
// frame with its decision journal, and the final watch after a terminal phase. Differences from Grid:
//
// - Each source is read on its own into Available<...>. A failed read marks THAT source unavailable; the engine takes
//   only the actions whose evidence is present (spec 5.1, R51). Only a failed chain read skips the tick: an empty
//   position list means flat, so an unreadable chain must never reach the engine.
// - Caps are computed at every eligible open (the last decision left the round idle), for that round's C, with the
//   market usage of other agents only (self-excluded, R4). Never only before the first placement (Grid's S13 trap).
// - The flag and the kill switch go to the engine every tick; with the flag off the worker still runs (protection,
//   outcomes, cleanup and stopping), and the executor re-checks the flag before any risk-adding send (R27, S14).
// - The previous decision's `wants` drives this tick's position and order-history reads.
// - A settlement is committed atomically with the frame through the store before anything is executed (spec 3.7, B1).
// - The terminal final watch does not alert on a position the engine reported as positively foreign (R57).
import { ORDER_TTL_SLOTS } from '../strategies/grid/config.ts';
import { MAX_ROUND_CAPITAL_MICRO } from '../strategies/futures-dca/config.ts';
import { dcaLedgerFromJson, dcaLedgerToJson, type DcaLedger } from '../strategies/futures-dca/engine.ts';
import type {
  Available, DcaAction, DcaChainView, DcaControls, DcaDecision, DcaEngineInput, DcaMark, DcaObservation, DcaOrderRecord,
  DcaPositionRecord, DcaSettlement, DcaSignerState, DcaTrade, DcaWants,
} from '../strategies/futures-dca/io.ts';
import { EMPTY_WANTS, dcaWatchComplete, type DcaFrame, type DcaJournalOutcome } from '../store/dca-execution.ts';

export type DcaRequest = DcaControls['request'];

/** Everything the tick reads, executes and persists. Each read is independent; see the header. */
export interface DcaDeps {
  readonly input: DcaEngineInput;
  /** The pure engine; decideDca in production, a fake in tests. */
  decide(input: DcaEngineInput, ledger: DcaLedger, obs: DcaObservation, controls: DcaControls): DcaDecision<DcaLedger>;
  /** One atomic chain read at or after `minSlot` (required: its failure skips the tick). */
  chain(minSlot: bigint): Promise<DcaChainView>;
  mark(): Promise<DcaMark | null>;
  /** Trade history v2 after the cursor, oldest first. */
  trades(cursor: string | null): Promise<{ readonly rows: readonly DcaTrade[]; readonly complete: boolean; readonly cursor: string | null; readonly unparsed?: readonly string[] }>;
  /** Positions-API records the engine asked for. Only called when `wants` asks for any. */
  positions(wants: DcaWants): Promise<readonly DcaPositionRecord[]>;
  /** Order-history rows the engine asked for. Only called when `wants` asks for any. */
  orderHistory(wants: DcaWants): Promise<readonly DcaOrderRecord[]>;
  /** Scoped collateral history after the deploy coordinates: true when any deposit, withdrawal or transfer exists. */
  externalFlow(): Promise<boolean>;
  /** The signer's durable decisions for this deployment (B3). */
  signerState(): Promise<DcaSignerState>;
  /** Caps for an open of `capitalMicro` at `markTicks`, other agents' usage only (W9). True when they pass. */
  caps(capitalMicro: bigint, markTicks: bigint): Promise<boolean>;
  /** The committed accounted capital K (store). */
  committedK(): Promise<bigint>;
  /** The outcome of the in-flight action from the executor journal (reconciling first). */
  attempt(actionId: string, frame: DcaFrame): Promise<DcaJournalOutcome>;
  killSwitch(): boolean;
  flagOn(): boolean;
  /** Persists the frame; `newDecision` when an action is about to be executed. */
  save(frame: DcaFrame, newDecision?: boolean): Promise<void>;
  /** Commits the settlement and the frame in one atomic write (store.commitSettlement). */
  commitSettlement(settlement: DcaSettlement, frame: DcaFrame): Promise<'committed' | 'replayed'>;
  execute(action: DcaAction, frame: DcaFrame): Promise<DcaJournalOutcome>;
  /**
   * Live only (spec 7, operator 2026-12-08): the outcome of a step that threw before the executor journaled anything
   * (nothing was signed or sent), or null when the worker must halt as before.
   */
  unjournaled?(actionId: string, error: unknown): Promise<DcaJournalOutcome | null>;
  now(): number;
  log(message: string): void;
  readonly watchdogMs: number;
  /** USDC beyond the allocation at deploy: agent equity = account equity - baseline. */
  readonly baselineMicro: bigint;
  /**
   * The operator cleared a latched hold: the signer's own hold for the same reason (its `round_net_loss` hold,
   * ruling 6) is cleared in the same tick, before the engine decides, so the next open is not refused.
   */
  clearHold?(heldReason: string | null): Promise<void>;
}

export function startDcaFrame(ledger: DcaLedger, observedSlot: bigint): DcaFrame {
  return { ledgerJson: dcaLedgerToJson(ledger), observedSlot, terminalSlot: null, action: null, immediate: null,
    phase: 'running', roundPhase: 'idle', roundNo: 1, heldReason: null, wants: EMPTY_WANTS, tradeCursor: null, foreignPositionLeft: false };
}

export function dcaWorkerState(frame: DcaFrame) {
  return { frame, request: 'none' as DcaRequest, busy: false, halted: false, failures: 0, haltReason: '',
    reconciliation: null as Promise<DcaJournalOutcome> | null,
    exposure: 'orders, position and bracket unknown', unavailable: [] as string[],
    finished: dcaWatchComplete(frame, ORDER_TTL_SLOTS) };
}

export type DcaWorkerState = ReturnType<typeof dcaWorkerState>;

export function requestDca(state: DcaWorkerState, request: Exclude<DcaRequest, 'none'>) {
  if (state.request !== 'stop') state.request = request;
}

export const DCA_FUTURE_MARK_MS = 5_000;

export function haltDca(state: DcaWorkerState, reason: string, log: DcaDeps['log']) {
  state.halted = true;
  state.haltReason = reason;
  log(dcaHaltMessage(state));
}

export function dcaHaltMessage(state: Pick<DcaWorkerState, 'haltReason' | 'exposure'>) {
  return 'WATCHDOG: ' + state.haltReason + '. Orders, position and bracket may be open. Last observation: ' +
    state.exposure + '. Enter status, then stop to close, or resume after checking storage and the journal.\x07';
}

const wantsAny = (w: DcaWants, kind: 'positions' | 'orders') => kind === 'positions'
  ? w.positionIds.length > 0 || w.openJoins.length > 0 || w.positionsSinceSlot !== null
  : w.orderRows.length > 0 || w.orderSeqs.length > 0;

const fmt = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? String(x) : x));

/** The settlement line of spec 7, with its actual reason. */
export function settlementLine(s: DcaSettlement, cooldownMs: number): string {
  if (s.kind === 'take_profit') {
    return 'ROUND SETTLED: round ' + s.roundNo + ' take_profit, net ' + s.netMicro + ' micro-USDC, K ' + s.kAfterMicro +
      (s.netLossHold ? ' | negative net: held round_net_loss, no next round until reviewed' :
        ' | next open after ' + new Date(s.closedAtMs + cooldownMs).toISOString());
  }
  return 'ROUND SETTLED: round ' + s.roundNo + ' open_unfilled (open ' + s.openSignature.slice(0, 12) + '), round number kept, retry after the backoff';
}

/** The capital the engine sizes the next round with (spec 3.1): min(K, verified agent equity, round cap). */
export function nextRoundCapital(k: bigint, accountEquityMicro: bigint | null, baselineMicro: bigint): bigint | null {
  if (accountEquityMicro === null) return null;
  const equity = accountEquityMicro - baselineMicro;
  let c = k < equity ? k : equity;
  if (c > MAX_ROUND_CAPITAL_MICRO) c = MAX_ROUND_CAPITAL_MICRO;
  return c > 0n ? c : null;
}

/**
 * The executor call for one action (spec 7, operator 2026-12-08, as Grid): a step that threw before anything was
 * journaled is reported failed ('abandoned') and retried by the engine, instead of halting the worker. Anything else
 * rethrows: the tick halts as before.
 */
async function executeOrRetry(d: DcaDeps, state: DcaWorkerState, action: DcaAction, frame: DcaFrame): Promise<DcaJournalOutcome> {
  try {
    return await d.execute(action, frame);
  } catch (error) {
    const retry = state.halted || !d.unjournaled ? null : await d.unjournaled(action.actionId, error).catch(() => null);
    if (!retry) throw error;
    d.log(action.actionId + ' not sent: a read failed before anything was journaled. The engine retries it.');
    return retry;
  }
}

/** One foreground tick. A slow send is allowed to settle under its original identity. */
export async function tickDca(d: DcaDeps, state: DcaWorkerState, cooldownMs: number): Promise<void> {
  if (state.busy || state.halted || state.finished) return;
  state.busy = true;
  const start = d.now();
  let stage = 'attempt journal';
  let writing = false;
  let sendNote = '';
  let expireReads = () => {};
  const deadline = new Promise<void>((resolve) => { expireReads = resolve; });
  const timer = setTimeout(() => {
    if (writing) haltDca(state, 'Slow ' + stage, d.log);
    expireReads();
  }, d.watchdogMs);
  const read = <T,>(result: Promise<T>) => Promise.race([result, deadline.then((): never => { throw new Error('timeout'); })]);
  /** An optional source: its failure is recorded and reported unavailable, never a skipped tick. */
  const optional = async <T,>(name: string, f: () => Promise<T>): Promise<Available<T>> => {
    try { return { available: true, value: await read(f()) }; } catch {
      state.unavailable.push(name);
      return { available: false };
    }
  };
  const late = () => d.now() - start >= d.watchdogMs;
  const old = state.frame;
  try {
    state.unavailable = [];
    const ledger = dcaLedgerFromJson(old.ledgerJson);
    const flightId = old.action?.actionId ?? null;
    if (flightId && !state.reconciliation) {
      state.reconciliation = d.attempt(flightId, old).finally(() => { state.reconciliation = null; });
    }
    const report: DcaJournalOutcome = state.reconciliation ? await read(state.reconciliation) : { outcome: { kind: 'none' }, confirmedSlot: null };
    if ('actionId' in report.outcome && report.outcome.actionId !== flightId) throw new Error('attempt identity');
    if (report.outcome.kind === 'confirmed' && report.confirmedSlot === null) throw new Error('confirmed without slot');
    const floor = report.confirmedSlot !== null && report.confirmedSlot > old.observedSlot ? report.confirmedSlot : old.observedSlot;

    // Optional sources first, so the chain read can be asked for a slot at or after the newest trade applied.
    stage = 'trade history';
    const trades = await optional('trades', () => d.trades(old.tradeCursor));
    const tradeFloor = trades.available ? trades.value.rows.reduce((s, t) => (t.slot > s ? t.slot : s), floor) : floor;
    stage = 'chain snapshot';
    const chain = await read(d.chain(tradeFloor));
    if (chain.observedSlot < tradeFloor) throw new Error('chain behind');
    stage = 'mark';
    const rawMark = await optional('mark', () => d.mark());
    const markBad = rawMark.available && rawMark.value !== null && (!Number.isFinite(rawMark.value.asOfMs) ||
      rawMark.value.asOfMs - d.now() > DCA_FUTURE_MARK_MS || rawMark.value.markTicks <= 0n || rawMark.value.oracleTicks <= 0n);
    if (markBad) state.unavailable.push('mark');
    const mark: Available<DcaMark | null> = markBad ? { available: false } : rawMark;
    const wants = old.wants;
    stage = 'positions';
    const positions: Available<readonly DcaPositionRecord[]> = wantsAny(wants, 'positions')
      ? await optional('positions', () => d.positions(wants)) : { available: true, value: [] };
    stage = 'order history';
    const orderHistory: Available<readonly DcaOrderRecord[]> = wantsAny(wants, 'orders')
      ? await optional('order history', () => d.orderHistory(wants)) : { available: true, value: [] };
    stage = 'collateral history';
    const externalFlow = await optional('collateral history', () => d.externalFlow());
    stage = 'signer state';
    const signer = await optional('signer state', () => d.signerState());

    // Caps at every eligible open (W9, R4): the last decision left the round idle and the agent running.
    stage = 'open caps';
    let capsOk = false;
    if (old.roundPhase === 'idle' && old.terminalSlot === null && old.phase === 'running' && state.request !== 'stop' && mark.available && mark.value) {
      try {
        const c = nextRoundCapital(await read(d.committedK()), chain.accountEquityMicro, d.baselineMicro);
        capsOk = c !== null && await read(d.caps(c, mark.value.markTicks));
      } catch { state.unavailable.push('caps'); }
    }
    if (late() || state.halted) throw new Error('late');

    const request = state.request;
    const obs: DcaObservation = {
      nowMs: d.now(), chain: { available: true, value: chain }, mark, trades, positions, orderHistory, externalFlow,
      attempt: report.outcome, signer,
    };
    const controls: DcaControls = { killSwitch: d.killSwitch(), flagOn: d.flagOn(), request, capsOk };
    if (request === 'clear_hold' && old.phase === 'held' && d.clearHold) {
      stage = 'signer hold clear';
      await read(d.clearHold(old.heldReason));
    }
    const decision = d.decide(d.input, ledger, obs, controls);
    state.exposure = 'slot ' + chain.observedSlot + ', orders ' + chain.orders.length + ', position ' + chain.position.lots +
      ' lots, conditionals ' + chain.conditionals.length;
    const terminal = decision.phase === 'stopped' || decision.phase === 'stopped_out';
    const foreignPositionLeft = old.foreignPositionLeft || decision.waiting.includes('foreign_position_left') ||
      decision.alerts.some((a) => a.includes('foreign_position_left'));
    // Display-only valuation for the dashboard (as the Grid worker): the account equity at this slot; a flat account
    // after the final watch is the run's final value. Foreign activity contaminates it, until a round the engine opens
    // later: its open gates verified the account equity equals the agent's own capital K, a flat account and no
    // external flow, so nothing foreign from before is left in the equity (mainnet 2026-12-08: a false foreign_fill
    // hold hid the PnL for good). A frame contaminated before contaminatedAtMs existed dates it at 0: no Resume lifted a
    // hold back then, so a round open now and running came after it.
    const suspect = foreignPositionLeft ||
      ['foreign_fill', 'foreign_orders', 'foreign_positions', 'position_mismatch'].includes(decision.heldReason ?? '');
    const roundOpenedMs = decision.ledger.round?.openFirstConfirmedMs ?? null;
    const cleanAgain = old.valuationContaminated === true && !suspect && decision.phase === 'running' && decision.heldReason === null &&
      roundOpenedMs !== null && roundOpenedMs > (old.contaminatedAtMs ?? 0);
    const contaminated = suspect || (old.valuationContaminated === true && !cleanAgain);
    const contaminatedAtMs = suspect ? d.now() : contaminated ? old.contaminatedAtMs ?? 0 : null;
    const flat = chain.position.lots === 0n && chain.otherPositions.length === 0;
    const valuation = chain.accountEquityMicro === null || contaminated ? null : {
      accountMicro: String(chain.accountEquityMicro), slot: String(chain.observedSlot), at: new Date(d.now()).toISOString(),
      terminal: terminal && flat && old.terminalSlot !== null && chain.observedSlot >= old.terminalSlot + ORDER_TTL_SLOTS,
    };
    const frame: DcaFrame = {
      ledgerJson: dcaLedgerToJson(decision.ledger), observedSlot: chain.observedSlot,
      terminalSlot: terminal ? old.terminalSlot ?? chain.observedSlot : null,
      // The decision journal keeps the in-flight action across no-action ticks until it settles.
      action: decision.action ?? (report.outcome.kind === 'open' || (flightId !== null && report.outcome.kind === 'none') ? old.action : null),
      immediate: decision.action ? null : report.outcome.kind === 'open' ? old.immediate : null,
      phase: decision.phase, roundPhase: decision.roundPhase, roundNo: decision.roundNo, heldReason: decision.heldReason,
      wants: decision.wants, tradeCursor: trades.available && trades.value.complete ? trades.value.cursor ?? old.tradeCursor : old.tradeCursor,
      foreignPositionLeft, valuation, valuationContaminated: contaminated, contaminatedAtMs,
    };
    if (terminal) {
      const liveOrders = chain.orders.some((o) => o.lastValidSlot === null || o.lastValidSlot >= chain.observedSlot);
      if (liveOrders || (chain.position.lots !== 0n && !foreignPositionLeft)) {
        d.log('ALERT: live order or position after Futures DCA stopped at observed slot ' + chain.observedSlot);
      }
    }
    writing = true;
    if (decision.settlement) {
      stage = 'settlement commit';
      const r = await d.commitSettlement(decision.settlement, frame);
      d.log(settlementLine(decision.settlement, cooldownMs) + (r === 'replayed' ? ' (already committed)' : ''));
    } else {
      stage = 'ledger and decision journal';
      await d.save(frame, decision.action !== null);
    }
    state.frame = frame;
    if (request === state.request) state.request = 'none';
    for (const a of decision.alerts) d.log(a.startsWith('WATCHDOG') || a.startsWith('ROUND') || a.startsWith('ALERT') ? a + (a.startsWith('WATCHDOG') ? '\x07' : '') : 'ALERT: ' + a);
    if (decision.action) {
      if (decision.settlement) await d.save(frame, true); // record the decision before the executor's journal row
      stage = 'executor or outcome journal';
      const risky = decision.action.kind === 'dca_open' || decision.action.kind === 'dca_place';
      const blocked = state.halted || late() || (risky && (state.request === 'pause' || state.request === 'stop' || !d.flagOn() || d.killSwitch()));
      const immediate: DcaJournalOutcome = blocked
        ? { outcome: { kind: 'failed', actionId: decision.action.actionId, reason: 'abandoned' }, confirmedSlot: null }
        : await executeOrRetry(d, state, decision.action, frame);
      // the refusal code (a signer reason, never transaction bytes) goes in the log line: a refused step was invisible
      if (immediate.outcome.kind === 'failed') sendNote = ' | not sent: ' + (immediate.outcome.refusal ?? immediate.outcome.reason);
      const settled = { ...frame, immediate };
      await d.save(settled);
      state.frame = settled;
    }
    state.finished = dcaWatchComplete(frame, ORDER_TTL_SLOTS);
    state.failures = 0;
    const watchEnd = frame.terminalSlot === null || state.finished ? null : frame.terminalSlot + ORDER_TTL_SLOTS;
    const watch = watchEnd === null ? '' : ' | final watch until slot ' + watchEnd + ', then the worker exits by itself';
    const headline = decision.action?.actionId ?? (decision.heldReason ? 'held:' + decision.heldReason : decision.waiting.join(', ') || 'observe');
    d.log('round ' + decision.roundNo + ' | ' + decision.roundPhase + ' | ' + headline + sendNote + ' | ' + decision.phase +
      (state.unavailable.length ? ' | unavailable: ' + state.unavailable.join(', ') : '') + watch);
  } catch {
    // Upstream exceptions can carry credential-bearing URLs: the stage is the public failure reason.
    if (writing && !state.halted) haltDca(state, 'Futures DCA tick failed at ' + stage, d.log);
    else if (!state.halted) {
      state.failures++;
      d.log('WATCHDOG: Futures DCA read failed at ' + stage + ' (streak ' + state.failures + '). Retrying.\x07');
    }
  } finally {
    clearTimeout(timer);
    if (writing && !state.halted && late()) haltDca(state, 'Slow ' + stage, d.log);
    state.busy = false;
  }
}

/** The dry preview's executor: it records what it would send and binds nothing. */
export function dryDcaOutcome(action: DcaAction, output: DcaDeps['log']): DcaJournalOutcome {
  output('DRY would send ' + fmt(action));
  return { outcome: { kind: 'failed', actionId: action.actionId, reason: 'refused' }, confirmedSlot: null };
}
