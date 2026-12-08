// The Futures DCA signer checks (docs/specs/futures-dca.md v0.4.1 section 6, build conditions B2, B3, B6, B8, B9, B10).
// FULL-CHAIN ITEM. The signer is a check on the engine, not a second engine:
// - risk-adding steps (`dca_open`, `dca_place`): strict independence. Every input that decides size or permission
//   comes from the signer's own reads (DcaSignerReads) and its own durable state (DcaSignerStore): the predecessor's
//   outcome, the accounted capital, the round's anchor, the slot allowances, the caps;
// - risk-reducing steps (`dca_bracket`, `dca_stop`, `dca_exit`, `dca_cancel`): shape checks plus one floor rule: while
//   the activated round's bound position is open, an exit of it must be at or better than the take-profit execution
//   price on the signer's own basis, unless a stop authorization is latched for that position, or the position is an
//   owned residual.
// Each purpose needs only the sources of the evidence matrix (R59); an unavailable source refuses only the purposes
// that need it. The engine's ledger and the executor's snapshot are never evidence here.
import { COMPUTE_BUDGET_PROGRAM } from '../../chain/transactions.ts';
import {
  COOLDOWN_MS, DCA_READ_RETRY_MS, EQUITY_TOLERANCE_BPS, EQUITY_TOLERANCE_FLOOR_MICRO, LIQ_SAFETY, MAX_ROUND_CAPITAL_MICRO, MIN_ORDER_NOTIONAL_MICRO,
  STOP_SLIPPAGE_BPS, type DcaShape,
} from '../../strategies/futures-dca/config.ts';
import { admission } from '../../strategies/futures-dca/admission.ts';
import {
  dcaPurposeOf, type BracketSpec, type DcaAction, type DcaChainView, type DcaConditionalView, type DcaMark,
  type DcaOrderRecord, type DcaPositionRecord, type DcaSignerState, type DcaTrade,
} from '../../strategies/futures-dca/io.ts';
import { bracketFor, notionalMicro, planRound, provisionalBracket, type DcaMarketFacts, type DcaRoundPlan, type TickPrice } from '../../strategies/futures-dca/plan.ts';
import { type ExecutionStore, OPEN_STATUSES, type TxAttempt } from '../../store/execution.ts';
import {
  type DcaPredecessor, type DcaReservation, type DcaSignerDoc, type DcaSignerStore, mutateDoc,
} from '../../store/dca-signer.ts';
import type { AgentRecord } from '../../store/types.ts';
import { type AgentIntent, type AgentTxPurpose, type InspectableMessage, type InspectionResult, SignRefusedError } from './types.ts';

// ------------------------------------------------------------------------------------------------ refusals

export type DcaRefusal =
  | 'payload_mismatch'
  | 'strategy_purpose'
  | 'flag_off'
  | 'evidence_unavailable'
  | 'predecessor_blocked'
  | 'terminal'
  | 'cooldown'
  | 'net_loss_hold'
  | 'round_mismatch'
  | 'mark_unusable'
  | 'anchor_off_mark'
  | 'capital_exceeds'
  | 'equity_unreconciled'
  | 'external_flow'
  | 'caps'
  | 'admission_refused'
  | 'below_minimum'
  | 'plan_mismatch'
  | 'market_not_flat'
  | 'not_activated'
  | 'sequence_mismatch'
  | 'reduced'
  | 'stop_latched'
  | 'backup_frozen'
  | 'basis_unreconciled'
  | 'bracket_not_protecting'
  | 'bracket_mismatch'
  | 'slot_mismatch'
  | 'allowance_exceeded'
  | 'exposure_breach'
  | 'not_owned'
  | 'last_bracket'
  | 'floor_rule'
  | 'stop_unverified'
  | 'size_mismatch'
  | 'price_out_of_bounds'
  | 'foreign_order_present'
  | 'identity_unresolved'
  | 'message_mismatch';

/** A DCA refusal: the base reason is 'dca_refused'; the detail is relayed to the worker (B3). */
export class DcaRefusedError extends SignRefusedError {
  readonly dcaReason: DcaRefusal;
  constructor(reason: DcaRefusal) {
    super('dca_refused');
    this.dcaReason = reason;
  }
}

const no = (reason: DcaRefusal): never => {
  throw new DcaRefusedError(reason);
};

// ------------------------------------------------------------------------------------------------ order tags

// One implementation shared with the engine (src/strategies/futures-dca/ids.ts): the ids the engine places are the
// ids the signer reserves and reads back.
export { dcaClientOrderId, dcaDeploymentTag, parseDcaClientOrderId } from '../../strategies/futures-dca/ids.ts';
import { dcaDeploymentTag, parseDcaClientOrderId } from '../../strategies/futures-dca/ids.ts';

// ------------------------------------------------------------------------------------------------ inputs

/** The stored approved settings of a deployment (written by the deploy builder, read by the signer). */
export interface DcaDeployment {
  readonly deploymentId: string;
  readonly agentId: string;
  readonly owner: string;
  readonly market: string;
  readonly side: 'long' | 'short';
  readonly leverage: number;
  readonly shape: DcaShape;
  readonly amountMicro: bigint;
  readonly facts: DcaMarketFacts;
  /** The deploy transaction's coordinates: collateral history counts flows after them (spec 3.7). */
  readonly deploySlot: bigint;
  readonly deployTransactionIndex: number;
  /** USDC the owner had in the account beyond the allocation at deploy (agent equity = account equity - this). */
  readonly equityBaselineMicro: bigint;
  /** Maintenance margin (micro-USDC) of `lots` at `notionalMicro` from Phoenix's tiers; null when unknown. */
  readonly maintenanceMicro: (lots: bigint, notionalMicro: bigint) => bigint | null;
}

/** One bucket of native mark-price history (Phoenix mark OHLC, never trade OHLC) (B6). */
export interface DcaMarkBucket {
  readonly startMs: number;
  /** Exclusive. */
  readonly endMs: number;
  /** True only for mark-price buckets; a trade-price bucket never proves a mark crossing. */
  readonly native: boolean;
  readonly lowTicks: bigint;
  readonly highTicks: bigint;
}

/**
 * The signer's own reads. Each call either returns complete evidence or throws (the source is then unavailable for
 * this call). The wiring provides them from the Phoenix chain and REST APIs; none may read the engine's ledger.
 */
export interface DcaSignerReads {
  /** One atomic chain read of the owner's main account in `market` (spec 5.1). */
  chain(owner: string, market: string): Promise<DcaChainView>;
  mark(market: string): Promise<DcaMark>;
  /** Native mark buckets overlapping [fromMs, toMs). */
  markHistory(market: string, fromMs: number, toMs: number): Promise<readonly DcaMarkBucket[]>;
  /** Every trade of the owner's main account in `market` at or after `sinceSlot`, paged to completion. */
  trades(owner: string, market: string, sinceSlot: bigint): Promise<readonly DcaTrade[]>;
  /** The named positions, plus every position in `market` opened at or after `sinceSlot` when it is not null. */
  positions(owner: string, market: string, query: { readonly positionIds: readonly string[]; readonly sinceSlot: bigint | null }): Promise<readonly DcaPositionRecord[]>;
  /** Order-history rows for these client order ids and these instructions, paged to completion. */
  orderHistory(owner: string, market: string, query: {
    readonly clientOrderIds: readonly bigint[];
    readonly instructions: readonly { readonly slot: bigint; readonly slotIndex: number | null; readonly instructionIndex: number }[];
  }): Promise<readonly DcaOrderRecord[]>;
  /** Any deposit, withdrawal or transfer of the trader's quote asset after the deploy coordinates (spec 3.7). */
  externalFlow(owner: string, after: { readonly slot: bigint; readonly transactionIndex: number }): Promise<boolean>;
  /** The per-market Futures DCA cap and its use by every other agent, Phoenix open-interest headroom, market status. */
  caps(market: string, agentId: string): Promise<{
    readonly platformCapMicro: bigint;
    readonly platformUsedExcludingAgentMicro: bigint;
    readonly openInterestHeadroomLots: bigint;
    readonly marketActive: boolean;
  }>;
  /** A durable owner stop request written by the owner-authenticated API. */
  ownerStopRequested(agentId: string): Promise<boolean>;
}

/** The message inspection of inspect-dca.ts, bound to the inspector's Phoenix client by the wiring. */
export type DcaInspect = (input: {
  readonly owner: string;
  readonly agent: string;
  readonly feePayer: string;
  readonly purpose: AgentTxPurpose;
  readonly side: 'long' | 'short';
  readonly market: string;
  readonly action: DcaAction;
  readonly message: InspectableMessage;
  /** dca_open: whether the message must create the conditional orders account first. */
  readonly createConditionalAccount: boolean;
  /** dca_exit: the price limit the signer approved. */
  readonly exitLimitTicks: bigint | null;
}) => Promise<InspectionResult>;

