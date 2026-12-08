// A simulated Phoenix at the network edge for the Futures DCA end-to-end tests: it serves the venue reads
// (chain view, mark, trade history, positions API, order history, collateral history, market facts) and applies a
// confirmed transaction's effect when the fake chain confirms its signature. Everything above the edge is real:
// the worker, the engine, the executor with the real Rise builders, the Privy signer and the DCA signer checks.
import type { DcaMarkBucket } from '../../src/signer/privy/dca.ts';
import type {
  DcaAction, DcaBookOrder, DcaChainView, DcaConditionalView, DcaMark, DcaOrderRecord, DcaPositionRecord, DcaTrade,
} from '../../src/strategies/futures-dca/io.ts';
import type { VenueMarket } from '../../src/venue/phoenix/types.ts';
import type { DcaVenue } from '../../scripts/lib/dca-runtime.ts';

interface Cond { index: number; seq: bigint; tp: { t: bigint; x: bigint } | null; sl: { t: bigint; x: bigint } | null; posSeq: number; active: boolean }
interface Pos { id: string; seq: number; openKey: string; lots: bigint; cost: bigint; closed: boolean; closeReason: DcaPositionRecord['closeReason']; trades: { key: string; tpsl: 'takeProfit' | 'stopLoss' | null }[]; netMicro: bigint }

export interface SimOptions {
  /** Ticks between a send and its confirmation (the attempt reads `open` meanwhile). */
  confirmDelay?: number;
  /** Ticks before a new trade appears in trade history. */
  tradeDelay?: number;
  /** Ticks before a position record (or its close) appears in the positions API. */
  positionDelay?: number;
}

export class PhoenixSim {
  readonly owner: string;
  readonly agentKey: string;
  side: 'long' | 'short' = 'long';
  tick = 0;
  now = Date.UTC(2026, 11, 6, 12);
  slot = 1_000n;
  mark = 10_000n;
  equity: bigint;
  position: Pos | null = null;
  orders: (DcaBookOrder & { clientOrderId: bigint })[] = [];
  conds: Cond[] = [];
  condAccount = false;
  condSeq = 1n;
  nextIndex = 1; // Phoenix conditional indices are 1..191
  posSeq = 0;
  orderSeq = 100n;
  trades: { row: DcaTrade; visibleAt: number }[] = [];
  records: { pos: Pos; visibleAt: number; closedVisibleAt: number | null }[] = [];
  orderRows: DcaOrderRecord[] = [];
  /** Signatures sent and waiting for confirmation, with the action and the tick they confirm at. */
  pending = new Map<string, { action: DcaAction; at: number }>();
  /** Confirmed transactions: slot, block index and placed identities. */
  confirmed = new Map<string, { slot: bigint; txIndex: number; placed: { clientOrderId: bigint; orderSeq: bigint }[] }>();
  /** Set by the test right before the worker executes: the action the next send carries. */
  sending: DcaAction | null = null;
  txIndex = 3;
  externalFlow = false;
  down = new Set<'positions' | 'orders' | 'trades' | 'flows' | 'mark'>();
  opts: Required<SimOptions>;
  /** The fake chain's status table, filled on confirmation. */
  readonly statuses: Map<string, { slot: bigint; confirmationStatus: 'confirmed'; failed: boolean }>;

  constructor(owner: string, agentKey: string, equity: bigint, statuses: PhoenixSim['statuses'], opts: SimOptions = {}) {
    this.owner = owner;
    this.agentKey = agentKey;
    this.equity = equity;
    this.statuses = statuses;
    this.opts = { confirmDelay: 0, tradeDelay: 0, positionDelay: 0, ...opts };
  }

  // ---------------------------------------------------------------------------------------- time

  /** Advance one worker tick: the clock, the slot, scheduled confirmations, then the book. */
  advance() {
    this.tick += 1;
    this.now += 15_000;
    this.slot += 37n;
    for (const [sig, p] of [...this.pending]) {
      if (p.at <= this.tick) {
        this.pending.delete(sig);
        this.confirm(sig, p.action);
      }
    }
    this.matchBook();
  }

  /** The fake chain's send: confirm now, or after the configured delay. */
  onSend(sig: string) {
    const action = this.sending;
    if (!action) throw new Error('send without a recorded action');
    this.sending = null;
    if (this.opts.confirmDelay === 0) this.confirm(sig, action);
    else this.pending.set(sig, { action, at: this.tick + this.opts.confirmDelay });
  }

