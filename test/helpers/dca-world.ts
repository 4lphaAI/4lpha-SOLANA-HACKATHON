// A small deterministic Phoenix for Futures DCA engine tests: one market, one trader, a bracket that fires on the mark,
// resting adds that fill when the mark crosses them, a positions API with closeReason, and delays on each feed.
// Test-only. It models evidence, not prices: every fill and outcome is produced the way Phoenix reports it.
import type { DcaShape } from '../../src/strategies/futures-dca/config.ts';
import { decideDca, initialDcaLedger, dcaLedgerFromJson, dcaLedgerToJson, type DcaLedger } from '../../src/strategies/futures-dca/engine.ts';
import type {
  DcaAction, DcaAttemptOutcome, DcaBookOrder, DcaConditionalView, DcaControls, DcaDecision, DcaEngineInput, DcaObservation,
  DcaOrderRecord, DcaPositionRecord, DcaSettlement, DcaTrade,
} from '../../src/strategies/futures-dca/io.ts';
import type { DcaMarketFacts } from '../../src/strategies/futures-dca/plan.ts';

export const SOL: DcaMarketFacts = { tickSize: 100n, baseLotsDecimals: 2 };
export const SHAPE: DcaShape = { stepBps: 300, stepScalePct: 100, adds: 3, baseWeight: 20, addWeight: 15, takeProfitBps: 150, stopLossBps: 1200 };

export function engineInput(over: Partial<DcaEngineInput> = {}): DcaEngineInput {
  return {
    deploymentId: 'dep-1', market: 'SOL', side: 'long', leverage: 1, shape: SHAPE, amountMicro: 100_000_000n, facts: SOL,
    maintenanceMicro: () => 0n, ...over,
  };
}

interface Cond { index: number; seq: bigint; tp: bigint | null; sl: bigint | null; tpExec: bigint; slExec: bigint; posSeq: number; active: boolean }
interface Pos { id: string; seq: number; openKey: string; lots: bigint; cost: bigint; closed: boolean; closeReason: DcaPositionRecord['closeReason']; trades: { key: string; tpsl: 'takeProfit' | 'stopLoss' | null; visibleAt: number; labelAt?: number }[]; netMicro: bigint; labelAt?: number }

export interface WorldOptions {
  /** Ticks before a new trade row appears in trade history. */
  tradeDelay?: number;
  /** Ticks before a position record (or its close) appears in the positions API. */
  positionDelay?: number;
  /** Phoenix's take-profit leg fills (true) or fails all-or-none (false). */
  tpLegFills?: boolean;
  /** Position trades listed newest first, as Phoenix's API does (default true). */
  newestFirst?: boolean;
  /** Return only the positions the engine asked for in its last decision's wants (default true). */
  filterByWants?: boolean;
  /** Ticks an attempt stays open after it landed (its trades may be visible first). */
  confirmDelay?: number;
  /** The confirmation carries no transaction index. */
  nullTxIndex?: boolean;
  /**
   * Ticks a leg's close shows in the positions API as closeReason "closed" with an unlabelled closing trade before
   * Phoenix labels it takeProfit or stopLoss (mainnet 2026-12-08).
   */
  legLabelDelay?: number;
}

export class World {
  input: DcaEngineInput;
  now = 1_000_000;
  slot = 1000n;
  mark = 10_000n;
  equity = 100_000_000n;
  position: Pos | null = null;
  positions: Pos[] = [];
  orders: (DcaBookOrder & { clientOrderId: bigint })[] = [];
  conds: Cond[] = [];
  condAccount = false;
  condSeq = 1n;
  posSeq = 0;
  orderSeq = 100n;
  txIndex = 3;
  trades: { row: DcaTrade; visibleAt: number }[] = [];
  records: { pos: Pos; visibleAt: number; closedVisibleAt: number | null }[] = [];
  orderRows: DcaOrderRecord[] = [];
  attempt: DcaAttemptOutcome = { kind: 'none' };
  attemptOpenTicks = 0;
  pendingOutcome: DcaAttemptOutcome | null = null;
  tick = 0;
  externalFlow = false;
  flows: boolean | null = false;
  signer = { stopLatched: false, backupFrozen: false, terminal: false };
  settlements: DcaSettlement[] = [];
  actions: DcaAction[] = [];
  opts: Required<WorldOptions>;
  failNext: { kind: DcaAction['kind']; reason: 'failed_on_chain' | 'simulation_failed' | 'refused'; times: number; refusal?: string } | null = null;
  baseFillPrice: bigint | null = null;
  baseFillsNothing = false;
  ledger: DcaLedger;
  controls: DcaControls = { killSwitch: false, flagOn: true, request: 'none', capsOk: true };
  unavailable = new Set<'chain' | 'mark' | 'trades' | 'positions' | 'orders' | 'flows'>();
  lastDecision: DcaDecision<DcaLedger> | null = null;