export interface DcaSignerDeps {
  readonly store: DcaSignerStore;
  readonly reads: DcaSignerReads;
  readonly deployment: (agentId: string) => Promise<DcaDeployment | null>;
  readonly executionStore: Pick<ExecutionStore, 'getAttempt' | 'listAttempts'>;
  readonly inspect: DcaInspect;
  readonly killSwitch: () => boolean;
  readonly flagOn: () => boolean;
  readonly now?: () => number;
  /** The pause before a required read is tried once more (default DCA_READ_RETRY_MS; tests pass 0). */
  readonly readRetryMs?: number;
}

export interface DcaCheckRequest {
  readonly agent: AgentRecord;
  readonly owner: string;
  readonly agentKey: string;
  readonly feePayer: string;
  readonly purpose: AgentTxPurpose;
  readonly intent: AgentIntent;
  readonly message: InspectableMessage;
  readonly attemptKey: string;
}

export interface DcaCheckResult {
  readonly inspection: InspectionResult;
  /** Writes the signer's state for this step (pending bound, reservations, expected legs). Call right before signing. */
  readonly commit: () => Promise<void>;
}

// ------------------------------------------------------------------------------------------------ pure helpers

const BPS = 10_000n;
const MARK_MAX_AGE_MS = 60_000;
const CLOSE_MARK_MAX_AGE_MS = 300_000;
const MARK_FUTURE_SKEW_MS = 5_000;
const MARK_ORACLE_BAND_BPS = 200n;
const CLOSE_GUARD_BPS = 100n;

const abs = (x: bigint): bigint => (x < 0n ? -x : x);
const floorDiv = (a: bigint, b: bigint): bigint => (a >= 0n ? a / b : -((-a + b - 1n) / b));
const ceilDiv = (a: bigint, b: bigint): bigint => -floorDiv(-a, b);

export const openSideOf = (side: 'long' | 'short'): 'buy' | 'sell' => (side === 'long' ? 'buy' : 'sell');
export const exitSideOf = (side: 'long' | 'short'): 'buy' | 'sell' => (side === 'long' ? 'sell' : 'buy');

export function equityTolerance(amountMicro: bigint): bigint {
  const bp = (amountMicro * EQUITY_TOLERANCE_BPS) / BPS;
  return bp > EQUITY_TOLERANCE_FLOOR_MICRO ? bp : EQUITY_TOLERANCE_FLOOR_MICRO;
}

export function agentEquityMicro(chain: DcaChainView, d: DcaDeployment): bigint | null {
  return chain.accountEquityMicro === null ? null : chain.accountEquityMicro - d.equityBaselineMicro;
}

function markFresh(mark: DcaMark, now: number, maxAge: number): boolean {
  return Number.isFinite(mark.asOfMs) && mark.asOfMs <= now + MARK_FUTURE_SKEW_MS && now - mark.asOfMs <= maxAge && mark.markTicks > 0n && mark.oracleTicks > 0n;
}

function markInBand(mark: DcaMark): boolean {
  return abs(mark.markTicks - mark.oracleTicks) * BPS <= mark.oracleTicks * MARK_ORACLE_BAND_BPS;
}

/** True when the mark is at or beyond the stop trigger (long: at or below; short: at or above). */
export function stopCrossed(side: 'long' | 'short', markTicks: bigint, stopTrigger: bigint): boolean {
  return side === 'long' ? markTicks <= stopTrigger : markTicks >= stopTrigger;
}

export function takeProfitCrossed(side: 'long' | 'short', markTicks: bigint, tpTrigger: bigint): boolean {
  return side === 'long' ? markTicks >= tpTrigger : markTicks <= tpTrigger;
}

/**
 * B6: native mark buckets prove a crossing only when wholly inside [fromMs, toMs]: the interval in which this position
 * sequence and this trigger were effective. A bucket that straddles a boundary is ambiguous and proves nothing.
 */
export function markHistoryProves(side: 'long' | 'short', buckets: readonly DcaMarkBucket[], trigger: bigint, fromMs: number, toMs: number): boolean {
  return buckets.some((b) => b.native && b.startMs >= fromMs && b.endMs <= toMs && b.startMs < b.endMs &&
    (side === 'long' ? b.lowTicks <= trigger : b.highTicks >= trigger));
}

const tradeOrder = (a: DcaTrade, b: DcaTrade): number =>
  a.slot !== b.slot ? (a.slot < b.slot ? -1 : 1) : a.slotIndex !== b.slotIndex ? a.slotIndex - b.slotIndex
    : a.instructionIndex !== b.instructionIndex ? a.instructionIndex - b.instructionIndex : a.eventIndex - b.eventIndex;

/** The join of spec 4.1 item 1: our signature, or, when Phoenix reports none, our slot and transaction index. */
export function joinsOurs(t: DcaTrade, signature: string, slot: bigint, transactionIndex: number | null): boolean {
  if (t.signature !== null) return t.signature === signature;
  return transactionIndex !== null && t.slot === slot && t.slotIndex === transactionIndex;
}

const openKeyOf = (t: DcaTrade): string => `${t.slot}:${t.slotIndex}:${t.eventIndex}`;

export type BasisResult =
  | { readonly kind: 'ok'; readonly basis: TickPrice; readonly lots: bigint }
  | { readonly kind: 'lagging' | 'reduced' | 'foreign' };

/**
 * The basis of a position at a reconciled boundary (spec 3.4, R45, R56): the ordered trade path from the position's
 * first trade holds only opening trades that are ours (`isOurs`), and their lots equal the chain's absolute lots.
 */
export function basisFromTrades(rows: readonly DcaTrade[], market: string, openSide: 'buy' | 'sell', start: (t: DcaTrade) => boolean,
  isOurs: (t: DcaTrade) => boolean, chainAbsLots: bigint): BasisResult {
  const path = rows.filter((t) => t.symbol === market).sort(tradeOrder);
  const first = path.findIndex(start);
  if (first < 0) return { kind: 'lagging' };
  let num = 0n;
  let den = 0n;
  for (const t of path.slice(first)) {
    if (t.side !== openSide || t.kind !== 'trade') return { kind: 'reduced' };
    if (!isOurs(t)) return { kind: 'foreign' };
    num += t.priceTicks * t.lots;
    den += t.lots;
  }
  if (den === 0n || den !== chainAbsLots) return { kind: 'lagging' };
  return { kind: 'ok', basis: { num, den }, lots: den };
}

/** A slot's allowance (R65): slot lots minus live orders' signed lots minus terminal orders' filled lots. */
export function slotAllowance(slotLots: bigint, reservations: readonly DcaReservation[]): bigint {
  let used = 0n;
  for (const r of reservations) used += r.filledLots === null ? r.signedLots : r.filledLots;
  return slotLots - used;
}

const legEq = (a: { triggerTicks: bigint; executionTicks: bigint }, b: { triggerTicks: bigint; executionTicks: bigint }): boolean =>
  a.triggerTicks === b.triggerTicks && a.executionTicks === b.executionTicks;

export function sameBracket(a: BracketSpec, b: { takeProfit: { triggerTicks: bigint; executionTicks: bigint }; stopLoss: { triggerTicks: bigint; executionTicks: bigint } }): boolean {
  return legEq(a.takeProfit, b.takeProfit) && legEq(a.stopLoss, b.stopLoss);
}

/** Spec 3.4: an owned, unattached 100 % conditional whose two IOC legs protect this sequence at these prices. */
export function protects(c: DcaConditionalView, side: 'long' | 'short', sequence: number, want: BracketSpec | null): boolean {
  if (!c.active || !c.unattached || !c.usePercent || c.percent !== 100) return false;
  const exit = exitSideOf(side);
  const tp = side === 'long' ? c.greater : c.less;
  const sl = side === 'long' ? c.less : c.greater;
  const shapeOk = [tp, sl].every((l) => l.active && l.kind === 'ioc' && l.tradeSide === exit && l.positionSequenceNumber === sequence) &&
    tp.direction === (side === 'long' ? 'greater' : 'less') && sl.direction === (side === 'long' ? 'less' : 'greater');
  if (!shapeOk) return false;
  return want === null || (legEq(tp, want.takeProfit) && legEq(sl, want.stopLoss));
}

/** The round number a new open must carry from this predecessor, or the refusal (R58). */
export function successorRound(p: DcaPredecessor, now: number): { roundNo: number } | { refuse: DcaRefusal } {
  switch (p.s) {
    case 'untouched': return { roundNo: 1 };
    case 'retired_unfilled': return { roundNo: p.roundNo };
    case 'retired_take_profit':
      if (p.netMicro < 0n && !p.netLossCleared) return { refuse: 'net_loss_hold' };
      if (now < p.retiredAtMs + COOLDOWN_MS) return { refuse: 'cooldown' };
      return { roundNo: p.roundNo + 1 };
    case 'retired_terminal': return { refuse: 'terminal' };
    case 'pending':
    case 'activated': return { refuse: 'predecessor_blocked' };
  }
}

