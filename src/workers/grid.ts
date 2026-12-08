import { checkGridCaps, type GridCapInputs } from '../strategies/grid/caps.ts';
import { ORDER_TTL_SLOTS, RECONCILE_GRACE_TICKS } from '../strategies/grid/config.ts';
import { decideGrid, initialLedger, type GridLedger } from '../strategies/grid/engine.ts';
import type { AttemptOutcome, GridAction, GridControls, GridObservation } from '../strategies/grid/io.ts';
import type { GridPlan } from '../strategies/grid/plan.ts';
import type { Market } from '../domain/markets.ts';
import type { RunValuation } from '../store/run-valuation.ts';

export type GridRequest = GridControls['request'];
type Chain = Book & Pick<GridObservation, 'observedSlot' | 'positions' | 'orders' | 'stops'> & { accountEquityMicro: bigint | null };
type Book = Pick<GridObservation, 'bestBidTicks' | 'bestAskTicks'>;
type History = Pick<GridObservation, 'fills' | 'fillCursor' | 'historyComplete'>;
export interface JournalOutcome {
  outcome: AttemptOutcome;
  confirmedSlot: bigint | null;
}

export interface GridFrame {
  valuation?: RunValuation | null;
  valuationContaminated?: boolean;
  ledger: GridLedger;
  observedSlot: bigint;
  baseline: bigint | null;
  terminalSlot: bigint | null;
  // The decision journal. Retained across no-action ticks while its transaction is pending.
  action: GridAction | null;
  immediate: JournalOutcome | null;
}

export interface GridDeps {
  plan: GridPlan;
  market: Market;
  chain(minSlot: bigint): Promise<Chain>;
  book(chain: Chain): Promise<Book>;
  prices(): Promise<(NonNullable<GridObservation['mark']> & { markMicro?: bigint }) | null>;
  history(cursor: string | null): Promise<History>;
  statuses(ids: readonly bigint[]): Promise<GridObservation['orderStatuses']>;
  attempt(actionId: string, frame: GridFrame): Promise<JournalOutcome>;
  caps(): Promise<Pick<GridCapInputs, 'venueMarket' | 'platformUsedMicro'>>;
  killSwitch(): boolean;
  save(frame: GridFrame, newDecision?: boolean): Promise<void>;
  execute(action: GridAction, frame: GridFrame): Promise<JournalOutcome>;
  now(): number;
  log(message: string): void;
  watchdogMs: number;
}

export function startGrid(plan: GridPlan, startSlot: bigint, equity: bigint | null): GridFrame {
  if (startSlot <= 0n) throw new Error('A positive deploy slot is required');
  return { ledger: initialLedger(plan, startSlot), observedSlot: startSlot,
    baseline: equity === null ? null : equity > plan.amountMicro ? equity - plan.amountMicro : 0n,
    terminalSlot: null, action: null, immediate: null };
}

export function workerState(frame: GridFrame) {
  return { frame, request: 'none' as GridRequest, busy: false, halted: false, failures: 0,
    reconciliation: null as Promise<JournalOutcome> | null,
    haltReason: '', exposure: 'orders, position and stop unknown', equity: null as bigint | null, unknownTicks: 0,
    finished: frame.terminalSlot !== null && frame.observedSlot >= frame.terminalSlot + ORDER_TTL_SLOTS };
}

export type GridWorkerState = ReturnType<typeof workerState>;

export function requestGrid(state: GridWorkerState, request: Exclude<GridRequest, 'none'>) {
  if (state.request !== 'stop') state.request = request;
}

export const FUTURE_MARK_MS = 5_000;

export function equityText(state: GridWorkerState) {
  return state.equity === null ? 'equity unknown' : 'equity ' + state.equity + ' micro-USDC';
}

export function haltGrid(state: GridWorkerState, reason: string, log: GridDeps['log']) {
  state.halted = true;
  state.haltReason = reason;
  log(haltMessage(state));
}

export function haltMessage(state: Pick<GridWorkerState, 'haltReason' | 'exposure'>) {
  return 'WATCHDOG: ' + state.haltReason + '. Orders, position and stop may be open. Last observation: ' +
    state.exposure + '. Enter status, then stop to close, or resume after checking storage and the journal.\x07';
}