  constructor(input = engineInput(), opts: WorldOptions = {}) {
    this.input = input;
    this.opts = { tradeDelay: 0, positionDelay: 0, tpLegFills: true, newestFirst: true, filterByWants: true, confirmDelay: 0, nullTxIndex: false, legLabelDelay: 0, ...opts };
    this.ledger = initialDcaLedger(input, 500n, this.now);
  }

  private sig(kind: string) { return `sig-${kind}-${this.tick}-${this.slot}`; }

  observe(): DcaObservation {
    const pos = this.position;
    const chainView = {
      observedSlot: this.slot,
      position: { lots: pos ? (this.input.side === 'long' ? pos.lots : -pos.lots) : 0n, sequence: pos ? pos.seq : null },
      otherPositions: [],
      orders: this.orders.map(({ clientOrderId: _c, ...o }) => o),
      conditionalAccountExists: this.condAccount,
      conditionalCapacity: 32,
      conditionalOccupied: this.conds.length,
      conditionals: this.conds.map((c): DcaConditionalView => {
        const long = this.input.side === 'long';
        const tpLeg = { active: c.active && c.tp !== null, kind: 'ioc' as const, tradeSide: (long ? 'sell' : 'buy') as 'buy' | 'sell', direction: (long ? 'greater' : 'less') as 'greater' | 'less', triggerTicks: c.tp ?? 0n, executionTicks: c.tpExec, positionSequenceNumber: c.posSeq };
        const slLeg = { active: c.active && c.sl !== null, kind: 'ioc' as const, tradeSide: (long ? 'sell' : 'buy') as 'buy' | 'sell', direction: (long ? 'less' : 'greater') as 'greater' | 'less', triggerTicks: c.sl ?? 0n, executionTicks: c.slExec, positionSequenceNumber: c.posSeq };
        return { index: c.index, sequenceNumber: c.seq, active: c.active, unattached: true, usePercent: true, percent: 100,
          greater: long ? tpLeg : slLeg, less: long ? slLeg : tpLeg };
      }),
      accountEquityMicro: this.equity,
      bestBidTicks: this.mark - 1n,
      bestAskTicks: this.mark + 1n,
    };
    const visibleTrades = this.trades.filter((t) => t.visibleAt <= this.tick).map((t) => t.row);
    const wants = this.lastDecision?.wants;
    const wanted = (r: { pos: Pos }) => !this.opts.filterByWants || (wants !== undefined && (wants.positionIds.includes(r.pos.id) ||
      (wants.positionsSinceSlot !== null && r.pos.openKey !== '' && BigInt(r.pos.openKey.split(':')[0]!) >= wants.positionsSinceSlot)));
    const recs = this.records.filter((r) => r.visibleAt <= this.tick && wanted(r)).map((r): DcaPositionRecord => {
      const closedVisible = r.pos.closed && r.closedVisibleAt !== null && r.closedVisibleAt <= this.tick;
      const unlabelled = (at: number | undefined) => at !== undefined && this.tick < at;
      return {
        positionId: r.pos.id, symbol: 'SOL', status: closedVisible ? 'closed' : 'open', side: this.input.side, openKey: r.pos.openKey,
        closeReason: closedVisible ? (unlabelled(r.pos.labelAt) ? 'closed' : r.pos.closeReason) : null, complete: closedVisible || !r.pos.closed,
        netPnlMicro: closedVisible ? r.pos.netMicro : null,
        trades: (() => {
          const ts = r.pos.trades.filter((t) => t.visibleAt <= this.tick).map((t) => ({ key: t.key, tpsl: unlabelled(t.labelAt) ? null : t.tpsl }));
          return this.opts.newestFirst ? ts.reverse() : ts;
        })(),
      };
    });
    const av = <T,>(k: 'chain' | 'mark' | 'trades' | 'positions' | 'orders' | 'flows', v: T) => (this.unavailable.has(k) ? { available: false as const } : { available: true as const, value: v });
    return {
      nowMs: this.now,
      chain: av('chain', chainView),
      mark: av('mark', { markTicks: this.mark, oracleTicks: this.mark, asOfMs: this.now }),
      trades: av('trades', { rows: visibleTrades, complete: true, cursor: null }),
      positions: av('positions', recs),
      orderHistory: av('orders', this.orderRows),
      externalFlow: this.flows === null ? { available: false } : av('flows', this.externalFlow),
      attempt: this.attempt,
      signer: { available: true, value: { ...this.signer } },
    };
  }