  private confirm(sig: string, action: DcaAction) {
    this.txIndex += 1;
    const txIndex = this.txIndex;
    const placed = this.apply(action, sig, txIndex);
    this.confirmed.set(sig, { slot: this.slot, txIndex, placed });
    this.statuses.set(sig, { slot: this.slot, confirmationStatus: 'confirmed', failed: false });
  }

  // ---------------------------------------------------------------------------------------- effects

  private addTrade(t: { signature: string | null; side: 'buy' | 'sell'; lots: bigint; priceTicks: bigint; orderSeq: bigint | null; kind: DcaTrade['kind']; slotIndex: number; closes?: boolean }) {
    const ev = this.trades.length;
    // A closing trade leaves the position flat; otherwise the position after this trade, signed.
    const after = t.closes ? 0n : this.position ? (this.side === 'long' ? this.position.lots : -this.position.lots) : 0n;
    const row: DcaTrade = { key: `${this.slot}:${t.slotIndex}:0:${ev}`, signature: t.signature, slot: this.slot, slotIndex: t.slotIndex, instructionIndex: 0,
      eventIndex: ev, symbol: 'SOL', side: t.side, lots: t.lots, priceTicks: t.priceTicks, orderSeq: t.orderSeq, baseLotsAfter: after, kind: t.kind };
    this.trades.push({ row, visibleAt: this.tick + this.opts.tradeDelay });
    return `${this.slot}:${t.slotIndex}:${ev}`;
  }

  private apply(a: DcaAction, sig: string, txIndex: number): { clientOrderId: bigint; orderSeq: bigint }[] {
    const long = this.side === 'long';
    switch (a.kind) {
      case 'dca_open': {
        const createdAccount = !this.condAccount;
        this.condAccount = true;
        this.posSeq += 1;
        const pos: Pos = { id: 'pos-' + this.posSeq, seq: this.posSeq, openKey: '', lots: a.baseLots, cost: this.mark * a.baseLots, closed: false, closeReason: null, trades: [], netMicro: 0n };
        this.position = pos;
        const key = this.addTrade({ signature: sig, side: long ? 'buy' : 'sell', lots: a.baseLots, priceTicks: this.mark, orderSeq: null, kind: 'trade', slotIndex: txIndex });
        // the base IOC's order-history row: filled before placement, never resting
        this.orderRows.push({ slot: this.slot, slotIndex: txIndex, instructionIndex: createdAccount ? 1 : 0, clientOrderId: null, orderSeq: null,
          status: 'filled', placedOrderPresent: false, fillsBeforePlacement: 1, filledLots: a.baseLots, terminal: true });
        pos.openKey = key;
        pos.trades.push({ key, tpsl: null });
        this.records.push({ pos, visibleAt: this.tick + this.opts.positionDelay, closedVisibleAt: null });
        this.conds.push({ index: this.nextIndex++, seq: this.condSeq++, tp: { t: a.bracket.takeProfit.triggerTicks, x: a.bracket.takeProfit.executionTicks },
          sl: { t: a.bracket.stopLoss.triggerTicks, x: a.bracket.stopLoss.executionTicks }, posSeq: this.posSeq, active: true });
        return [];
      }
      case 'dca_place':
        return a.orders.map((o, i) => {
          const orderSeq = this.orderSeq++;
          this.orders.push({ symbol: 'SOL', orderSeq, side: o.side, priceTicks: o.priceTicks, remainingLots: o.lots, lastValidSlot: o.lastValidSlot, clientOrderId: o.clientOrderId });
          // its order-history row, indexed with the placement's coordinates and client id (Phoenix's placedOrder)
          this.orderRows.push({ slot: this.slot, slotIndex: txIndex, instructionIndex: i, clientOrderId: o.clientOrderId, orderSeq,
            status: 'open', placedOrderPresent: true, fillsBeforePlacement: 0, filledLots: 0n, terminal: false });
          return { clientOrderId: o.clientOrderId, orderSeq };
        });
      case 'rebracket':
        if (a.cancelIndex !== null) this.conds = this.conds.filter((c) => c.index !== a.cancelIndex);
        this.conds.push({ index: this.nextIndex++, seq: this.condSeq++, tp: { t: a.bracket.takeProfit.triggerTicks, x: a.bracket.takeProfit.executionTicks },
          sl: { t: a.bracket.stopLoss.triggerTicks, x: a.bracket.stopLoss.executionTicks }, posSeq: this.position?.seq ?? 0, active: true });
        return [];
      case 'dca_stop':
        this.conds.push({ index: this.nextIndex++, seq: this.condSeq++, tp: null, sl: { t: a.triggerTicks, x: a.executionTicks }, posSeq: a.positionSequence, active: true });
        return [];
      case 'cancel_adds': {
        const gone = a.mode === 'all' ? this.orders : this.orders.filter((o) => a.orders.some((x) => x.orderSeq === o.orderSeq));
        for (const o of gone) this.terminalRow(o.orderSeq, 'cancelled', 0n);
        this.orders = this.orders.filter((o) => !gone.includes(o));
        return [];
      }
      case 'cancel_legs':
        this.conds = this.conds.filter((c) => !a.indices.some((x) => x.index === c.index));
        return [];
      case 'dca_exit': {
        const p = this.position;
        if (!p || p.seq !== a.positionSequence) return [];
        if (a.worstPriceTicks !== null && (long ? this.mark < a.worstPriceTicks : this.mark > a.worstPriceTicks)) return [];
        const lots = p.lots;
        p.lots = 0n;
        const key = this.addTrade({ signature: sig, side: long ? 'sell' : 'buy', lots, priceTicks: this.mark, orderSeq: null, kind: 'trade', slotIndex: txIndex, closes: true });
        p.lots = lots;
        this.close(p, 'closed', key, null);
        return [];
      }
    }
  }