/** One foreground tick at a time. A slow send is allowed to settle under its original identity. */
export async function tickGrid(d: GridDeps, state: GridWorkerState): Promise<void> {
  if (state.busy || state.halted || state.finished) return;
  state.busy = true;
  const start = d.now();
  let stage = 'attempt journal';
  let writing = false;
  let expireReads = () => {};
  const deadline = new Promise<void>(resolve => { expireReads = resolve; });
  const timer = setTimeout(() => {
    if (writing) haltGrid(state, 'Slow ' + stage, d.log);
    expireReads();
  }, d.watchdogMs);
  // Discard late reads. Let a write or executor call settle before recovery.
  const read = <T>(result: Promise<T>) => Promise.race([result, deadline.then((): never => { throw new Error('timeout'); })]);
  const late = () => d.now() - start >= d.watchdogMs;
  const old = state.frame;
  try {
    const flight = old.ledger.inFlight;
    // Reconciliation can settle a journal row. A read timeout must not start a second writer.
    if (flight && !state.reconciliation) {
      state.reconciliation = d.attempt(flight.actionId, old).finally(() => { state.reconciliation = null; });
    }
    const report = state.reconciliation ? await read(state.reconciliation) : { outcome: { kind: 'none' } as const, confirmedSlot: null };
    if ('actionId' in report.outcome && report.outcome.actionId !== flight?.actionId) throw new Error();
    if (report.outcome.kind === 'confirmed' && report.confirmedSlot === null) throw new Error();
    const floor = report.confirmedSlot !== null && report.confirmedSlot > old.observedSlot ? report.confirmedSlot : old.observedSlot;
    stage = 'fill history';
    const history = await read(d.history(old.ledger.fillCursor));
    if (!history.historyComplete) throw new Error();
    // History can be newer than a lagging RPC. Request a snapshot that includes every fill we will apply.
    const minSlot = history.fills.reduce((s, f) => s > f.slot ? s : f.slot, floor);
    stage = 'chain snapshot';
    const chain = await read(d.chain(minSlot));
    if (chain.observedSlot < minSlot) throw new Error();
    stage = 'order book';
    const book = await read(d.book(chain));
    stage = 'mark and oracle';
    const mark = await read(d.prices());
    const nowMs = d.now();
    if (mark && mark.asOfMs - nowMs > FUTURE_MARK_MS) {
      stage += ' (mark ahead by ' + (mark.asOfMs - nowMs) + ' ms)';
      throw new Error();
    }
    if (mark && (!Number.isFinite(mark.asOfMs) || mark.markTicks <= 0n || mark.oracleTicks <= 0n)) throw new Error();
    const missing = old.ledger.slots.flatMap(s =>
      s.s === 'resting' && s.missingTicks + 1 >= RECONCILE_GRACE_TICKS && s.expiresAtSlot >= chain.observedSlot &&
      !chain.orders.some(o => o.symbol === d.market && o.orderSeq === s.orderSeq) ? [s.orderSeq] : []);
    stage = 'order statuses';
    const orderStatuses = missing.length ? await read(d.statuses(missing)) : [];
    if (missing.some(id => !orderStatuses.some(s => s.orderSeq === id))) throw new Error();
    stage = 'first placement caps';
    let capsOk = false;
    if (!old.ledger.started && mark && old.terminalSlot === null && state.request !== 'stop' && old.ledger.phase !== 'stopping') {
      const caps = await read(d.caps());
      capsOk = checkGridCaps({ ...caps, market: d.market, plan: { ...d.plan, markTicks: mark.markTicks,
        markMicro: mark.markMicro ?? mark.markTicks * d.plan.tickMicro } }).length === 0;
    }
    if (late() || state.halted) throw new Error();
    const request = state.request;
    const obs: GridObservation = { ...chain, ...book, ...history, orderStatuses, attempt: report.outcome, nowMs: d.now(), mark,
      agentEquityMicro: chain.accountEquityMicro === null || old.baseline === null ? null : chain.accountEquityMicro - old.baseline };
    const positions = obs.positions.filter(p => p.lots !== 0n);
    state.exposure = 'slot ' + obs.observedSlot + ', orders ' + obs.orders.length + ', position ' +
      (positions.map(p => p.symbol + ' ' + p.lots + ' lots').join(', ') || 'flat') + ', stops ' + obs.stops.length;
    state.equity = obs.agentEquityMicro;
    state.unknownTicks = state.equity === null && positions.length ? state.unknownTicks + 1 : 0;
    if (state.unknownTicks >= 20) d.log('WATCHDOG: equity unknown for ' + state.unknownTicks + ' ticks with a position open. Enter status.\x07');
    const decision = decideGrid({ plan: d.plan, market: d.market, amountMicro: d.plan.amountMicro }, old.ledger, obs,
      { capsOk, killSwitch: d.killSwitch(), request });
    const terminal = decision.phase === 'stopped' || decision.phase === 'stopped_out';
    const contaminated = old.valuationContaminated === true || ['foreign_fill', 'foreign_orders', 'foreign_positions', 'position_mismatch'].includes(decision.ledger.heldReason ?? '');
    const frame: GridFrame = { ledger: decision.ledger, baseline: old.baseline, observedSlot: obs.observedSlot,
      valuationContaminated: contaminated,
      valuation: chain.accountEquityMicro === null || contaminated ? null : {
        accountMicro: String(chain.accountEquityMicro), slot: String(obs.observedSlot), at: new Date(nowMs).toISOString(),
        terminal: terminal && !positions.length && old.terminalSlot !== null && obs.observedSlot >= old.terminalSlot + ORDER_TTL_SLOTS,
      },
      terminalSlot: terminal ? old.terminalSlot ?? obs.observedSlot : null,
      action: decision.action ?? (decision.ledger.inFlight ? old.action : null),
      immediate: decision.action || !decision.ledger.inFlight ? null : old.immediate };
    if (terminal && (obs.positions.some(p => p.lots !== 0n) || obs.orders.some(o => o.lastValidSlot === null || o.lastValidSlot >= obs.observedSlot))) {
      d.log('ALERT: live order or position after Grid stopped at observed slot ' + obs.observedSlot);
    }
    writing = true;
    stage = 'ledger and decision journal';
    await d.save(frame, decision.action !== null);
    state.frame = frame;
    if (request === state.request) state.request = 'none';
    if (decision.action) {
      stage = 'executor or outcome journal';
      const blocked = state.halted || late() || (decision.action.kind === 'place' && (state.request === 'pause' || state.request === 'stop'));
      const immediate: JournalOutcome = blocked
        ? { outcome: { kind: 'failed', actionId: decision.action.actionId, reason: 'abandoned' }, confirmedSlot: null }
        : await d.execute(decision.action, frame);
      const settled = { ...frame, immediate };
      await d.save(settled);
      state.frame = settled;
    }
    state.finished = frame.terminalSlot !== null && obs.observedSlot >= frame.terminalSlot + ORDER_TTL_SLOTS;
    state.failures = 0;
    // After a terminal phase the worker keeps reading for one order lifetime, so any order still in flight expires and
    // any late fill is seen before it exits. Say so, or a finished stop looks stuck.
    const watchEnd = frame.terminalSlot === null || state.finished ? null : frame.terminalSlot + ORDER_TTL_SLOTS;
    const watch = watchEnd === null ? '' : ' | final watch until slot ' + watchEnd + ' (about ' +
      Math.max(1, Math.ceil(Number(watchEnd - obs.observedSlot) * 0.4 / 60)) + ' min), then the worker exits by itself';
    d.log('slot ' + obs.observedSlot + ' | ' + decision.phase + ' | ' +
      (decision.action?.actionId ?? decision.heldReason ?? (decision.waiting.join(', ') || 'observe')) + ' | ' + equityText(state) + watch);
  } catch {
    // Upstream exceptions can contain credential-bearing URLs. The stage is the public failure reason.
    if (writing && !state.halted) haltGrid(state, 'Grid tick failed at ' + stage, d.log);
    else if (!state.halted) {
      state.failures++;
      d.log('WATCHDOG: Grid read failed at ' + stage + ' (streak ' + state.failures + '). Retrying.\x07');
    }
  } finally {
    clearTimeout(timer);
    if (writing && !state.halted && late()) haltGrid(state, 'Slow ' + stage, d.log);
    state.busy = false;
  }
}