/**
 * The Phoenix instruction ordinals of a message, as Phoenix's indexer numbers them (among the transaction's Phoenix
 * instructions). The DCA inspection admits only Phoenix and ComputeBudget programs, so every other instruction is a
 * Phoenix one; a message with any other program is refused by the inspection before anything is committed.
 */
function phoenixOrdinals(message: InspectableMessage): number[] {
  const out: number[] = [];
  let ordinal = -1;
  for (const ix of message.instructions) {
    if (ix.programAddress === COMPUTE_BUDGET_PROGRAM) continue;
    ordinal += 1;
    out.push(ordinal);
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ the checks

export function createDcaSignerChecks(deps: DcaSignerDeps) {
  const now = deps.now ?? Date.now;
  const { store, reads } = deps;

  /** Run a read; null when the source is unavailable for this call. */
  async function tryRead<T>(p: () => Promise<T>): Promise<T | null> {
    try {
      return await p();
    } catch {
      return null;
    }
  }
  async function mustRead<T>(p: () => Promise<T>): Promise<T> {
    let v = await tryRead(p);
    if (v === null) {
      // one more try after a short pause: a transient failure should not refuse the step (each try is a fresh read)
      const pause = deps.readRetryMs ?? DCA_READ_RETRY_MS;
      if (pause > 0) await new Promise((r) => setTimeout(r, pause));
      v = await tryRead(p);
    }
    return v === null ? no('evidence_unavailable') : v;
  }

  async function latchStop(d: DcaDeployment, sequence: number, reason: string, at: number): Promise<void> {
    await mutateDoc(store, d.deploymentId, (doc) =>
      doc.stopLatches.some((l) => l.sequence === sequence) ? null : { ...doc, stopLatches: [...doc.stopLatches, { sequence, reason, atMs: at }] });
  }
  async function recordFreeze(d: DcaDeployment, sequence: number, at: number): Promise<void> {
    await mutateDoc(store, d.deploymentId, (doc) =>
      doc.freezes.some((f) => f.sequence === sequence) ? null : { ...doc, freezes: [...doc.freezes, { sequence, atMs: at }] });
  }

  const ownedSeqs = (doc: DcaSignerDoc): Set<bigint> => new Set(doc.reservations.flatMap((r) => (r.orderSeq === null ? [] : [r.orderSeq])));

  /**
   * Bring the signer's own state up to date from its own reads (spec 6): pending -> activated or retired_unfilled;
   * identities of our placements (B8); terminal evidence first, then the retirement barrier (B2). Each step needs its
   * own sources and is skipped when one is unavailable; nothing here relies on the engine.
   */
  async function reconcile(d: DcaDeployment, chainIn: DcaChainView | null): Promise<DcaSignerDoc> {
    let { doc } = await store.load(d.deploymentId);
    const t = now();
    const chain = chainIn ?? (await tryRead(() => reads.chain(d.owner, d.market)));
    // ---- pending
    if (doc.predecessor.s === 'pending') {
      const p = doc.predecessor;
      const attempt = await deps.executionStore.getAttempt(p.attemptKey);
      let next: DcaPredecessor | null = null;
      if (attempt && (attempt.status === 'refused' || attempt.status === 'abandoned' || attempt.status === 'expired' || attempt.status === 'failed_on_chain')) {
        next = { s: 'retired_unfilled', roundNo: p.roundNo, lastAttemptKey: p.attemptKey };
      } else if (attempt?.status === 'confirmed' && attempt.signature && attempt.slot !== null) {
        const sig = attempt.signature;
        const slot = BigInt(attempt.slot);
        const txIndex = attempt.transactionIndex ?? null;
        const trades = await tryRead(() => reads.trades(d.owner, d.market, slot));
        const ours = trades?.filter((x) => x.symbol === d.market && joinsOurs(x, sig, slot, txIndex) && x.side === openSideOf(d.side)) ?? [];
        const records = ours.length ? await tryRead(() => reads.positions(d.owner, d.market, { positionIds: [], sinceSlot: slot })) : null;
        const bound = records?.find((r) => ours.some((x) => openKeyOf(x) === r.openKey));
        if (bound) {
          const open = bound.status === 'open' && chain !== null && chain.position.lots !== 0n;
          next = {
            s: 'activated', roundNo: p.roundNo, attemptKey: p.attemptKey, openSignature: sig, openSlot: slot, anchorTicks: p.anchorTicks,
            capitalMicro: p.capitalMicro, roundStartEquityMicro: p.roundStartEquityMicro, worstLossMicro: p.worstLossMicro,
            equityFloorMicro: p.equityFloorMicro, positionId: bound.positionId,
            positionSequence: open ? chain.position.sequence : null, activatedAtMs: t, blocked: null,
          };
        } else if (trades !== null && ours.length === 0) {
          // The zero-fill predicate (spec 4.1 item 3, R47): positive evidence only.
          const rows = await tryRead(() => reads.orderHistory(d.owner, d.market, {
            clientOrderIds: [], instructions: [{ slot, slotIndex: txIndex, instructionIndex: p.baseOrdinal }],
          }));
          const matched = rows?.filter((r) => r.slot === slot && (txIndex === null || r.slotIndex === txIndex) && r.instructionIndex === p.baseOrdinal) ?? [];
          const z = matched.length === 1 ? matched[0]! : null;
          if (z && !z.placedOrderPresent && z.fillsBeforePlacement === 0 && z.terminal && (z.filledLots === null || z.filledLots === 0n)) {
            next = { s: 'retired_unfilled', roundNo: p.roundNo, lastAttemptKey: p.attemptKey };
          }
        }
      }
      if (next) {
        const target = next;
        doc = await mutateDoc(store, d.deploymentId, (cur) =>
          cur.predecessor.s === 'pending' && cur.predecessor.attemptKey === p.attemptKey ? { ...cur, predecessor: target } : null);
      }
    }
    if (doc.predecessor.s !== 'activated') return doc;
    let a = doc.predecessor;
    // ---- F3: an activation that could not read the open position's sequence learns it once the chain shows it
    if (a.positionSequence === null && chain && chain.position.lots !== 0n && chain.position.sequence !== null &&
        (chain.position.lots > 0n) === (d.side === 'long')) {
      const recs = await tryRead(() => reads.positions(d.owner, d.market, { positionIds: [a.positionId], sinceSlot: a.openSlot }));
      const rec = recs?.find((r) => r.positionId === a.positionId);
      if (rec && rec.status === 'open') {
        const seq = chain.position.sequence;
        const key = a.attemptKey;
        doc = await mutateDoc(store, d.deploymentId, (cur) => cur.predecessor.s === 'activated' && cur.predecessor.attemptKey === key && cur.predecessor.positionSequence === null
          ? { ...cur, predecessor: { ...cur.predecessor, positionSequence: seq } } : null);
        if (doc.predecessor.s !== 'activated') return doc;
        a = doc.predecessor;
      }
    }
    // ---- F8: bind an add's order sequence from the executor's journaled placement when the chain shows that very
    // order live at the reserved price and side (the cancel path needs only the chain plus these identities, RL25)
    if (chain) {
      const bind = new Map<bigint, bigint>();
      for (const r of doc.reservations) {
        if (r.roundNo !== a.roundNo || r.orderSeq !== null) continue;
        const attempt = await deps.executionStore.getAttempt(r.attemptKey);
        if (attempt?.status !== 'confirmed' || !attempt.placed) continue;
        const placed = attempt.placed.find((x) => BigInt(x.clientOrderId) === r.clientOrderId);
        if (!placed) continue;
        const seq = BigInt(placed.orderSeq);
        if (chain.orders.some((o) => o.symbol === d.market && o.orderSeq === seq && o.side === r.side && o.priceTicks === r.priceTicks)) bind.set(r.clientOrderId, seq);
      }
      if (bind.size) {
        doc = await mutateDoc(store, d.deploymentId, (cur) => {
          let changed = false;
          const reservations = cur.reservations.map((r) => {
            const seq = bind.get(r.clientOrderId);
            if (seq === undefined || r.orderSeq !== null) return r;
            changed = true;
            return { ...r, orderSeq: seq };
          });
          return changed ? { ...cur, reservations } : null;
        });
      }
    }
    // ---- F8b: Phoenix's order history can miss a resting add for good (FINDINGS 2026-12-07), so an add still unbound
    // is bound from the chain by what the signer itself signed: a confirmed placement, and exactly one unclaimed order
    // on our book at its side, price and signed expiry, no larger than its signed lots, with no other unbound
    // reservation competing for it. A reservation signed before its expiry was stored is never bound here.
    if (chain) {
      const claimed = ownedSeqs(doc);
      const unbound = doc.reservations.filter((r) => r.roundNo === a.roundNo && r.orderSeq === null && r.filledLots === null);
      const bind = new Map<bigint, bigint>();
      for (const r of unbound) {
        if (r.lastValidSlot === undefined) continue;
        const attempt = await deps.executionStore.getAttempt(r.attemptKey);
        if (attempt?.status !== 'confirmed' || attempt.slot === null) continue;
        const rivals = unbound.filter((x) => x.side === r.side && x.priceTicks === r.priceTicks && x.lastValidSlot === r.lastValidSlot);
        const hits = chain.orders.filter((o) => o.symbol === d.market && o.side === r.side && o.priceTicks === r.priceTicks &&
          o.lastValidSlot === r.lastValidSlot && o.remainingLots > 0n && o.remainingLots <= r.signedLots && !claimed.has(o.orderSeq));
        if (rivals.length !== 1 || hits.length !== 1) continue;
        bind.set(r.clientOrderId, hits[0]!.orderSeq);
      }
      if (bind.size) {
        doc = await mutateDoc(store, d.deploymentId, (cur) => {
          const taken = ownedSeqs(cur);
          let changed = false;
          const reservations = cur.reservations.map((r) => {
            const seq = bind.get(r.clientOrderId);
            if (seq === undefined || r.orderSeq !== null || r.filledLots !== null || taken.has(seq)) return r;
            taken.add(seq);
            changed = true;
            return { ...r, orderSeq: seq };
          });
          return changed ? { ...cur, reservations } : null;
        });
      }
    }
    // ---- identities of our placements (B8): bind order sequences and settle terminal reservations
    const open = doc.reservations.filter((r) => r.roundNo === a.roundNo && (r.orderSeq === null || r.filledLots === null));
    if (open.length) {
      const rows = await tryRead(() => reads.orderHistory(d.owner, d.market, { clientOrderIds: open.map((r) => r.clientOrderId), instructions: [] }));
      if (rows) {
        const updates = new Map<bigint, { orderSeq: bigint | null; filledLots: bigint | null }>();
        for (const r of open) {
          const attempt = await deps.executionStore.getAttempt(r.attemptKey);
          const failed = attempt && (attempt.status === 'refused' || attempt.status === 'abandoned' || attempt.status === 'expired' || attempt.status === 'failed_on_chain');
          if (failed) {
            updates.set(r.clientOrderId, { orderSeq: r.orderSeq, filledLots: 0n });
            continue;
          }
          if (attempt?.status !== 'confirmed' || attempt.slot === null) continue;
          const slot = BigInt(attempt.slot);
          const txIndex = attempt.transactionIndex ?? null;
          const m = rows.filter((x) => x.clientOrderId === r.clientOrderId && x.slot === slot && (txIndex === null || x.slotIndex === txIndex) &&
            x.instructionIndex === r.phoenixOrdinal && x.orderSeq !== null);
          if (m.length !== 1) continue; // unresolved identity: retried next call (B8)
          const row = m[0]!;
          // a binding the history contradicts is never settled from that row (fail closed: the identity stays open)
          if (r.orderSeq !== null && row.orderSeq !== r.orderSeq) continue;
          updates.set(r.clientOrderId, { orderSeq: row.orderSeq, filledLots: row.terminal && row.filledLots !== null ? row.filledLots : null });
        }
        if (updates.size) {
          doc = await mutateDoc(store, d.deploymentId, (cur) => {
            let changed = false;
            const reservations = cur.reservations.map((r) => {
              const u = updates.get(r.clientOrderId);
              if (!u) return r;
              const orderSeq = r.orderSeq ?? u.orderSeq;
              const filledLots = r.filledLots ?? u.filledLots;
              if (orderSeq === r.orderSeq && filledLots === r.filledLots) return r;
              changed = true;
              return { ...r, orderSeq, filledLots };
            });
            return changed ? { ...cur, reservations } : null;
          });
        }
      }
    }
    // ---- E1: a bound add that expired on our book can no longer fill (Phoenix skips and removes expired orders), so its
    // fill is final at signed minus remaining and the slot's allowance returns. An add that left the book waits for B8.
    if (chain) {
      const settle = new Map<bigint, bigint>();
      for (const r of doc.reservations) {
        if (r.roundNo !== a.roundNo || r.orderSeq === null || r.filledLots !== null) continue;
        const o = chain.orders.find((x) => x.symbol === d.market && x.orderSeq === r.orderSeq);
        if (!o || o.lastValidSlot === null || o.lastValidSlot >= chain.observedSlot) continue;
        if (o.side !== r.side || o.priceTicks !== r.priceTicks || o.remainingLots > r.signedLots) continue;
        if (r.lastValidSlot !== undefined && o.lastValidSlot !== r.lastValidSlot) continue;
        settle.set(r.clientOrderId, r.signedLots - o.remainingLots);
      }
      if (settle.size) {
        doc = await mutateDoc(store, d.deploymentId, (cur) => {
          let changed = false;
          const reservations = cur.reservations.map((r) => {
            const filled = settle.get(r.clientOrderId);
            if (filled === undefined || r.filledLots !== null) return r;
            changed = true;
            return { ...r, filledLots: filled };
          });
          return changed ? { ...cur, reservations } : null;
        });
      }
    }
    // ---- conditionals we signed, found on chain after confirmation
    if (chain && doc.expectedConditionals.length && chain.position.sequence !== null) {
      const seq = chain.position.sequence;
      const found: { attemptKey: string; c: DcaConditionalView }[] = [];
      for (const e of doc.expectedConditionals) {
        const attempt = await deps.executionStore.getAttempt(e.attemptKey);
        if (attempt?.status !== 'confirmed') continue;
        const c = chain.conditionals.find((x) => !doc.ownedConditionals.some((o) => o.index === x.index && o.sequenceNumber === x.sequenceNumber) &&
          (e.kind === 'bracket' && e.takeProfit
            ? protects(x, d.side, seq, { takeProfit: e.takeProfit, stopLoss: e.stopLoss })
            : x.active && [x.greater, x.less].some((l) => l.active && l.kind === 'ioc' && l.positionSequenceNumber === seq && legEq(l, e.stopLoss))));
        if (c) found.push({ attemptKey: e.attemptKey, c });
      }
      if (found.length) {
        doc = await mutateDoc(store, d.deploymentId, (cur) => ({
          ...cur,
          ownedConditionals: [...cur.ownedConditionals, ...found.filter((f) => !cur.ownedConditionals.some((o) => o.index === f.c.index && o.sequenceNumber === f.c.sequenceNumber))
            .map((f) => ({ index: f.c.index, sequenceNumber: f.c.sequenceNumber, positionSequence: seq, attemptKey: f.attemptKey }))],
          expectedConditionals: cur.expectedConditionals.filter((e) => !found.some((f) => f.attemptKey === e.attemptKey)),
        }));
      }
    }
    // ---- terminal evidence first, then the retirement barrier (B2)
    const records = await tryRead(() => reads.positions(d.owner, d.market, { positionIds: [a.positionId, ...doc.residuals.map((r) => r.positionId)], sinceSlot: a.openSlot }));
    const trades = records ? await tryRead(() => reads.trades(d.owner, d.market, a.openSlot)) : null;
    if (!records || !trades || !chain) return doc;
    const bound = records.find((r) => r.positionId === a.positionId);
    if (!bound) return doc;
    const owned = ownedSeqs(doc);
    const isAddFill = (x: DcaTrade) => x.kind === 'trade' && x.orderSeq !== null && owned.has(x.orderSeq);
    // residuals: positions opened after the bound one whose opening trade is an owned add fill
    const residualIds = new Set(doc.residuals.map((r) => r.positionId));
    const unexplained: string[] = [];
    for (const r of records) {
      if (r.positionId === a.positionId || r.symbol !== d.market || residualIds.has(r.positionId)) continue;
      const opener = trades.find((x) => openKeyOf(x) === r.openKey);
      if (!opener) {
        unexplained.push(r.positionId);
        continue;
      }
      if (isAddFill(opener)) residualIds.add(r.positionId);
    }
    if (residualIds.size !== doc.residuals.length) {
      const ids = [...residualIds];
      doc = await mutateDoc(store, d.deploymentId, (cur) => ({
        ...cur, residuals: [...cur.residuals, ...ids.filter((id) => !cur.residuals.some((r) => r.positionId === id))
          .map((id) => ({ positionId: id, roundNo: a.roundNo,
            sequence: chain.position.lots !== 0n && records.find((r) => r.positionId === id)?.status === 'open' ? chain.position.sequence : null }))],
      }));
    }
    const residuals = records.filter((r) => residualIds.has(r.positionId));
    const terminalReason =
      bound.closeReason === 'stopLoss' ? 'stop_loss'
        : bound.closeReason === 'liquidated' || bound.closeReason === 'adl' || bound.closeReason === 'marketSettled' ? 'venue_event'
          : residuals.some((r) => r.closeReason === 'stopLoss' || r.trades.some((x) => x.tpsl === 'stopLoss')) ? 'stop_loss'
            : trades.some((x) => x.symbol === d.market && (x.kind === 'liquidation' || x.kind === 'adl')) ? 'venue_event'
              : a.positionSequence !== null && doc.stopLatches.some((l) => l.sequence === a.positionSequence) && bound.status === 'closed' ? 'stop_latched'
                : null;
    if (terminalReason) {
      return mutateDoc(store, d.deploymentId, (cur) =>
        cur.predecessor.s === 'activated' && cur.predecessor.attemptKey === a.attemptKey
          ? { ...cur, predecessor: { s: 'retired_terminal', roundNo: a.roundNo, reason: terminalReason } } : null);
    }
    // the retirement barrier
    const all = [bound, ...residuals];
    if (unexplained.length || all.some((r) => r.status !== 'closed' || !r.complete || r.netPnlMicro === null)) return doc;
    if (chain.position.lots !== 0n) return doc;
    const liveOwned = chain.orders.some((o) => o.symbol === d.market && owned.has(o.orderSeq) && (o.lastValidSlot === null || o.lastValidSlot >= chain.observedSlot));
    const unresolvedIdentity = doc.reservations.some((r) => r.roundNo === a.roundNo && r.orderSeq === null && r.filledLots === null);
    if (liveOwned || unresolvedIdentity) return doc;
    const openAttempts = await deps.executionStore.listAttempts({ agentId: d.agentId, statuses: OPEN_STATUSES });
    if (openAttempts.length) return doc;
    // how the bound position closed: Phoenix's take-profit leg, or our confirmed backup (landing identity, R61)
    const exits = doc.signedExits.filter((e) => e.roundNo === a.roundNo);
    const exitAttempts: TxAttempt[] = [];
    for (const e of exits) {
      const at = await deps.executionStore.getAttempt(e.attemptKey);
      if (at?.status === 'confirmed' && at.signature) exitAttempts.push(at);
    }
    const closingKeys = new Set(bound.trades.map((x) => x.key));
    const boundTrades = trades.filter((x) => closingKeys.has(openKeyOf(x)));
    for (const at of exitAttempts) {
      const ourTrades = trades.filter((x) => joinsOurs(x, at.signature!, BigInt(at.slot ?? '0'), at.transactionIndex ?? null));
      if (ourTrades.length === 0) return doc; // landing identity unproved: booking waits (B10)
      const keys = new Set(all.flatMap((r) => r.trades.map((x) => x.key)));
      if (ourTrades.some((x) => !keys.has(openKeyOf(x)))) {
        return mutateDoc(store, d.deploymentId, (cur) => cur.predecessor.s === 'activated' && cur.predecessor.attemptKey === a.attemptKey && cur.predecessor.blocked !== 'landing_identity'
          ? { ...cur, predecessor: { ...cur.predecessor, blocked: 'landing_identity' } } : null);
      }
    }
    const tpByPhoenix = bound.closeReason === 'takeProfit' || bound.trades.some((x) => x.tpsl === 'takeProfit');
    const tpByBackup = bound.closeReason === 'closed' && exitAttempts.some((at) =>
      exits.find((e) => e.attemptKey === at.attemptKey)?.reason === 'take_profit' &&
      boundTrades.some((x) => joinsOurs(x, at.signature!, BigInt(at.slot ?? '0'), at.transactionIndex ?? null)));
    if (!tpByPhoenix && !tpByBackup) return doc;
    // candidate reconciliation (spec 3.7, R53) and external flows (ruling 7)
    const flow = await tryRead(() => reads.externalFlow(d.owner, { slot: d.deploySlot, transactionIndex: d.deployTransactionIndex }));
    const equity = agentEquityMicro(chain, d);
    if (flow === null || equity === null) return doc;
    const net = all.reduce((s, r) => s + (r.netPnlMicro ?? 0n), 0n);
    const k = doc.kMicro ?? d.amountMicro;
    if (flow || abs(equity - (k + net)) > equityTolerance(d.amountMicro)) {
      return mutateDoc(store, d.deploymentId, (cur) => cur.predecessor.s === 'activated' && cur.predecessor.attemptKey === a.attemptKey && cur.predecessor.blocked !== 'allocation_changed'
        ? { ...cur, predecessor: { ...cur.predecessor, blocked: 'allocation_changed' } } : null);
    }
    return mutateDoc(store, d.deploymentId, (cur) =>
      cur.predecessor.s === 'activated' && cur.predecessor.attemptKey === a.attemptKey
        ? { ...cur, kMicro: k + net, predecessor: { s: 'retired_take_profit', roundNo: a.roundNo, retiredAtMs: t, netMicro: net, netLossCleared: false } }
        : null);
  }

  /** The signer's basis for the bound position from its own trade read, at a reconciled boundary. */
  async function boundBasis(d: DcaDeployment, doc: DcaSignerDoc, a: Extract<DcaPredecessor, { s: 'activated' }>, chain: DcaChainView): Promise<BasisResult> {
    const trades = await mustRead(() => reads.trades(d.owner, d.market, a.openSlot));
    const attempt = await deps.executionStore.getAttempt(a.attemptKey);
    const txIndex = attempt?.transactionIndex ?? null;
    const owned = ownedSeqs(doc);
    return basisFromTrades(trades, d.market, openSideOf(d.side), (x) => joinsOurs(x, a.openSignature, a.openSlot, txIndex),
      (x) => joinsOurs(x, a.openSignature, a.openSlot, txIndex) || (x.orderSeq !== null && owned.has(x.orderSeq)), abs(chain.position.lots));
  }

  async function rememberBasis(d: DcaDeployment, sequence: number, basis: TickPrice, at: number): Promise<void> {
    await mutateDoc(store, d.deploymentId, (cur) => {
      const lb = cur.lastBasis;
      if (lb && lb.sequence === sequence && lb.num * basis.den === basis.num * lb.den) return null;
      return { ...cur, lastBasis: { sequence, num: basis.num, den: basis.den, atMs: at } };
    });
  }

  /**
   * Stop authorization (R55, B6): latched the first time the signer itself verifies a trigger for this position.
   * Returns true when a latch exists (old or new).
   */
  async function verifyStop(d: DcaDeployment, doc: DcaSignerDoc, sequence: number, basis: TickPrice | null, chain: DcaChainView,
    mark: DcaMark | null, opts: { readonly history: boolean }): Promise<boolean> {
    if (doc.stopLatches.some((l) => l.sequence === sequence)) return true;
    const t = now();
    const a = doc.predecessor.s === 'activated' ? doc.predecessor : null;
    const stop = basis ? bracketFor(d.side, d.shape, basis).stopLoss.triggerTicks : null;
    if (stop !== null && mark && markFresh(mark, t, MARK_MAX_AGE_MS) && stopCrossed(d.side, mark.markTicks, stop)) {
      await latchStop(d, sequence, 'mark_crossing', t);
      return true;
    }
    const equity = agentEquityMicro(chain, d);
    if (a && a.positionSequence === sequence && equity !== null && equity <= a.equityFloorMicro) {
      await latchStop(d, sequence, 'equity_floor', t);
      return true;
    }
    if (await tryRead(() => reads.ownerStopRequested(d.agentId))) {
      await latchStop(d, sequence, 'owner_stop', t);
      return true;
    }
    if (opts.history && stop !== null && a && a.positionSequence === sequence && doc.lastBasis && doc.lastBasis.sequence === sequence) {
      // effective interval: from the later of the activation and the time the current basis (and so this trigger)
      // was first verified, to now (B6)
      const from = Math.max(a.activatedAtMs, doc.lastBasis.atMs);
      const buckets = await tryRead(() => reads.markHistory(d.market, from, t));
      if (buckets && markHistoryProves(d.side, buckets, stop, from, t)) {
        await latchStop(d, sequence, 'mark_history', t);
        return true;
      }
    }
    return false;
  }

  /** Is the backup freeze active for this sequence (B3)? Durable once recorded, until a take-profit exit settles. */
  async function frozen(doc: DcaSignerDoc, sequence: number): Promise<boolean> {
    if (!doc.freezes.some((f) => f.sequence === sequence)) return false;
    const tps = doc.signedExits.filter((e) => e.reason === 'take_profit' && e.positionSequence === sequence);
    for (const e of tps) {
      const at = await deps.executionStore.getAttempt(e.attemptKey);
      if (at && !OPEN_STATUSES.includes(at.status) && at.status !== 'prepared') return false;
    }
    return true;
  }

  function checkPayload(req: DcaCheckRequest, d: DcaDeployment): DcaAction {
    const p = req.intent.dca;
    if (!p || p.deploymentId !== d.deploymentId || p.agentId !== req.agent.agentId || d.agentId !== req.agent.agentId) return no('payload_mismatch');
    if (dcaPurposeOf(p.action.kind) !== req.purpose || req.intent.market !== d.market || d.owner !== req.owner) return no('payload_mismatch');
    return p.action;
  }

  function planFor(d: DcaDeployment, capitalMicro: bigint, anchorTicks: bigint): DcaRoundPlan {
    try {
      return planRound(d.facts, { side: d.side, leverage: d.leverage, shape: d.shape, capitalMicro, anchorTicks });
    } catch {
      return no('plan_mismatch');
    }
  }

  // ---------------------------------------------------------------------------------------------- per purpose

  async function checkOpen(req: DcaCheckRequest, d: DcaDeployment, action: Extract<DcaAction, { kind: 'dca_open' }>) {
    if (!deps.flagOn()) no('flag_off');
    const chain = await mustRead(() => reads.chain(d.owner, d.market));
    const doc = await reconcile(d, chain);
    const t = now();
    const succ = successorRound(doc.predecessor, t);
    if ('refuse' in succ) return no(succ.refuse);
    if (action.roundNo !== succ.roundNo) no('round_mismatch');
    const mark = await mustRead(() => reads.mark(d.market));
    if (!markFresh(mark, t, MARK_MAX_AGE_MS) || !markInBand(mark)) no('mark_unusable');
    if (abs(action.anchorTicks - mark.markTicks) * BPS > mark.markTicks * MARK_ORACLE_BAND_BPS) no('anchor_off_mark');
    // flat market: no position, no live order, no active leg (spec 6)
    if (chain.position.lots !== 0n || chain.orders.some((o) => o.symbol === d.market && (o.lastValidSlot === null || o.lastValidSlot >= chain.observedSlot)) ||
        chain.conditionals.some((c) => c.active && (c.greater.active || c.less.active))) no('market_not_flat');
    if (chain.otherPositions.some((p) => p.lots !== 0n)) no('market_not_flat');
    // accounted capital and external flows (spec 3.7)
    const k = doc.kMicro ?? d.amountMicro;
    const equity = agentEquityMicro(chain, d);
    if (equity === null) return no('evidence_unavailable');
    if (abs(equity - k) > equityTolerance(d.amountMicro)) no('equity_unreconciled');
    if (await mustRead(() => reads.externalFlow(d.owner, { slot: d.deploySlot, transactionIndex: d.deployTransactionIndex }))) no('external_flow');
    const cap = [k, equity, MAX_ROUND_CAPITAL_MICRO].reduce((m, x) => (x < m ? x : m));
    if (action.capitalMicro <= 0n || action.capitalMicro > cap) no('capital_exceeds');
    // the plan, recomputed independently, and its admission (spec 3.5, 3.6, B4, B9)
    const plan = planFor(d, action.capitalMicro, action.anchorTicks);
    const adm = admission({ facts: d.facts, plan, shape: d.shape, roundStartEquityMicro: equity, maintenanceMicro: d.maintenanceMicro, liqSafety: LIQ_SAFETY });
    if (adm.issues.length) no('admission_refused');
    if (action.baseLots !== plan.baseLots || action.limitTicks !== plan.worstBaseTicks || action.side !== openSideOf(d.side)) no('plan_mismatch');
    if (action.baseLots < 1n || notionalMicro(d.facts, action.baseLots, action.anchorTicks) < MIN_ORDER_NOTIONAL_MICRO ||
        plan.adds.some((x) => x.lots < 1n || notionalMicro(d.facts, x.lots, x.priceTicks) < MIN_ORDER_NOTIONAL_MICRO)) no('below_minimum');
    if (!sameBracket(action.bracket, provisionalBracket(d.side, d.shape, action.anchorTicks))) no('bracket_mismatch');
    // caps (R63)
    const caps = await mustRead(() => reads.caps(d.market, d.agentId));
    if (!caps.marketActive || caps.platformUsedExcludingAgentMicro + action.capitalMicro > caps.platformCapMicro || caps.openInterestHeadroomLots < plan.maxRoundLots) no('caps');
    const inspection = await deps.inspect({ owner: req.owner, agent: req.agentKey, feePayer: req.feePayer, purpose: req.purpose, side: d.side, market: d.market,
      action, message: req.message, createConditionalAccount: !chain.conditionalAccountExists, exitLimitTicks: null });
    const ordinals = phoenixOrdinals(req.message);
    const baseOrdinal = chain.conditionalAccountExists ? 0 : 1;
    if (!ordinals.includes(baseOrdinal)) no('message_mismatch');
    const expectedVersionPred = doc.predecessor;
    const commit = async () => {
      await mutateDoc(store, d.deploymentId, (cur) => {
        // compare-and-set on the predecessor observed during the check (R58): a raced open never doubles
        if (JSON.stringify(cur.predecessor, big) !== JSON.stringify(expectedVersionPred, big)) return no('predecessor_blocked');
        return {
          ...cur, kMicro: cur.kMicro ?? d.amountMicro,
          predecessor: {
            s: 'pending', roundNo: action.roundNo, attemptKey: req.attemptKey, anchorTicks: action.anchorTicks, capitalMicro: action.capitalMicro,
            roundStartEquityMicro: equity, baseLots: action.baseLots, baseOrdinal, worstLossMicro: adm.worstLossMicro, equityFloorMicro: adm.equityFloorMicro, signedAtMs: t,
          },
          expectedConditionals: [...cur.expectedConditionals, { attemptKey: req.attemptKey, kind: 'bracket', takeProfit: action.bracket.takeProfit, stopLoss: action.bracket.stopLoss }],
        };
      });
    };
    return { inspection, commit };
  }

  async function activatedFor(d: DcaDeployment, chain: DcaChainView, doc: DcaSignerDoc) {
    if (doc.predecessor.s !== 'activated') return no(doc.predecessor.s === 'retired_terminal' ? 'terminal' : 'not_activated');
    const a = doc.predecessor;
    if (a.positionSequence === null || chain.position.sequence !== a.positionSequence || chain.position.lots === 0n ||
        (chain.position.lots > 0n) !== (d.side === 'long')) return no('sequence_mismatch');
    return a;
  }

  async function checkPlace(req: DcaCheckRequest, d: DcaDeployment, action: Extract<DcaAction, { kind: 'dca_place' }>) {
    if (!deps.flagOn()) no('flag_off');
    const chain = await mustRead(() => reads.chain(d.owner, d.market));
    const doc = await reconcile(d, chain);
    const a = await activatedFor(d, chain, doc);
    if (action.roundNo !== a.roundNo) no('round_mismatch');
    const basisRes = await boundBasis(d, doc, a, chain);
    if (basisRes.kind === 'reduced') no('reduced');
    if (basisRes.kind !== 'ok') return no('basis_unreconciled');
    await rememberBasis(d, a.positionSequence!, basisRes.basis, now());
    const mark = await tryRead(() => reads.mark(d.market));
    // B3: a verified stop, or the backup freeze, refuses new risk atomically, with a durable reason
    if (await verifyStop(d, doc, a.positionSequence!, basisRes.basis, chain, mark, { history: false })) no('stop_latched');
    const want = bracketFor(d.side, d.shape, basisRes.basis);
    // the take profit is crossed right now: no new risk (the durable freeze itself is recorded at the cancel stage)
    if (mark && markFresh(mark, now(), MARK_MAX_AGE_MS) && takeProfitCrossed(d.side, mark.markTicks, want.takeProfit.triggerTicks)) no('backup_frozen');
    if (await frozen((await store.load(d.deploymentId)).doc, a.positionSequence!)) no('backup_frozen');
    // a protecting, owned bracket on chain (spec 3.4)
    const protecting = chain.conditionals.some((c) => doc.ownedConditionals.some((o) => o.index === c.index && o.sequenceNumber === c.sequenceNumber) &&
      protects(c, d.side, a.positionSequence!, want));
    if (!protecting) no('bracket_not_protecting');
    // the ladder, recomputed from the stored settings and the signer's own A0 and C
    const plan = planFor(d, a.capitalMicro, a.anchorTicks);
    const tag = dcaDeploymentTag(d.deploymentId);
    const reservations = doc.reservations.filter((r) => r.roundNo === a.roundNo);
    let added = 0n;
    const ordinals = phoenixOrdinals(req.message);
    if (ordinals.length !== action.orders.length || !action.orders.length) no('message_mismatch');
    const newRes: DcaReservation[] = [];
    for (const [i, o] of action.orders.entries()) {
      const id = parseDcaClientOrderId(o.clientOrderId);
      const slot = plan.adds[o.slot - 1];
      if (id.tag !== tag || id.roundNo !== a.roundNo || id.slot !== o.slot || !slot || o.priceTicks !== slot.priceTicks || o.side !== openSideOf(d.side)) no('slot_mismatch');
      if (reservations.some((r) => r.clientOrderId === o.clientOrderId) || newRes.some((r) => r.slot === o.slot)) no('slot_mismatch');
      const allowance = slotAllowance(slot!.lots, reservations.filter((r) => r.slot === o.slot));
      if (o.lots <= 0n || o.lots > allowance) no('allowance_exceeded');
      if (notionalMicro(d.facts, o.lots, o.priceTicks) < MIN_ORDER_NOTIONAL_MICRO) no('below_minimum');
      added += o.lots;
      newRes.push({ clientOrderId: o.clientOrderId, roundNo: a.roundNo, slot: o.slot, attempt: id.attempt, attemptKey: req.attemptKey,
        phoenixOrdinal: ordinals[i]!, side: o.side, priceTicks: o.priceTicks, signedLots: o.lots, orderSeq: null, filledLots: null,
        lastValidSlot: o.lastValidSlot });
    }
    // DI-X against the signer's own read: position plus every live owned same-side order plus the new ones
    const live = chain.orders.filter((o) => o.symbol === d.market && (o.lastValidSlot === null || o.lastValidSlot >= chain.observedSlot));
    const owned = ownedSeqs(doc);
    if (live.some((o) => !owned.has(o.orderSeq))) {
      no(reservations.some((r) => r.orderSeq === null && r.filledLots === null) ? 'identity_unresolved' : 'foreign_order_present');
    }
    if (live.some((o) => o.side !== openSideOf(d.side))) no('exposure_breach');
    const liveLots = live.reduce((s, o) => s + o.remainingLots, 0n);
    if (abs(chain.position.lots) + liveLots + added > plan.maxRoundLots) no('exposure_breach');
    const inspection = await deps.inspect({ owner: req.owner, agent: req.agentKey, feePayer: req.feePayer, purpose: req.purpose, side: d.side, market: d.market,
      action, message: req.message, createConditionalAccount: false, exitLimitTicks: null });
    const freezesSeen = new Set((await store.load(d.deploymentId)).doc.freezes.filter((f) => f.sequence === a.positionSequence).map((f) => f.atMs));
    const commit = async () => {
      // reservations commit before the signed bytes exist (B10); re-checked against the stored state: a stop latched,
      // or a freeze recorded, since the check refuses the add (B3)
      await mutateDoc(store, d.deploymentId, (cur) => {
        if (cur.predecessor.s !== 'activated' || cur.predecessor.attemptKey !== a.attemptKey) return no('predecessor_blocked');
        if (cur.stopLatches.some((l) => l.sequence === a.positionSequence)) return no('stop_latched');
        if (cur.freezes.some((f) => f.sequence === a.positionSequence && !freezesSeen.has(f.atMs))) return no('backup_frozen');
        const mine = cur.reservations.filter((r) => r.roundNo === a.roundNo);
        for (const n of newRes) {
          if (mine.some((r) => r.clientOrderId === n.clientOrderId)) {
            if (mine.some((r) => r.clientOrderId === n.clientOrderId && r.attemptKey === n.attemptKey)) continue; // replay
            return no('slot_mismatch');
          }
          if (n.signedLots > slotAllowance(plan.adds[n.slot - 1]!.lots, mine.filter((r) => r.slot === n.slot))) return no('allowance_exceeded');
        }
        const fresh = newRes.filter((n) => !mine.some((r) => r.clientOrderId === n.clientOrderId));
        return fresh.length ? { ...cur, reservations: [...cur.reservations, ...fresh] } : null;
      });
    };
    return { inspection, commit };
  }

  async function checkBracket(req: DcaCheckRequest, d: DcaDeployment, action: Extract<DcaAction, { kind: 'rebracket' }>) {
    const chain = await mustRead(() => reads.chain(d.owner, d.market));
    const doc = await reconcile(d, chain);
    const a = await activatedFor(d, chain, doc);
    const basisRes = await boundBasis(d, doc, a, chain);
    if (basisRes.kind !== 'ok') return no(basisRes.kind === 'reduced' ? 'reduced' : 'basis_unreconciled');
    await rememberBasis(d, a.positionSequence!, basisRes.basis, now());
    if (!sameBracket(action.bracket, bracketFor(d.side, d.shape, basisRes.basis))) no('bracket_mismatch');
    if (action.cancelIndex !== null) {
      const c = chain.conditionals.find((x) => x.index === action.cancelIndex);
      if (!c || !doc.ownedConditionals.some((o) => o.index === c.index && o.sequenceNumber === c.sequenceNumber)) no('not_owned');
    }
    const inspection = await deps.inspect({ owner: req.owner, agent: req.agentKey, feePayer: req.feePayer, purpose: req.purpose, side: d.side, market: d.market,
      action, message: req.message, createConditionalAccount: false, exitLimitTicks: null });
    const commit = async () => {
      await mutateDoc(store, d.deploymentId, (cur) => cur.expectedConditionals.some((e) => e.attemptKey === req.attemptKey) ? null : ({
        ...cur, expectedConditionals: [...cur.expectedConditionals, { attemptKey: req.attemptKey, kind: 'bracket', takeProfit: action.bracket.takeProfit, stopLoss: action.bracket.stopLoss }],
      }));
    };
    return { inspection, commit };
  }

  /** Which owned position is this sequence: the bound one, or an owned residual the signer recorded. */
  function ownedTarget(doc: DcaSignerDoc, sequence: number): 'bound' | 'residual' | null {
    if (doc.predecessor.s === 'activated' && doc.predecessor.positionSequence === sequence) return 'bound';
    if (doc.residuals.some((r) => r.sequence === sequence)) return 'residual';
    return null;
  }

  async function checkStopLeg(req: DcaCheckRequest, d: DcaDeployment, action: Extract<DcaAction, { kind: 'dca_stop' }>) {
    const chain = await mustRead(() => reads.chain(d.owner, d.market));
    const doc = await reconcile(d, chain);
    if (chain.position.sequence !== action.positionSequence || chain.position.lots === 0n) no('sequence_mismatch');
    const target = ownedTarget(doc, action.positionSequence);
    if (!target) no('not_owned');
    const side: 'long' | 'short' = chain.position.lots > 0n ? 'long' : 'short';
    let ok = false;
    if (target === 'bound' && doc.predecessor.s === 'activated') {
      const b = await boundBasis(d, doc, doc.predecessor, chain);
      if (b.kind === 'ok') ok = bracketFor(side, d.shape, b.basis).stopLoss.triggerTicks === action.triggerTicks;
    }
    if (!ok) {
      // after a latched stop or for a residual: a trigger on the loss side of a fresh mark (spec 6 dca_stop)
      const latched = doc.stopLatches.some((l) => l.sequence === action.positionSequence);
      const mark = await mustRead(() => reads.mark(d.market));
      if (!markFresh(mark, now(), MARK_MAX_AGE_MS)) no('mark_unusable');
      const lossSide = side === 'long' ? action.triggerTicks < mark.markTicks : action.triggerTicks > mark.markTicks;
      ok = (latched || target === 'residual') && lossSide;
    }
    if (!ok) no('price_out_of_bounds');
    const x = action.executionTicks;
    const tr = action.triggerTicks;
    const within = side === 'long' ? x <= tr && x >= ceilDiv(tr * (BPS - STOP_SLIPPAGE_BPS), BPS) : x >= tr && x <= floorDiv(tr * (BPS + STOP_SLIPPAGE_BPS), BPS);
    if (!within || tr <= 0n) no('price_out_of_bounds');
    const inspection = await deps.inspect({ owner: req.owner, agent: req.agentKey, feePayer: req.feePayer, purpose: req.purpose, side, market: d.market,
      action, message: req.message, createConditionalAccount: false, exitLimitTicks: null });
    const commit = async () => {
      await mutateDoc(store, d.deploymentId, (cur) => cur.expectedConditionals.some((e) => e.attemptKey === req.attemptKey) ? null : ({
        ...cur, expectedConditionals: [...cur.expectedConditionals, { attemptKey: req.attemptKey, kind: 'stop', takeProfit: null, stopLoss: { triggerTicks: tr, executionTicks: x } }],
      }));
    };
    return { inspection, commit };
  }

  async function checkExit(req: DcaCheckRequest, d: DcaDeployment, action: Extract<DcaAction, { kind: 'dca_exit' }>) {
    const chain = await mustRead(() => reads.chain(d.owner, d.market));
    let doc = (await store.load(d.deploymentId)).doc;
    if (chain.position.sequence !== action.positionSequence || chain.position.lots === 0n) no('sequence_mismatch');
    if (action.lots !== abs(chain.position.lots)) no('size_mismatch');
    const target = ownedTarget(doc, action.positionSequence);
    if (!target) no('not_owned');
    const side: 'long' | 'short' = chain.position.lots > 0n ? 'long' : 'short';
    const order = req.intent.order;
    if (!order || order.side !== exitSideOf(side) || !req.intent.reduceOnly) no('price_out_of_bounds');
    const limit = order!.worstPriceTicks;
    const mark = await tryRead(() => reads.mark(d.market));
    let tpExec: bigint | null = null;
    let latched = doc.stopLatches.some((l) => l.sequence === action.positionSequence);
    if (target === 'bound' && doc.predecessor.s === 'activated') {
      const b = await tryRead(() => boundBasis(d, doc, doc.predecessor as Extract<DcaPredecessor, { s: 'activated' }>, chain));
      const basis = b && b.kind === 'ok' ? b.basis : doc.lastBasis && doc.lastBasis.sequence === action.positionSequence ? { num: doc.lastBasis.num, den: doc.lastBasis.den } : null;
      if (basis) tpExec = bracketFor(side, d.shape, basis).takeProfit.executionTicks;
      latched = latched || await verifyStop(d, doc, action.positionSequence, basis, chain, mark, { history: action.reason !== 'take_profit' });
      doc = (await store.load(d.deploymentId)).doc;
    }
    if (target === 'bound' && !latched) {
      // the floor rule: an exit of the open bound position without a latched stop is only the take profit
      if (action.reason !== 'take_profit' || tpExec === null || limit !== tpExec || action.worstPriceTicks !== tpExec) no(action.reason === 'take_profit' ? 'floor_rule' : 'stop_unverified');
    } else {
      // a latched stop or an owned residual: the executor's close guard, checked against the signer's own mark
      if (!mark || !markFresh(mark, now(), CLOSE_MARK_MAX_AGE_MS) || !markInBand(mark)) no('mark_unusable');
      const m = mark!.markTicks;
      const ok = side === 'long' ? limit >= floorDiv(m * (BPS - CLOSE_GUARD_BPS), BPS) : limit <= ceilDiv(m * (BPS + CLOSE_GUARD_BPS), BPS);
      if (!ok || limit <= 0n) no('price_out_of_bounds');
    }
    const inspection = await deps.inspect({ owner: req.owner, agent: req.agentKey, feePayer: req.feePayer, purpose: req.purpose, side, market: d.market,
      action, message: req.message, createConditionalAccount: false, exitLimitTicks: limit });
    const roundNo = doc.predecessor.s === 'activated' ? doc.predecessor.roundNo : 0;
    const commit = async () => {
      await mutateDoc(store, d.deploymentId, (cur) => cur.signedExits.some((e) => e.attemptKey === req.attemptKey) ? null : ({
        ...cur, signedExits: [...cur.signedExits, { attemptKey: req.attemptKey, reason: action.reason, positionSequence: action.positionSequence, roundNo }],
      }));
    };
    return { inspection, commit };
  }

  async function checkCancel(req: DcaCheckRequest, d: DcaDeployment, action: Extract<DcaAction, { kind: 'cancel_adds' | 'cancel_legs' }>) {
    // Evidence: the chain plus the signer's verified identities only (R59).
    const chain = await mustRead(() => reads.chain(d.owner, d.market));
    // reconciled first, so an add bound this very call (F8, F8b, B8) is ours for the cancel
    const doc = await reconcile(d, chain);
    const owned = ownedSeqs(doc);
    const seq = chain.position.sequence;
    if (action.kind === 'cancel_adds') {
      const live = chain.orders.filter((o) => o.symbol === d.market && (o.lastValidSlot === null || o.lastValidSlot >= chain.observedSlot));
      if (action.mode === 'all') {
        if (live.some((o) => !owned.has(o.orderSeq))) {
          const unresolved = doc.reservations.some((r) => r.orderSeq === null && r.filledLots === null);
          no(unresolved ? 'identity_unresolved' : 'foreign_order_present');
        }
      } else {
        if (!action.orders.length) no('payload_mismatch');
        for (const o of action.orders) {
          const r = doc.reservations.find((x) => x.orderSeq === o.orderSeq);
          if (!r || r.side !== o.side || r.priceTicks !== o.priceTicks) no('not_owned');
        }
      }
      // the cancel stage also verifies a stop or the backup trigger for the open bound position (R55, B3)
      if (seq !== null && chain.position.lots !== 0n && doc.lastBasis && doc.lastBasis.sequence === seq) {
        const mark = await tryRead(() => reads.mark(d.market));
        const basis = { num: doc.lastBasis.num, den: doc.lastBasis.den };
        await verifyStop(d, doc, seq, basis, chain, mark, { history: false });
        const tp = bracketFor(d.side, d.shape, basis).takeProfit.triggerTicks;
        if (mark && markFresh(mark, now(), MARK_MAX_AGE_MS) && takeProfitCrossed(d.side, mark.markTicks, tp)) await recordFreeze(d, seq, now());
      }
    } else {
      if (!action.indices.length || action.indices.length > 4) no('payload_mismatch');
      for (const x of action.indices) {
        const c = chain.conditionals.find((y) => y.index === x.index);
        if (!c || c.sequenceNumber !== x.sequenceNumber || !doc.ownedConditionals.some((o) => o.index === x.index && o.sequenceNumber === x.sequenceNumber)) no('not_owned');
      }
      // R62: never the last protective bracket of a live owned position, standalone
      if (seq !== null && chain.position.lots !== 0n) {
        const side: 'long' | 'short' = chain.position.lots > 0n ? 'long' : 'short';
        const protectingOwned = chain.conditionals.filter((c) => doc.ownedConditionals.some((o) => o.index === c.index && o.sequenceNumber === c.sequenceNumber) &&
          protects(c, side, seq, null));
        const remaining = protectingOwned.filter((c) => !action.indices.some((x) => x.index === c.index));
        if (protectingOwned.length > 0 && remaining.length === 0) no('last_bracket');
      }
    }
    const inspection = await deps.inspect({ owner: req.owner, agent: req.agentKey, feePayer: req.feePayer, purpose: req.purpose, side: d.side, market: d.market,
      action, message: req.message, createConditionalAccount: false, exitLimitTicks: null });
    return { inspection, commit: async () => {} };
  }

  return {
    /** All DCA checks for one signing request. Throws DcaRefusedError (or SignRefusedError from the inspector). */
    async check(req: DcaCheckRequest): Promise<DcaCheckResult> {
      if (req.agent.strategyId !== 'futures-dca') return no('strategy_purpose');
      const d = await deps.deployment(req.agent.agentId);
      if (!d) return no('payload_mismatch');
      const action = checkPayload(req, d);
      switch (action.kind) {
        case 'dca_open': return checkOpen(req, d, action);
        case 'dca_place': return checkPlace(req, d, action);
        case 'rebracket': return checkBracket(req, d, action);
        case 'dca_stop': return checkStopLeg(req, d, action);
        case 'dca_exit':
          try {
            return await checkExit(req, d, action);
          } catch (e) {
            if (action.reason === 'take_profit' && e instanceof DcaRefusedError) {
              const seq = action.positionSequence;
              await mutateDoc(store, d.deploymentId, (cur) => cur.freezes.some((f) => f.sequence === seq)
                ? { ...cur, freezes: cur.freezes.filter((f) => f.sequence !== seq) } : null);
            }
            throw e;
          }
        case 'cancel_adds':
        case 'cancel_legs': return checkCancel(req, d, action);
      }
    },
    /** Reconcile the signer's own state and report its durable decisions for the worker to relay (B3). */
    async state(agentId: string): Promise<DcaSignerState> {
      const d = await deps.deployment(agentId);
      if (!d) throw new Error('unknown deployment');
      const chain = await tryRead(() => reads.chain(d.owner, d.market));
      const doc = await reconcile(d, chain);
      const seq = chain?.position.sequence ?? null;
      return {
        stopLatched: seq !== null && doc.stopLatches.some((l) => l.sequence === seq),
        backupFrozen: seq !== null && (await frozen(doc, seq)),
        terminal: doc.predecessor.s === 'retired_terminal',
        openNotBeforeMs: doc.predecessor.s === 'retired_take_profit' ? doc.predecessor.retiredAtMs + COOLDOWN_MS : null,
      };
    },
    /** The operator cleared the `round_net_loss` hold of a negative round (ruling 6). Never reopens a terminal state. */
    async clearNetLossHold(deploymentId: string): Promise<void> {
      await mutateDoc(store, deploymentId, (cur) => cur.predecessor.s === 'retired_take_profit' && !cur.predecessor.netLossCleared
        ? { ...cur, predecessor: { ...cur.predecessor, netLossCleared: true } } : null);
    },
    reconcileFor: async (agentId: string) => {
      const d = await deps.deployment(agentId);
      if (!d) throw new Error('unknown deployment');
      return reconcile(d, null);
    },
  };
}

export type DcaSignerChecks = ReturnType<typeof createDcaSignerChecks>;

const big = (_k: string, v: unknown): unknown => (typeof v === 'bigint' ? 'n:' + v.toString() : v);