  /** An add order's row becomes terminal (filled or cancelled) with its filled lots. */
  private terminalRow(orderSeq: bigint, status: 'filled' | 'cancelled', filledLots: bigint) {
    this.orderRows = this.orderRows.map((r) => (r.orderSeq === orderSeq ? { ...r, status, terminal: true, filledLots } : r));
  }

  private close(p: Pos, reason: DcaPositionRecord['closeReason'], key: string, tpsl: 'takeProfit' | 'stopLoss' | null) {
    const long = this.side === 'long';
    const pnl = long ? this.mark * p.lots - p.cost : p.cost - this.mark * p.lots;
    p.netMicro = pnl * 100n; // tickSize 100: one tick-lot is 100 micro-USDC
    p.closed = true;
    p.closeReason = reason;
    p.trades.push({ key, tpsl });
    p.lots = 0n;
    this.equity += p.netMicro;
    const rec = this.records.find((r) => r.pos === p);
    if (rec) rec.closedVisibleAt = this.tick + this.opts.positionDelay;
    if (this.position === p) this.position = null;
    for (const c of this.conds) if (c.posSeq === p.seq) c.active = false; // legs are tied to the position
  }

  /** Resting adds fill when the mark crosses them; then the bracket fires on the mark. */
  matchBook() {
    const long = this.side === 'long';
    for (const o of [...this.orders]) {
      if (!(long ? this.mark <= o.priceTicks : this.mark >= o.priceTicks)) continue;
      this.orders = this.orders.filter((x) => x !== o);
      let p = this.position;
      const fresh = !p;
      if (!p) {
        this.posSeq += 1;
        p = { id: 'pos-' + this.posSeq, seq: this.posSeq, openKey: '', lots: 0n, cost: 0n, closed: false, closeReason: null, trades: [], netMicro: 0n };
        this.position = p;
      }
      p.lots += o.remainingLots;
      p.cost += o.priceTicks * o.remainingLots;
      const key = this.addTrade({ signature: 'keeper-' + this.slot + '-' + o.orderSeq, side: o.side, lots: o.remainingLots, priceTicks: o.priceTicks, orderSeq: o.orderSeq, kind: 'trade', slotIndex: 90 });
      this.terminalRow(o.orderSeq, 'filled', o.remainingLots);
      if (fresh) {
        p.openKey = key;
        this.records.push({ pos: p, visibleAt: this.tick + this.opts.positionDelay, closedVisibleAt: null });
      }
      p.trades.push({ key, tpsl: null });
    }
    const p = this.position;
    if (!p) return;
    for (const c of this.conds) {
      if (!c.active || c.posSeq !== p.seq) continue;
      if (c.tp && (long ? this.mark >= c.tp.t : this.mark <= c.tp.t)) {
        const key = this.addTrade({ signature: 'keeper-tp-' + this.slot, side: long ? 'sell' : 'buy', lots: p.lots, priceTicks: this.mark, orderSeq: null, kind: 'conditional', slotIndex: 91, closes: true });
        this.close(p, 'takeProfit', key, 'takeProfit');
        return;
      }
      if (c.sl && (long ? this.mark <= c.sl.t : this.mark >= c.sl.t)) {
        const key = this.addTrade({ signature: 'keeper-sl-' + this.slot, side: long ? 'sell' : 'buy', lots: p.lots, priceTicks: this.mark, orderSeq: null, kind: 'conditional', slotIndex: 91, closes: true });
        this.close(p, 'stopLoss', key, 'stopLoss');
        return;
      }
    }
  }