  /** Run one tick: observe, decide, persist (through JSON, as the worker does), execute. */
  step(): DcaDecision<DcaLedger> {
    this.tick += 1;
    const d = decideDca(this.input, this.ledger, this.observe(), this.controls);
    this.ledger = dcaLedgerFromJson(dcaLedgerToJson(d.ledger));
    this.lastDecision = d;
    if (d.settlement) this.settlements.push(d.settlement);
    this.controls = { ...this.controls, request: 'none' };
    if (this.pendingOutcome && this.attemptOpenTicks <= 0) {
      this.attempt = this.pendingOutcome;
      this.pendingOutcome = null;
    } else if (this.pendingOutcome) {
      this.attemptOpenTicks -= 1;
      this.attempt = { kind: 'open' };
    } else if (this.attempt.kind !== 'open') {
      this.attempt = d.action ? this.attempt : { kind: 'none' };
    }
    if (d.action) {
      this.actions.push(d.action);
      this.execute(d.action);
    }
    this.now += 15_000;
    this.slot += 37n;
    this.matchBook();
    return d;
  }

  run(n: number) {
    const out: DcaDecision<DcaLedger>[] = [];
    for (let i = 0; i < n; i++) out.push(this.step());
    return out;
  }

  private confirm(a: DcaAction, extra: Partial<Extract<DcaAttemptOutcome, { kind: 'confirmed' }>> = {}) {
    const outcome: DcaAttemptOutcome = { kind: 'confirmed', actionId: a.actionId, signature: this.sig(a.kind), slot: this.slot,
      transactionIndex: this.opts.nullTxIndex ? null : this.txIndex, ...extra };
    if (this.opts.confirmDelay > 0) {
      this.pendingOutcome = outcome;
      this.attemptOpenTicks = this.opts.confirmDelay;
      this.attempt = { kind: 'open' };
    } else this.attempt = outcome;
    return outcome;
  }

  private addTrade(t: Omit<DcaTrade, 'key' | 'slot' | 'slotIndex' | 'instructionIndex' | 'eventIndex' | 'symbol'> & { slotIndex?: number; instructionIndex?: number; eventIndex?: number }) {
    const slotIndex = t.slotIndex ?? this.txIndex;
    const ix = t.instructionIndex ?? 0;
    const ev = t.eventIndex ?? this.trades.length;
    const row: DcaTrade = { ...t, key: `${this.slot}:${slotIndex}:${ix}:${ev}`, slot: this.slot, slotIndex, instructionIndex: ix, eventIndex: ev, symbol: 'SOL' };
    this.trades.push({ row, visibleAt: this.tick + 1 + this.opts.tradeDelay });
    return `${this.slot}:${slotIndex}:${ev}`;
  }

  private signedLots(p: Pos | null) { return p ? (this.input.side === 'long' ? p.lots : -p.lots) : 0n; }

  execute(a: DcaAction) {
    if (this.failNext && this.failNext.kind === a.kind && this.failNext.times > 0) {
      this.failNext.times -= 1;
      this.attempt = { kind: 'failed', actionId: a.actionId, reason: this.failNext.reason, ...(this.failNext.refusal ? { refusal: this.failNext.refusal } : {}) };
      return;
    }
    const long = this.input.side === 'long';
    switch (a.kind) {
      case 'dca_open': {
        const outcome = this.confirm(a);
        if (!this.condAccount) this.condAccount = true;
        if (this.baseFillsNothing) {
          this.orderRows.push({ slot: this.slot, slotIndex: this.txIndex, instructionIndex: a.kind === 'dca_open' ? (this.ledger.round?.openCreatesAccount ? 1 : 0) : 0,
            clientOrderId: null, orderSeq: null, status: 'cancelled', placedOrderPresent: false, fillsBeforePlacement: 0, filledLots: 0n, terminal: true });
          return;
        }
        this.posSeq += 1;
        const price = this.baseFillPrice ?? this.mark;
        const key = this.addTrade({ signature: outcome.kind === 'confirmed' ? outcome.signature : null, side: long ? 'buy' : 'sell', lots: a.baseLots, priceTicks: price,
          orderSeq: null, baseLotsAfter: long ? a.baseLots : -a.baseLots, kind: 'trade' });
        const pos: Pos = { id: 'pos-' + this.posSeq, seq: this.posSeq, openKey: key, lots: a.baseLots, cost: price * a.baseLots, closed: false, closeReason: null, trades: [{ key, tpsl: null, visibleAt: this.tick + 1 + this.opts.positionDelay }], netMicro: 0n };
        this.position = pos;
        this.positions.push(pos);
        this.records.push({ pos, visibleAt: this.tick + 1 + this.opts.positionDelay, closedVisibleAt: null });
        this.conds.push({ index: this.conds.length, seq: this.condSeq++, tp: a.bracket.takeProfit.triggerTicks, sl: a.bracket.stopLoss.triggerTicks,
          tpExec: a.bracket.takeProfit.executionTicks, slExec: a.bracket.stopLoss.executionTicks, posSeq: this.posSeq, active: true });
        return;
      }
      case 'dca_place': {
        const placed = a.orders.map((o) => {
          const orderSeq = this.orderSeq++;
          this.orders.push({ symbol: 'SOL', orderSeq, side: o.side, priceTicks: o.priceTicks, remainingLots: o.lots, lastValidSlot: o.lastValidSlot, clientOrderId: o.clientOrderId });
          return { clientOrderId: o.clientOrderId, orderSeq };
        });
        this.confirm(a, { placed });
        return;
      }
      case 'rebracket': {
        this.confirm(a);
        if (a.cancelIndex !== null) this.conds = this.conds.filter((c) => c.index !== a.cancelIndex);
        this.conds.push({ index: 10 + Number(this.condSeq), seq: this.condSeq++, tp: a.bracket.takeProfit.triggerTicks, sl: a.bracket.stopLoss.triggerTicks,
          tpExec: a.bracket.takeProfit.executionTicks, slExec: a.bracket.stopLoss.executionTicks, posSeq: this.position?.seq ?? 0, active: true });
        return;
      }
      case 'dca_stop': {
        this.confirm(a);
        this.conds.push({ index: 40 + Number(this.condSeq), seq: this.condSeq++, tp: null, sl: a.triggerTicks, tpExec: 0n, slExec: a.executionTicks, posSeq: a.positionSequence, active: true });
        return;
      }
      case 'cancel_adds': {
        this.confirm(a);
        if (a.mode === 'all') this.orders = [];
        else this.orders = this.orders.filter((o) => !a.orders.some((x) => x.orderSeq === o.orderSeq));
        return;
      }
      case 'cancel_legs': {
        this.confirm(a);
        this.conds = this.conds.filter((c) => !a.indices.some((x) => x.index === c.index));
        return;
      }
      case 'dca_exit': {
        const outcome = this.confirm(a);
        const p = this.position;
        if (!p || p.seq !== a.positionSequence) return;
        // the reduce-only IOC closes the whole position at the mark (or nothing when the worst price cannot be met)
        if (a.worstPriceTicks !== null && (long ? this.mark < a.worstPriceTicks : this.mark > a.worstPriceTicks)) return;
        const key = this.addTrade({ signature: outcome.kind === 'confirmed' ? outcome.signature : null, side: long ? 'sell' : 'buy', lots: p.lots, priceTicks: this.mark,
          orderSeq: null, baseLotsAfter: 0n, kind: 'trade' });
        this.closePosition(p, 'closed', key, null);
        return;
      }
    }
  }

  private closePosition(p: Pos, reason: DcaPositionRecord['closeReason'], key: string, tpsl: 'takeProfit' | 'stopLoss' | null) {
    const long = this.input.side === 'long';
    const exitPrice = BigInt(key.split(':')[0] ? this.mark : this.mark);
    const pnlTickLots = long ? exitPrice * p.lots - p.cost : p.cost - exitPrice * p.lots;
    p.netMicro = pnlTickLots * SOL.tickSize;
    p.closed = true;
    p.closeReason = reason;
    const labelAt = tpsl !== null && this.opts.legLabelDelay > 0 ? this.tick + 1 + this.opts.positionDelay + this.opts.legLabelDelay : undefined;
    if (labelAt !== undefined) p.labelAt = labelAt;
    p.trades.push({ key, tpsl, visibleAt: this.tick + 1 + this.opts.positionDelay, ...(labelAt !== undefined ? { labelAt } : {}) });
    p.lots = 0n;
    this.equity += p.netMicro;
    const rec = this.records.find((r) => r.pos === p);
    if (rec) rec.closedVisibleAt = this.tick + 1 + this.opts.positionDelay;
    if (this.position === p) this.position = null;
    // Phoenix ties legs to the position: the old bracket's legs become inert
    for (const c of this.conds) if (c.posSeq === p.seq) c.active = false;
  }