  // ---------------------------------------------------------------------------------------- reads

  chainView(): DcaChainView & { delegate: string } {
    const p = this.position;
    const long = this.side === 'long';
    return {
      observedSlot: this.slot,
      position: { lots: p ? (long ? p.lots : -p.lots) : 0n, sequence: p ? p.seq : null },
      otherPositions: [],
      orders: this.orders.map(({ clientOrderId: _c, ...o }) => o),
      conditionalAccountExists: this.condAccount,
      conditionalCapacity: 32,
      conditionalOccupied: this.conds.length,
      conditionals: this.conds.map((c): DcaConditionalView => {
        const sell = long ? 'sell' : 'buy';
        const tp = { active: c.active && c.tp !== null, kind: 'ioc' as const, tradeSide: sell as 'buy' | 'sell', direction: (long ? 'greater' : 'less') as 'greater' | 'less',
          triggerTicks: c.tp?.t ?? 0n, executionTicks: c.tp?.x ?? 0n, positionSequenceNumber: c.posSeq };
        const sl = { active: c.active && c.sl !== null, kind: 'ioc' as const, tradeSide: sell as 'buy' | 'sell', direction: (long ? 'less' : 'greater') as 'greater' | 'less',
          triggerTicks: c.sl?.t ?? 0n, executionTicks: c.sl?.x ?? 0n, positionSequenceNumber: c.posSeq };
        return { index: c.index, sequenceNumber: c.seq, active: c.active, unattached: true, usePercent: true, percent: 100, greater: long ? tp : sl, less: long ? sl : tp };
      }),
      accountEquityMicro: this.equity,
      bestBidTicks: this.mark - 1n,
      bestAskTicks: this.mark + 1n,
      delegate: this.agentKey,
    };
  }

  private visibleTrades() {
    return this.trades.filter((t) => t.visibleAt <= this.tick).map((t) => t.row);
  }

  record(r: { pos: Pos; visibleAt: number; closedVisibleAt: number | null }): DcaPositionRecord {
    const closed = r.pos.closed && r.closedVisibleAt !== null && r.closedVisibleAt <= this.tick;
    return {
      positionId: r.pos.id, symbol: 'SOL', status: closed ? 'closed' : 'open', side: this.side, openKey: r.pos.openKey,
      closeReason: closed ? r.pos.closeReason : null, complete: closed || !r.pos.closed, netPnlMicro: closed ? r.pos.netMicro : null,
      trades: closed ? r.pos.trades : r.pos.trades.filter((t) => t.tpsl === null),
    };
  }

  venue(market: VenueMarket): DcaVenue {
    const gate = (k: 'positions' | 'orders' | 'trades' | 'flows' | 'mark') => {
      if (this.down.has(k)) throw new Error(k + ' down');
    };
    return {
      chain: async (minSlot) => {
        if (this.slot < minSlot) throw new Error('chain behind');
        return this.chainView();
      },
      mark: async (): Promise<DcaMark> => {
        gate('mark');
        return { markTicks: this.mark, oracleTicks: this.mark, asOfMs: this.now };
      },
      markHistory: async (): Promise<DcaMarkBucket[]> => [],
      tradesAfter: async (cursor) => {
        gate('trades');
        const all = this.visibleTrades();
        const from = cursor === null ? 0 : Number(cursor);
        return { rows: all.slice(from), complete: true, cursor: String(all.length), unparsed: [] };
      },
      tradesSince: async (sinceSlot) => {
        gate('trades');
        return this.visibleTrades().filter((t) => t.slot >= sinceSlot);
      },
      positions: async (q) => {
        gate('positions');
        const vis = this.records.filter((r) => r.visibleAt <= this.tick);
        const want = vis.filter((r) => q.positionIds.includes(r.pos.id) || (q.sinceSlot !== null && BigInt(r.pos.openKey.split(':')[0] ?? '0') >= q.sinceSlot));
        return want.map((r) => this.record(r));
      },
      orderRows: async () => {
        gate('orders');
        return this.orderRows;
      },
      externalFlow: async () => {
        gate('flows');
        return this.externalFlow;
      },
      venueMarket: async () => market,
    };
  }
}