  /** The mark moved: fill crossed adds, then fire the bracket. */
  matchBook() {
    const long = this.input.side === 'long';
    for (const o of [...this.orders]) {
      const crossed = long ? this.mark <= o.priceTicks : this.mark >= o.priceTicks;
      if (!crossed) continue;
      this.orders = this.orders.filter((x) => x !== o);
      let p = this.position;
      if (!p) {
        this.posSeq += 1;
        p = { id: 'pos-' + this.posSeq, seq: this.posSeq, openKey: '', lots: 0n, cost: 0n, closed: false, closeReason: null, trades: [], netMicro: 0n };
        this.position = p;
        this.positions.push(p);
      }
      p.lots += o.remainingLots;
      p.cost += o.priceTicks * o.remainingLots;
      const key = this.addTrade({ signature: 'keeper-' + this.slot, side: o.side, lots: o.remainingLots, priceTicks: o.priceTicks, orderSeq: o.orderSeq,
        baseLotsAfter: this.signedLots(p), kind: 'trade', slotIndex: 9 });
      if (p.openKey === '') {
        p.openKey = key;
        this.records.push({ pos: p, visibleAt: this.tick + 1 + this.opts.positionDelay, closedVisibleAt: null });
      }
      p.trades.push({ key, tpsl: null, visibleAt: this.tick + 1 + this.opts.positionDelay });
    }
    const p = this.position;
    if (!p) return;
    for (const c of this.conds) {
      if (!c.active || c.posSeq !== p.seq) continue;
      if (c.tp !== null && (long ? this.mark >= c.tp : this.mark <= c.tp) && this.opts.tpLegFills) {
        const key = this.addTrade({ signature: 'keeper-tp-' + this.slot, side: long ? 'sell' : 'buy', lots: p.lots, priceTicks: this.mark, orderSeq: null, baseLotsAfter: 0n, kind: 'conditional', slotIndex: 7 });
        this.closePosition(p, 'takeProfit', key, 'takeProfit');
        return;
      }
      if (c.sl !== null && (long ? this.mark <= c.sl : this.mark >= c.sl)) {
        const key = this.addTrade({ signature: 'keeper-sl-' + this.slot, side: long ? 'sell' : 'buy', lots: p.lots, priceTicks: this.mark, orderSeq: null, baseLotsAfter: 0n, kind: 'conditional', slotIndex: 7 });
        this.closePosition(p, 'stopLoss', key, 'stopLoss');
        return;
      }
    }
  }

  /** The owner trades by hand in the agent's market: a position with no link to our orders, and its trade row. */
  ownerTrade(lots: bigint) {
    this.posSeq += 1;
    const long = this.input.side === 'long';
    const key = this.addTrade({ signature: 'owner-' + this.slot, side: long ? 'buy' : 'sell', lots, priceTicks: this.mark, orderSeq: 999_999n,
      baseLotsAfter: long ? lots : -lots, kind: 'trade', slotIndex: 11 });
    const p: Pos = { id: 'owner-' + this.posSeq, seq: this.posSeq, openKey: key, lots, cost: lots * this.mark, closed: false, closeReason: null, trades: [{ key, tpsl: null, visibleAt: this.tick + 1 }], netMicro: 0n };
    this.position = p;
    this.positions.push(p);
    this.records.push({ pos: p, visibleAt: this.tick + 1, closedVisibleAt: null });
  }

  /** Run until the predicate holds, up to n ticks. */
  until(pred: (d: DcaDecision<DcaLedger>) => boolean, n = 60): DcaDecision<DcaLedger> {
    for (let i = 0; i < n; i++) {
      const d = this.step();
      if (pred(d)) return d;
    }
    throw new Error('condition not reached; last: ' + JSON.stringify({ phase: this.lastDecision?.phase, round: this.lastDecision?.roundPhase, waiting: this.lastDecision?.waiting, held: this.lastDecision?.heldReason, action: this.lastDecision?.action?.kind }));
  }
}
