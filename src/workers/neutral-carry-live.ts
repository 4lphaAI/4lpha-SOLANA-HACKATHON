import { randomUUID } from 'node:crypto';
import type { AgentExecutor, CarryStep, Refusal, StepOutcome } from '../executor/executor.ts';
import { minBig, maxBig, parseScaled } from '../lib/decimal.ts';
import type { Market } from '../domain/markets.ts';
import type { MarketDataService, MarketSnapshot } from '../services/market-data.ts';
import { initialCheckpoint, type CarryCheckpoint, type CarryIntent, type CarryLock, type FillClaim } from '../store/carry.ts';
import type { ExecutionStore } from '../store/execution.ts';
import { StoreConflictError, SwapInFlightError, type ActivityKind, type AgentPatch, type AgentRecord, type CarrySwapState, type HeldReason, type Store } from '../store/types.ts';
import { afterStop, clampToSpot, hedgeIncompleteSince, hedgeTargetLots, swapInOpen } from '../strategies/neutral-carry/swap-phase.ts';
import { checkCaps, increaseRoomLots } from '../strategies/neutral-carry/caps.ts';
import { BACKTEST_REBALANCE, BACKTEST_RULES, MAX_AMOUNT_MICRO, MIN_AMOUNT_MICRO, presetsForMarket } from '../strategies/neutral-carry/config.ts';
import { decideFunding } from '../strategies/neutral-carry/funding-rules.ts';
import { decideRebalance } from '../strategies/neutral-carry/rebalance.ts';
import { sizeEntry } from '../strategies/neutral-carry/sizing.ts';
import type { ChainTraderState, TraderReader } from '../venue/phoenix/chain-trader.ts';
import type { AgentMarket } from '../venue/phoenix/agent-builders.ts';
import type { FillReader } from '../venue/phoenix/carry-fills.ts';
import type { OwnerSessionGate, PhoenixSessionStatus } from './owner-session-gate.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RPC_MS = 15_000;
const FILL_GRACE = 5 * 60_000;
type WorkerStep = Exclude<CarryStep, { kind: 'close_position' | 'cancel_orders' }>;
type Outcome = StepOutcome | { status: 'deferred'; restingOrdersUnclear?: boolean };
const STOP_REPAIR_TEXT = 'Stop placement confirmed, but no valid buy-back stop was found. Automatic placement is suspended until protection is verified or the operator clears the hold.';
export interface CarryValuation {
  buffer: bigint; equity: bigint; initial: bigint; maintenance: bigint; available: bigint; resting: boolean;
}
export interface LiveCarryDeps {
  store: Store;
  journal: ExecutionStore;
  executor: Pick<AgentExecutor, 'reconcile' | 'runStep'>;
  session: OwnerSessionGate | null;
  swapPathEnabled?: boolean;
  // Test seam until the executor swap step can perform a real preflight.
  simulateBuy?: (agent: AgentRecord, amountInAtoms: bigint) => Promise<boolean>;
  marketData: Pick<MarketDataService, 'snapshots' | 'fundingHistory'>;
  market(symbol: Market): Promise<AgentMarket>;
  traders: TraderReader;
  value(owner: string, chain: ChainTraderState, market: Market, asset: number, floor: bigint,
    pricing: { markMicro: bigint; index: number; decimals: number }): Promise<CarryValuation>;
  fills: FillReader;
  killSwitch(): boolean;
  now(): number;
  /** Operator log (owner-signed swaps: the hedge alert, a lost hedge). */
  log?: (level: 'info' | 'warn' | 'error', event: string, fields?: Record<string, unknown>) => void;
  /**
   * Smart Switch's Arbitrage leg (docs/specs/regime-switch-worker.md section 7). Absent for Neutral Carry, which is then
   * unchanged. With it, the worker runs a `regime` row; a switch exit (isRegimeSwitchExit) or an unsigned swap in ends
   * the leg (`running`, swap record `done`) instead of stopping the agent. An owner Stop still ends in `stopped`.
   */
  regimeLeg?: boolean;
  /**
   * Agents whose version-2 valuation latch the operator reviewed and allows to lift (env CARRY_VALUATION_RELIFT_AGENTS,
   * comma separated). Empty by default: no version-2 latch lifts.
   */
  valuationRelift?: ReadonlySet<string>;
}
/** The operator's list of agents whose version-2 valuation latch may lift (comma separated agent ids). */
export function valuationReliftFromEnv(raw: string | undefined): ReadonlySet<string> {
  return new Set((raw ?? '').split(',').map(s => s.trim()).filter(s => /^ag_[0-9a-f-]{36}$/.test(s)));
}
export { clearCarryLatch, clearStopRepair, requestPause, requestResume, requestStop } from './control.ts';
import { isRegimeSwitchExit } from './control.ts';

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('read timeout')), RPC_MS); })]);
  } finally { clearTimeout(timer); }
}

export async function startCarryWorker(d: LiveCarryDeps, id: string, deployId: string) {
  const lock = await d.store.lockCarry(id);
  if (!lock) throw new Error('carry_worker_busy');
  try {
    const a = await d.store.getAgent(id);
    const op = await d.store.getOperation(deployId);
    if (!a || a.strategyId !== (d.regimeLeg ? 'regime' : 'neutral-carry') || !op || op.kind !== 'deploy' || op.status !== 'confirmed' || op.agentId !== id ||
      op.owner !== a.owner || !op.baseline || !/^[0-9]+$/.test(op.baseline.quoteCollateralRaw ?? '')) throw new Error('confirmed deploy baseline required');
    const outside = maxBig(0n, BigInt(op.baseline.quoteCollateralRaw!) - a.depositedMicro);
    const cp = await d.store.getCarry(id);
    if (!cp) await d.store.commitCarry(a, {}, initialCheckpoint(outside));
    else if (BigInt(cp.outsideCash) !== outside) throw new Error('deploy baseline changed');
    let busy = false;
    return {
      async tick() {
        if (busy) return;
        busy = true;
        try {
          await lock.check();
          const agent = await d.store.getAgent(id);
          const checkpoint = await d.store.getCarry(id);
          if (!agent || !checkpoint) throw new Error('missing worker state');
          // Owner-signed swaps (docs/specs/owner-swaps.md section 4.2): swap-in bytes are released only while this
          // worker beats for the agent's generation.
          if (agent.carrySwap && agent.generation !== undefined) await d.store.beatCarry(id, agent.generation, d.now());
          try { await new CarryTick(d, lock, agent, checkpoint).run(); }
          catch (err) {
            if (!(err instanceof StoreConflictError)) throw err;
            // A control can win CAS while a paired short is landing. Reconcile and unwind this tick.
            const fresh = await d.store.getAgent(id);
            const saved = await d.store.getCarry(id);
            if (fresh && saved?.unwind) {
              const repair = new CarryTick(d, lock, fresh, saved);
              repair.resumedRepairOnly = true;
              await repair.run();
            }
          }
        } catch (err) {
          if (!(err instanceof StoreConflictError)) throw err;
        } finally { busy = false; }
      },
      close: () => lock.release(),
    };
  } catch (err) { await lock.release(); throw err; }
}

const HOLD_TEXT: Record<HeldReason, string> = {
  funding_exit: 'Waiting for funding to meet the entry rules.',
  cap_reached: 'The position would exceed available capacity.',
  reconcile_pending: 'Waiting for the chain to settle the previous transaction.',
  delegate_missing: 'The agent no longer has trading authority.',
  foreign_positions: 'The account contains exposure or orders outside the verified strategy.',
  phoenix_session_lost: 'Sign in to Phoenix to restore swaps.',
  kill_switch: 'Risk additions are disabled by the kill switch.',
  venue_unavailable: 'Waiting for usable venue data or verified fills.',
  swap_unavailable: 'The swap path or failed-sequence backoff is blocking new exposure.',
  fee_budget_exhausted: 'The network fee budget is exhausted.',
  // Owner-signed swaps (docs/specs/owner-swaps.md section 5).
  swap_in_pending: 'Waiting for you to sign the swap into spot collateral.',
  swap_out_pending: 'Waiting for you to sign the swap back to USDC.',
  exit_needs_owner: 'Funding turned negative. Press Stop to exit; until then the position pays funding.',
  swap_receipt_mismatch: 'The swap landed, but its amount could not be verified exactly. Only the verified amount is hedged.',
  spot_residual: 'A small spot balance is left after the swap back. Sign the swap for the rest, or sell it on phoenix.trade.',
  foreign_spot: 'The account holds spot collateral the agent did not buy. Sell it on phoenix.trade before you withdraw.',
  hedge_lost: 'The short no longer covers your spot collateral (its stop fired, or Phoenix reduced it). Your spot is unhedged: press Stop to swap it back.',
};
const FATAL_REFUSAL_TEXT: Partial<Record<Refusal, string>> = {
  invalid_step: 'The same order was refused repeatedly after refreshing the position.',
  wallet_missing: 'The agent has no registered signing wallet.',
  too_large: 'The transaction exceeds the permitted size.',
  sign_policy_rejected: 'The signing policy rejected this transaction.',
};

function latchedReason(reason: HeldReason | null): HeldReason {
  return reason === null || reason === 'funding_exit' ? 'swap_unavailable' : reason;
}

class Deferred extends Error {}
class AgentGone extends Error {}
class PersistenceFailure extends Error {}
class CarryTick {
  readonly d: LiveCarryDeps;
  readonly lock: CarryLock;
  a: AgentRecord;
  readonly c: CarryCheckpoint;
  m!: AgentMarket;
  frame!: MarketSnapshot;
  chain!: ChainTraderState;
  v!: CarryValuation;
  valuationError: unknown;
  mark = 0n;
  atomLot = 0n;
  q = 0n;
  s = 0n;
  stop = false;
  foreign = false;
  unexpectedStops = false;
  stopKey: string | null = null;
  settlementFloor = 0n;
  resumedRepairOnly = false;
  session: PhoenixSessionStatus = 'unavailable';
  /** Owner-signed swaps: merged into the final stopped patch (the swap record's phase done). */
  finalPatch: AgentPatch = {};
  constructor(d: LiveCarryDeps, lock: CarryLock, a: AgentRecord, c: CarryCheckpoint) {
    this.d = d; this.lock = lock; this.a = a; this.c = c;
  }
  get ownQ() { return minBig(BigInt(this.c.ownQ), this.q); }
  // An increase claim is created only from this agent's confirmed transaction.
  get foreignOnlyShort() { return this.q > 0n && this.ownQ === 0n && !this.c.increase?.signature; }
  get ownS() { return minBig(BigInt(this.c.ownS), this.s); }
  /** Owner-signed swaps (docs/specs/owner-swaps.md): the agent never swaps; the owner does. */
  get ownerSwap(): CarrySwapState | null { return this.a.carrySwap ?? null; }
  get observedFlat() { return !this.chain.positions.has(this.m.assetId); }
  get spotLots() { return this.ownS / this.atomLot; }
  get protectedLots() { return this.ownS > this.dust ? maxBig(1n, this.spotLots) : 0n; }
  get dust() { return this.atomLot > 1n ? 1n : 0n; }
  get blockedSwap(): HeldReason | null {
    if (!this.d.session || (!this.d.swapPathEnabled && this.q === 0n && this.s <= this.dust)) return 'swap_unavailable';
    if (this.session === 'lost' || this.session === 'none') return 'phoenix_session_lost';
    if (this.session !== 'active') return 'venue_unavailable';
    return this.d.swapPathEnabled ? null : 'swap_unavailable';
  }
  async save(patch: AgentPatch = {}) {
    const target = patch.state ?? this.a.state;
    if (this.c.latched && (target === 'running' || target === 'held')) {
      const reason = patch.heldReason === undefined ? this.a.heldReason : patch.heldReason;
      patch = { ...patch, state: 'held', heldReason: latchedReason(reason) };
    }
    await this.lock.check();
    try { this.a = await this.d.store.commitCarry(this.a, patch, this.c); }
    catch (err) {
      if (err instanceof StoreConflictError) throw err;
      throw new PersistenceFailure('checkpoint write failed', { cause: err });
    }
  }
  async flush() {
    if (!this.c.activity) return;
    try { await this.d.store.appendActivity(this.c.activity); }
    catch (err) { throw new PersistenceFailure('activity write failed', { cause: err }); }
    this.c.activity = null;
    await this.save();
  }
  async event(kind: ActivityKind, text: string, patch: AgentPatch = {}, signature: string | null = null, receipt = signature ?? randomUUID()) {
    this.c.activity = { agentId: this.a.agentId, kind, text, t: new Date(this.d.now()).toISOString(), signature,
      receipt };
    await this.save(patch);
    await this.flush();
  }
  /** Whether this run ever held for foreign exposure or foreign spot (its activity log); true when the log is too long to scan. */
  async foreignHoldLogged(): Promise<boolean> {
    const texts = new Set([HOLD_TEXT.foreign_positions, HOLD_TEXT.foreign_spot]);
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const p = await this.d.store.listActivity(this.a.agentId, cursor, 50);
      if (p.items.some(e => e.kind === 'held' && texts.has(e.text))) return true;
      if (!p.nextCursor) return false;
      cursor = p.nextCursor;
    }
    return true;
  }
  async hold(reason: HeldReason) {
    const current = this.a.state;
    const state = current === 'stopping' || current === 'paused' || current === 'error' ? current : 'held';
    if (state === 'held' && this.c.latched) reason = latchedReason(reason);
    const text = reason === 'venue_unavailable' && this.c.unrecognizedStopSignature ? STOP_REPAIR_TEXT : HOLD_TEXT[reason];
    if (current !== state || this.a.heldReason !== reason) await this.event('held', text, { state, heldReason: reason });
    else await this.save();
  }
  async read() {
    const floor = BigInt(this.c.slot);
    let t: ChainTraderState;
    try { t = await bounded(this.d.traders.read(this.a.owner, { minContextSlot: floor })); }
    catch (err) {
      if (/minimum context slot|-32016|slot_behind/i.test(String(err))) throw new Deferred();
      throw err;
    }
    if (t.slot === undefined) throw new Error('missing chain context');
    if (t.slot < floor) throw new Deferred();
    if (!t.exists || t.authority !== this.a.owner) throw new Error('invalid trader');
    if (t.positionAuthority !== this.a.agentKey) { await this.hold('delegate_missing'); throw new Deferred(); }
    this.chain = t;
    const signed = t.positions.get(this.m.assetId) ?? 0n;
    this.q = maxBig(0n, -signed);
    const index = this.frame.collateral?.assetIndex;
    if (index === undefined) throw new Error('missing collateral index');
    this.s = t.spotCollateral.get(index) ?? 0n;
    this.foreign = signed > 0n || [...t.positions.keys()].some(k => k !== this.m.assetId) ||
      [...t.spotCollateral.keys()].some(k => k !== index) || [...t.stops.values()].some(k => k !== this.m.assetId);
    const indices = [...t.stops].filter(([, asset]) => asset === this.m.assetId).map(([index]) => index);
    const valid = indices.flatMap(index => {
      const d = t.stopDetails?.get(index);
      return d?.valid && d.triggerTicks > 0n ? [{ index, key: [index, d.triggerTicks, d.executionTicks].join(':') }] : [];
    });
    this.stop = valid.length > 0;
    if (this.stop) this.c.unrecognizedStopSignature = null;
    this.stopKey = indices.length === 1 && valid.length === 1 ? valid[0]!.key : null;
    if (!valid.some(x => x.key === this.c.ownedStop)) this.c.ownedStop = null;
    this.unexpectedStops = indices.length > 0 && (!this.stopKey || (signed === 0n && this.stopKey !== this.c.ownedStop));
  }
  async snapshot() {
    const f = (await bounded(this.d.marketData.snapshots())).get(this.a.market);
    if (!f?.collateral || f.collateral.perpMarketSymbol !== this.a.market || f.collateral.decimals < f.venueMarket.baseLotsDecimals) throw new Error('missing market');
    const mark = parseScaled(f.stats.markPrice, 6);
    const oracle = parseScaled(f.stats.oraclePrice, 6);
    const age = this.d.now() - Date.parse(f.stats.asOf);
    if (!mark || !oracle || mark <= 0n || oracle <= 0n || !Number.isFinite(age) || age > 300_000 || age < -60_000 ||
      (mark > oracle ? mark - oracle : oracle - mark) * 100n > oracle * 2n) throw new Error('price_unusable');
    this.frame = f; this.mark = mark;
    this.atomLot = 10n ** BigInt(f.collateral.decimals - f.venueMarket.baseLotsDecimals);
  }
  observe(agentSale = false) {
    if (!agentSale && this.s < BigInt(this.c.observedS)) this.c.autoSaleDetected = true;
    if (this.ownQ <= this.spotLots) this.c.autoSaleDetected = false;
    this.c.ownQ = String(this.ownQ);
    this.c.ownS = String(this.ownS);
    this.c.slot = String(this.chain.slot!);
    this.c.observedQ = String(this.q);
    this.c.observedS = String(this.s);
    this.c.stopPresent = this.stop;
  }
  async callSession(refresh: boolean) {
    if (!this.d.session) return;
    if (refresh) { this.c.lastReadyAtMs = this.d.now(); await this.save(); }
    try { this.session = await bounded(refresh ? this.d.session.ready(this.a.owner) : this.d.session.status(this.a.owner)); }
    catch { this.session = 'unavailable'; }
  }
  async cleanup() {
    if (!this.c.cleanup) return;
    const others = await this.d.store.listAgentsByOwner(this.a.owner, this.a.stoppedAt ?? this.a.createdAt);
    if (!others.some(a => a.state !== 'stopped')) {
      try { await this.d.session?.endPhoenixSession(this.a.owner); }
      catch { await this.event('error', 'Phoenix session cleanup pending.', {}, null, 'cleanup-error:' + this.a.stoppedAt); return; }
    }
    this.c.cleanup = false;
    await this.save();
  }
  async run() {
    await this.flush();
    if (this.a.state === 'stopped') return this.cleanup();
    if (this.a.state === 'preparing') return;
    let clear = false;
    try { clear = await this.d.executor.reconcile(this.a.agentId); } catch { /* unknown remains pending */ }
    if (!clear) { await this.callSession(false); return this.hold('reconcile_pending'); }
    try {
      this.settlementFloor = await this.d.journal.maxSettledSlot(this.a.agentId) ?? 0n;
      this.c.slot = String(maxBig(BigInt(this.c.slot), this.settlementFloor));
      this.m = await bounded(this.d.market(this.a.market));
      await this.snapshot();
      await this.read();
      // Owner-signed swaps: the owned spot is the swap record's verified remaining amount, never a balance.
      if (this.ownerSwap) this.c.ownS = this.ownerSwap.remainingOwnedAtoms;
      if (this.c.intent) await this.recover();
      if (this.unexpectedStops && !this.c.unrecognizedStopSignature) await this.hold('foreign_positions');
      if (!(await this.repairMissingStop())) return;
      await this.callSession(false);
      await this.claims();
      this.observe();
      try {
        this.v = await bounded(this.d.value(this.a.owner, this.chain, this.a.market, this.m.assetId, this.settlementFloor,
          { markMicro: this.mark, index: this.frame.collateral!.assetIndex!, decimals: this.frame.collateral!.decimals }));
      } catch (err) { this.valuationError = err; }
      // The agent's own short fill still being verified (its confirmed transaction's claim) explains a short above the
      // owned size: that is not foreign activity and must not end the run's valuation for good.
      const pending = this.c.increase ? minBig(BigInt(this.c.increase.requested), BigInt(this.c.increase.observedDelta)) : 0n;
      // The owner's swap in can land in the account before its receipt reaches the swap record (the record still
      // awaits it, or the swap operation is still open): that spot is the agent's, not foreign. Once the record settles,
      // spot it does not explain is unattributed and latches as before.
      const swapLanding = this.s > this.ownS && !!this.ownerSwap &&
        (this.ownerSwap.phase === 'awaiting_swap_in' || await this.d.store.hasOpenSwapOperation(this.a.agentId));
      if (this.foreign || this.q > this.ownQ + pending || (this.s > this.ownS && !swapLanding)) {
        if (!this.c.valuationContaminated) this.c.valuationLatchVersion = 3;
        this.c.valuationContaminated = true;
      } else if (this.c.valuationContaminated && (this.c.valuationLatchVersion === undefined || (this.c.valuationLatchVersion === 2 && !!this.ownerSwap && !!this.d.valuationRelift?.has(this.a.agentId))) &&
          this.v && !this.v.resting && !this.unexpectedStops && !swapLanding &&
          !this.c.increase && !this.c.intent && !this.c.reductions.length && BigInt(this.c.ownQ) === this.q && BigInt(this.c.ownS) === this.s &&
          (!this.ownerSwap || BigInt(this.ownerSwap.unattributedAtoms) === 0n) &&
          (this.c.valuationLatchVersion === undefined || !(await this.foreignHoldLogged()))) {
        // A latch set before 2026-12-07 (no version) could come from the agent's own short fill awaiting verification,
        // which the fill reader could not parse then; one set before 2026-12-08 (version 2) on an owner-swap run could come
        // from the owner's swap in landing before its receipt (above), and is lifted only for an agent the operator listed
        // after review (valuationRelift; not every old latch left a hold event) whose run never held for foreign exposure
        // or spot. Lift either once the account holds exactly the agent's verified short and spot, with
        // no foreign order, stop, pending fill or unattributed spot; a version 3 latch is kept.
        this.c.valuationContaminated = false;
        this.d.log?.('info', 'carry_valuation_resumed', { agentId: this.a.agentId, shortLots: String(this.q), spotAtoms: String(this.s) });
      }
      // While a swap is landing the account is not yet explained by the swap record: publish no valuation (no latch).
      this.c.valuation = this.v && !this.c.valuationContaminated && !swapLanding ? {
        accountMicro: String(this.v.equity), slot: String(this.chain.slot!), at: new Date(this.d.now()).toISOString(), terminal: false,
      } : null;
      await this.save();
      if (this.ownerSwap) await this.actOwner(this.ownerSwap);
      else await this.act();
      await this.periodicRefresh();
    } catch (err) {
      if (err instanceof Deferred) return;
      if (err instanceof StoreConflictError || err instanceof AgentGone || err instanceof PersistenceFailure || String(err).includes('carry_lock_lost')) throw err;
      if (String(err).includes('slot_behind')) return;
      await this.hold(this.c.intent ? 'reconcile_pending' : 'venue_unavailable');
    }
  }
  async periodicRefresh() {
    if (!this.d.swapPathEnabled || !this.d.session || this.session !== 'active' || this.a.state === 'stopped' ||
      (this.c.lastReadyAtMs !== null && this.d.now() - this.c.lastReadyAtMs < 6 * HOUR)) return;
    await this.callSession(true);
    if (this.blockedSwap && !this.c.increase && (!this.a.heldReason || this.a.heldReason === 'funding_exit' || this.a.heldReason === 'swap_unavailable')) await this.hold(this.blockedSwap);
  }
  stopParams() { return { stopTriggerMicro: this.mark * 3n / 2n, stopSlippageBps: 100 }; }
  async verified(claim: FillClaim, side: 'buy' | 'sell') {
    try {
      const value = await bounded(this.d.fills({ owner: this.a.owner, market: this.a.market, side, signature: claim.signature, slot: BigInt(claim.slot),
        baseLotsDecimals: this.m.baseLotsDecimals }));
      return value.lots >= 0n ? value : null;
    } catch { return null; }
  }
  countRebalance(stage: 'align' | 'buy' | 'trim') {
    if (this.c.rebalance?.completesOn !== stage) return;
    const now = this.d.now();
    this.c.lastRebalanceAtMs = now;
    if (!this.c.rebalance.urgent) this.c.nonUrgent = [...this.c.nonUrgent.filter(t => t > now - DAY), now];
    this.c.rebalance = null;
  }
  async claims() {
    const c = this.c;
    // Replay overlapping reductions in step order. A delayed record can only tighten the
    // ceiling. An unrelated later owner withdrawal must not debit the same lots twice.
    let ceiling: bigint | null = null;
    let outstanding = false;
    for (const claim of c.reductions) {
      const requested = BigInt(claim.requested);
      let debit = maxBig(BigInt(claim.observedDelta), BigInt(claim.verified ?? 0));
      if (!claim.final && debit < requested) {
        const evidence = await this.verified(claim, 'buy');
        if (evidence) {
          const prior = BigInt(claim.verified ?? 0);
          claim.verified = String(maxBig(prior, minBig(evidence.lots, requested)));
          debit = maxBig(debit, BigInt(claim.verified));
          const matchingPartial = evidence.lots > 0n && evidence.lots >= prior && evidence.lots === BigInt(claim.observedDelta);
          claim.final = evidence.indexedPastSlot || matchingPartial;
        }
      }
      const before = BigInt(claim.beforeOwn);
      ceiling = maxBig(0n, minBig(ceiling ?? before, before) - debit);
      outstanding ||= !claim.final && debit < requested;
    }
    if (ceiling !== null) c.ownQ = String(minBig(this.ownQ, ceiling));
    if (!outstanding || this.ownQ === 0n) c.reductions = [];
    const inc = c.increase;
    if (!inc) return;
    if (this.q <= this.ownQ) { c.increase = null; c.rebalance = null; return; }
    const evidence = await this.verified(inc, 'sell');
    const credit = minBig(evidence?.lots ?? 0n, minBig(BigInt(inc.requested), minBig(BigInt(inc.observedDelta), this.q - this.ownQ)));
    if (credit > 0n) {
      const opening = BigInt(inc.beforeOwn) === 0n && this.ownS <= this.dust && c.enteredAtMs === null;
      c.ownQ = String(this.ownQ + credit);
      this.countRebalance('align');
      c.enteredAtMs ??= inc.since; c.lastEvaluableAtMs ??= inc.since;
      c.lastBandCheckAtMs ??= inc.since;
      c.increase = null;
      await this.event(opening ? 'opened' : 'rebalanced', 'Verified short fill: ' + credit + ' lots.',
        {}, inc.signature, 'fill:' + inc.signature);
    }
  }
  pendingReason(): HeldReason {
    return this.d.now() - this.c.increase!.since < FILL_GRACE ? 'venue_unavailable' : 'foreign_positions';
  }
  async confirmed(intent: CarryIntent, signature: string, slot: bigint) {
    this.settlementFloor = maxBig(this.settlementFloor, slot);
    this.c.slot = String(maxBig(BigInt(this.c.slot), slot));
    await this.read();
    const before = BigInt(intent.beforeQ);
    const inc = intent.kind === 'open_short' || intent.kind === 'increase_short';
    const delta = maxBig(0n, inc ? this.q - before : before - this.q);
    const claim: FillClaim = { signature, slot: String(slot), since: intent.since, requested: intent.requested,
      beforeOwn: intent.beforeOwn, observedDelta: String(delta) };
    if (intent.expectedStop) {
      const suffix = ':' + intent.expectedStop.triggerTicks + ':' + intent.expectedStop.executionTicks;
      const matching = [...this.chain.stops].filter(([i, asset]) => {
        const d = this.chain.stopDetails?.get(i);
        return asset === this.m.assetId && d?.valid && ':' + d.triggerTicks + ':' + d.executionTicks === suffix;
      });
      this.c.ownedStop = matching.length === 1 ? matching[0]![0] + suffix : null;
    } else if (intent.kind === 'cancel_stops') this.c.ownedStop = null;
    if (inc && this.q > BigInt(intent.beforeOwn)) this.c.increase = claim;
    else if (inc) this.c.rebalance = null;
    if (intent.kind === 'reduce_short') {
      this.c.ownQ = String(maxBig(0n, BigInt(intent.beforeOwn) - delta));
      if (this.c.reductions.length || delta < BigInt(intent.requested)) this.c.reductions.push(claim);
      if (delta > 0n && this.ownQ <= this.spotLots) this.countRebalance('trim');
    }
    if (intent.kind === 'swap_sell') {
      this.c.ownS = String(maxBig(0n, BigInt(this.c.ownS) - maxBig(0n, BigInt(intent.beforeS) - this.s)));
      this.c.trimSale = this.s < BigInt(intent.beforeS);
      if (!this.c.trimSale) this.c.rebalance = null;
      if (this.s < BigInt(intent.beforeS) && this.ownQ <= this.spotLots) this.countRebalance('trim');
    }
    if (intent.kind === 'swap_buy' && this.d.swapPathEnabled) {
      // Enabled only behind the fake seam until the swap receipt re-check.
      const missing = maxBig(0n, this.ownQ * this.atomLot - BigInt(this.c.ownS));
      this.c.ownS = String(BigInt(this.c.ownS) + minBig(missing, maxBig(0n, this.s - BigInt(intent.beforeS))));
      this.c.unwind = false;
      if (this.s > BigInt(intent.beforeS)) this.countRebalance('buy');
      else this.c.rebalance = null;
    }
    this.c.intent = null;
    this.c.invalid = null;
    this.observe(intent.kind === 'swap_sell');
    if (intent.kind === 'place_stop' && !this.stop) {
      this.c.unrecognizedStopSignature = signature;
      const state = this.a.state === 'running' ? 'held' : this.a.state;
      await this.event('held', STOP_REPAIR_TEXT, { state, heldReason: 'venue_unavailable' }, signature);
      return;
    }
    const messages: Record<CarryIntent['kind'], string> = {
      place_stop: 'Placed a protective buy-back stop.', cancel_stops: 'Cancelled the strategy stop.',
      open_short: 'Short entry order confirmed. Position credit requires a verified fill.',
      increase_short: 'Short increase confirmed. Position credit requires a verified fill.',
      reduce_short: 'Reduce-only buy confirmed.', swap_buy: 'Bought spot collateral.', swap_sell: 'Sold spot collateral.',
    };
    await this.event('rebalanced', messages[intent.kind], {}, signature);
  }
  async recover() {
    const intent = this.c.intent!;
    const attempts = await this.d.journal.listAttempts({ agentId: this.a.agentId, statuses: ['confirmed'] });
    const matches = attempts.filter(a => a.slot !== null && BigInt(a.slot) >= BigInt(intent.previousSlot) && !intent.previousAttempts.includes(a.attemptKey));
    if (matches.length > 1) throw new Error('ambiguous journal');
    const a = matches[0];
    if (a) {
      if (!a.signature || !a.slot || a.step !== (intent.kind.startsWith('swap_') ? 'swap' : intent.kind)) throw new Error('receipt mismatch');
      await this.confirmed(intent, a.signature, BigInt(a.slot));
    } else {
      if (intent.kind === 'open_short' || intent.kind === 'increase_short') this.c.unwind = false;
      this.c.intent = null;
      this.c.rebalance = null;
      await this.save();
    }
  }
  get ownsSingleStop() { return this.stopKey !== null && this.stopKey === this.c.ownedStop; }
  async restingOrdersClear() {
    if (this.valuationError || this.v?.resting !== false) return false;
    try {
      const view = await bounded(this.d.value(this.a.owner, this.chain, this.a.market, this.m.assetId, this.settlementFloor,
        { markMicro: this.mark, index: this.frame.collateral!.assetIndex!, decimals: this.frame.collateral!.decimals }));
      return view.resting === false;
    } catch { return false; }
  }
  async step(step: WorkerStep, scheduled?: NonNullable<CarryCheckpoint['rebalance']>): Promise<Outcome> {
    await this.lock.check();
    const a = await this.d.store.getAgent(this.a.agentId);
    if (!a || a.state !== this.a.state || a.updatedAt !== this.a.updatedAt || a.resumeToken !== this.a.resumeToken) throw new StoreConflictError('state_changed');
    const q = this.q, s = this.s, hadStop = this.stop, previousKey = this.stopKey;
    await this.read();
    if (q !== this.q || s !== this.s || hadStop !== this.stop) throw new Deferred();
    if (step.kind === 'reduce_short' && (step.lots > this.spendableQ() || !step.lots)) throw new Deferred();
    if (step.kind === 'cancel_stops') {
      if (previousKey !== this.stopKey || this.unexpectedStops || !this.stopKey ||
        (this.observedFlat ? !this.ownsSingleStop : !this.reanchoring)) return { status: 'deferred' };
      if (!(await this.restingOrdersClear())) return { status: 'deferred', restingOrdersUnclear: true };
    }
    if (step.kind === 'swap' && step.direction === 'sell' && step.amountInAtoms > this.ownS) throw new Deferred();
    const adding = step.kind === 'increase_short' || step.kind === 'open_short' || (step.kind === 'swap' && step.direction === 'buy');
    // Owner-signed swaps (section 4.2): a receipt-backed hedge is admitted while the phase is hedging for this
    // generation (the control revision is fenced at beginSend); an agent swap never is.
    const owner = a.carrySwap ?? null;
    const hedgeAllowed = owner !== null && owner.phase === 'hedging' && owner.generation === a.generation && step.kind !== 'swap';
    const spotForeign = owner ? this.s > this.ownS + BigInt(owner.unattributedAtoms) : this.s > this.ownS;
    if (owner && step.kind === 'swap') throw new Deferred();
    if (adding && ((this.q > 0n && !this.stop) || this.unexpectedStops || this.foreign || this.q > this.ownQ || spotForeign || this.c.increase ||
      this.d.killSwitch() || a.state !== 'running' || (owner ? !hedgeAllowed : (!this.d.swapPathEnabled || this.blockedSwap)))) throw new Deferred();
    const attempts = await this.d.journal.listAttempts({ agentId: a.agentId, statuses: ['confirmed'] });
    const previousSlot = attempts.reduce((max, a) => maxBig(max, BigInt(a.slot ?? 0)), 0n);
    const intent: CarryIntent = { kind: step.kind === 'swap' ? (step.direction === 'buy' ? 'swap_buy' : 'swap_sell') : step.kind,
      requested: String('lots' in step ? step.lots : 'amountInAtoms' in step ? step.amountInAtoms : 0n),
      beforeQ: String(q), beforeS: String(s), beforeOwn: String(this.ownQ), since: this.d.now(), previousSlot: String(previousSlot),
      previousAttempts: attempts.filter(t => BigInt(t.slot ?? 0) === previousSlot).map(t => t.attemptKey) };
    if ('stopTriggerMicro' in step) {
      const unit = BigInt(this.m.tickSize) * 10n ** BigInt(this.m.baseLotsDecimals);
      const limit = (step.stopTriggerMicro * BigInt(10_000 + step.stopSlippageBps) + 9999n) / 10_000n;
      intent.expectedStop = { triggerTicks: String(step.stopTriggerMicro / unit), executionTicks: String(limit / unit) };
    }
    if (scheduled) this.c.rebalance = scheduled;
    this.c.intent = intent;
    await this.save();
    await this.lock.check();
    const outcome = await this.d.executor.runStep(a.agentId, step);
    await this.lock.check();
    if (outcome.status === 'confirmed') await this.confirmed(intent, outcome.signature, outcome.slot);
    else if (outcome.status !== 'reconcile_pending' && !(outcome.status === 'refused' && outcome.reason === 'busy')) {
      this.c.intent = null;
      if (scheduled) this.c.rebalance = null;
      await this.save();
    }
    return outcome;
  }
  async handle(outcome: Outcome, kind: string) {
    if (outcome.status === 'confirmed' || outcome.status === 'skipped') return true;
    if (outcome.status === 'deferred') return false;
    if (outcome.status !== 'refused') {
      await this.hold(outcome.status === 'reconcile_pending' ? 'reconcile_pending' : 'venue_unavailable');
      return false;
    }
    const r: Refusal = outcome.reason;
    if (r === 'not_found') throw new AgentGone('agent not found');
    if (r === 'busy' || r === 'agent_not_active' || r === 'sign_agent_not_active' || r === 'no_position' || r === 'position_exists' || r === 'stop_missing') return false;
    if (r === 'invalid_step') {
      this.c.invalid = { kind, count: this.c.invalid?.kind === kind ? this.c.invalid.count + 1 : 1 };
      if (this.c.invalid.count < 3) { await this.save(); return false; }
    }
    const reasons: Partial<Record<Refusal, HeldReason>> = {
      delegate_missing: 'delegate_missing', kill_switch: 'kill_switch', sign_kill_switch: 'kill_switch', sign_fee_budget: 'fee_budget_exhausted',
      swap_unavailable: 'swap_unavailable', sign_swap_disabled: 'swap_unavailable', price_unusable: 'venue_unavailable', trader_missing: 'venue_unavailable',
      signer_error: 'venue_unavailable', signer_timeout: 'venue_unavailable', sign_privy_unavailable: 'venue_unavailable',
      sign_stale_blockhash: 'venue_unavailable', sign_lookup_table_unresolved: 'venue_unavailable',
    };
    if (reasons[r]) await this.hold(reasons[r]!);
    else {
      const text = FATAL_REFUSAL_TEXT[r] ?? 'The signer rejected the transaction during its safety checks.';
      await this.event('error', text + ' Operator review is required.', { state: this.a.state === 'stopping' ? 'stopping' : 'error' });
    }
    return false;
  }
  async okStep(step: WorkerStep, scheduled?: NonNullable<CarryCheckpoint['rebalance']>) {
    const operation = 'lots' in step ? step.kind + ':' + step.lots : step.kind;
    return this.handle(await this.step(step, scheduled), operation);
  }
  spendableQ() {
    // A concurrent owner increase can conceal an executed reduce until its fill is indexed.
    const reserved = this.c.reductions.reduce((sum, r) => r.final ? sum : sum + maxBig(0n, BigInt(r.requested) - maxBig(BigInt(r.observedDelta), BigInt(r.verified ?? 0))), 0n);
    return maxBig(0n, this.ownQ - reserved);
  }
  reanchoring = false;
  async repairMissingStop() {
    if (!this.q || this.foreignOnlyShort || this.stop || this.c.unrecognizedStopSignature) return true;
    const repair = await this.step({ kind: 'place_stop', ...this.stopParams() });
    await this.handle(repair, 'place_stop');
    if (repair.status === 'reconcile_pending' || (repair.status === 'refused' && repair.reason === 'busy')) return false;
    if (this.q && !this.stop) await this.hold(this.c.unrecognizedStopSignature || !this.unexpectedStops ? 'venue_unavailable' : 'foreign_positions');
    return true; // A definite refusal cannot strand a bounded safety reduction.
  }
  async protect() {
    if (this.q === 0n) {
      if (this.a.state === 'stopping') return true; // Stop handles any residual together with its final read.
      if ((this.chain.positions.get(this.m.assetId) ?? 0n) > 0n) return true;
      if (this.ownsSingleStop && this.ownS <= this.dust && this.v?.resting === false) return this.okStep({ kind: 'cancel_stops' });
      return true;
    }
    const indices = [...this.chain.stops].filter(([, id]) => id === this.m.assetId);
    const details = this.chain.stopDetails?.get(indices[0]?.[0] ?? -1);
    if (this.unexpectedStops || !this.stop || indices.length !== 1 || !details?.valid || this.v?.resting !== false) return true;
    if (this.q > this.ownQ && !this.c.increase) return true;
    const trigger = details.triggerTicks * BigInt(this.m.tickSize) * 10n ** BigInt(this.m.baseLotsDecimals);
    // anchor = 2/3 trigger; mark > 1.2 anchor or mark < .8 anchor.
    const up = this.mark * 5n > trigger * 4n && this.spotLots >= this.q;
    const down = this.mark * 15n < trigger * 8n;
    if (!up && !down) return true;
    this.reanchoring = true;
    const cancel = await this.step({ kind: 'cancel_stops' });
    this.reanchoring = false;
    if (cancel.status === 'deferred') return true;
    if (!(await this.handle(cancel, 'cancel_stops'))) return false;
    if (this.q > 0n && !this.stop) return this.repairMissingStop();
    return !this.q;
  }
  async trim(target: bigint, scheduled?: NonNullable<CarryCheckpoint['rebalance']>) {
    const lots = minBig(this.spendableQ(), maxBig(0n, this.ownQ - target));
    if (!lots) { if (this.c.reductions.length) await this.hold('venue_unavailable'); return false; }
    if (!(await this.okStep({ kind: 'reduce_short', lots, slippageBps: 100 }, scheduled))) return false;
    return this.repairMissingStop();
  }
  async unwind() {
    this.c.rebalance = null;
    if (this.ownQ > this.protectedLots && !(await this.trim(this.protectedLots))) return;
    if (this.ownQ <= this.protectedLots && !this.c.increase) {
      const now = this.d.now();
      this.c.unwind = false;
      this.c.failures = [...this.c.failures.filter(t => t > now - DAY), now];
      const n = this.c.failures.length;
      this.c.retryAt = now + HOUR * 2 ** Math.min(n - 1, 2);
      this.c.latched ||= n >= 3;
      if (this.ownQ === 0n && this.ownS <= this.dust && this.c.enteredAtMs !== null) {
        this.c.lastExitAtMs = now; this.c.enteredAtMs = null;
      }
      await this.hold(this.foreignOnlyShort ? 'foreign_positions' : 'swap_unavailable');
    }
  }
  async ready() {
    if (this.blockedSwap) { await this.hold(this.blockedSwap); return false; }
    await this.callSession(true);
    if (this.blockedSwap) { await this.hold(this.blockedSwap); return false; }
    return true;
  }
  async finishExit(stopping: boolean) {
    this.c.rebalance = null;
    this.c.exit ??= stopping ? 'owner_stop' : 'funding_exit';
    await this.save();
    if (this.ownS > this.dust) {
      if (!(await this.ready())) return;
      if (!(await this.okStep({ kind: 'swap', direction: 'sell', amountInAtoms: this.ownS }))) return;
    }
    const target = this.protectedLots;
    if (this.ownQ > target && !(await this.trim(target))) return;
    if (this.c.increase) return this.hold(this.pendingReason());
    if (this.ownQ || this.ownS > this.dust) return;
    let leaveResidual = false;
    if (this.observedFlat && this.ownsSingleStop) {
      if (this.v?.resting !== false) {
        if (!stopping) return this.hold(this.v?.resting ? 'foreign_positions' : 'venue_unavailable');
        leaveResidual = true;
      } else {
        const cancel = await this.step({ kind: 'cancel_stops' });
        if (stopping && cancel.status === 'deferred' && cancel.restingOrdersUnclear) leaveResidual = true;
        else if (!(await this.handle(cancel, 'cancel_stops'))) return;
      }
    }
    let clear = false;
    try { clear = await this.d.executor.reconcile(this.a.agentId); } catch { /* retain Stop intent */ }
    if (!clear) return this.hold('reconcile_pending');
    await this.read();
    if (this.ownQ || this.ownS > this.dust || (this.observedFlat && this.ownsSingleStop && !leaveResidual)) return;
    if (this.c.enteredAtMs !== null) this.c.lastExitAtMs = this.d.now();
    this.c.enteredAtMs = null; this.c.exit = null; this.c.trimSale = false;
    if (stopping) {
      this.c.cleanup = true;
      let message = 'Stopped in USDC.';
      if (this.valuationError) message = 'Owned legs flat. Resting orders unavailable.';
      if (this.unexpectedStops || this.foreign || this.q || this.s > this.dust || this.v?.resting) message = 'Stopped. Foreign exposure remains.';
      if (this.c.ownedStop) {
        if (this.v?.resting) message = 'Owned legs flat. The residual strategy stop and owner resting orders were left in place.';
        else if (leaveResidual || this.valuationError) message = 'Owned legs flat. The residual strategy stop was left in place because resting orders could not be ruled out.';
        else message = 'Owned legs flat. The residual strategy stop was left with the remaining account exposure or conditionals.';
      }
      const stoppedAt = new Date(this.d.now()).toISOString();
      this.c.valuation = !this.c.valuationContaminated && !this.foreign && !this.q && !this.s && this.chain.quoteMicro !== undefined
        ? { accountMicro: String(this.chain.quoteMicro), slot: String(this.chain.slot!), at: stoppedAt, terminal: true } : null;
      // Smart Switch: a switch exit ends the leg only; the agent goes on in USDC (the Phoenix session stays for the next leg).
      if (this.d.regimeLeg && isRegimeSwitchExit(this.a)) {
        this.c.cleanup = false;
        this.c.valuation = null;
        await this.event('regime_switch', 'Arbitrage closed. Waiting in USDC.', { state: 'running', heldReason: null, pausedFrom: null, ...this.finalPatch });
        return;
      }
      await this.event('stopped', message, { state: 'stopped', stoppedAt, heldReason: null, ...this.finalPatch });
      await this.cleanup();
    } else await this.event('exited', 'Carry exit complete.', { state: 'held', heldReason: 'funding_exit' });
  }
  async caps(addQ: bigint, addAtoms: bigint) {
    await this.snapshot();
    const c = this.frame.collateral!;
    const market = this.frame.venueMarket;
    const bufferBps = this.bufferBps();
    const amount = this.a.depositedMicro;
    const managed = minBig(amount, minBig(this.v.equity, this.v.equity - BigInt(this.c.outsideCash)));
    const sized = sizeEntry({ depositMicro: managed, bufferBps, markPrice: this.frame.stats.markPrice,
      baseLotsDecimals: market.baseLotsDecimals, collateralDecimals: c.decimals });
    if (!sized.ok || amount < MIN_AMOUNT_MICRO || amount > MAX_AMOUNT_MICRO || this.ownQ + addQ > sized.plan.shortLots ||
      this.ownS + addAtoms > sized.plan.spotAtoms || this.v.available <= 0n || this.v.equity <= this.v.maintenance) return false;
    const quote = addAtoms * this.mark / 10n ** BigInt(c.decimals);
    if (addAtoms && this.v.buffer - BigInt(this.c.outsideCash) - quote < managed * BigInt(bufferBps) / 10000n) return false;
    const totalLots = this.q + addQ;
    const tier = market.leverageTiers.find(t => BigInt(t.maxSizeBaseLots) >= totalLots);
    if (!tier || !Number.isSafeInteger(tier.maxLeverage) || tier.maxLeverage < 1) return false;
    const denom = 10n ** BigInt(this.m.baseLotsDecimals) * BigInt(tier.maxLeverage);
    const projectedInitial = (totalLots * this.mark + denom - 1n) / denom;
    const haircut = (quote * BigInt(c.marginDiscountBps) + 9999n) / 10000n;
    if (maxBig(0n, projectedInitial - this.v.initial) + haircut > this.v.available) return false;
    const total = await this.d.store.activeDepositsMicro(this.a.market, new Date(this.d.now() - 600_000).toISOString());
    const room = { venueMarket: market, collateral: c, traderSpotAtoms: this.s };
    if (addAtoms > 0n && addQ > 0n && addQ > increaseRoomLots(room)) return false;
    return !checkCaps({ market: this.a.market, ...room, platformUsedMicro: total - amount,
      plan: { ...sized.plan, depositMicro: amount, shortLots: addQ, spotAtoms: addAtoms } }).length;
  }
  bufferBps() {
    const p = presetsForMarket(this.a.market).find(preset => preset.id === this.a.preset);
    if (!p || (this.a.params.bufferBps !== undefined && this.a.params.bufferBps !== p.bufferBps)) throw new Error('invalid preset');
    return p.bufferBps;
  }
  async resumeForRisk() {
    if (this.d.killSwitch()) { await this.hold('kill_switch'); return false; }
    if (this.c.latched || this.c.retryAt > this.d.now()) { await this.hold('swap_unavailable'); return false; }
    if (this.a.state === 'held') await this.save({ state: 'running', heldReason: null });
    return this.a.state === 'running';
  }
  async addShort(lots: bigint, paired: boolean, scheduled?: NonNullable<CarryCheckpoint['rebalance']>) {
    if (this.unexpectedStops || (this.q > 0n && !this.stop)) return this.hold('foreign_positions');
    const atoms = paired ? lots * this.atomLot : 0n;
    if (this.c.reductions.length) return this.hold('venue_unavailable');
    const since = new Date(this.d.now() - DAY).toISOString();
    const [mine, total] = await Promise.all([this.d.journal.feeSpentLamports(this.a.agentId, since), this.d.journal.feeSpentLamports(null, since)]);
    if (mine >= 50_000_000n || total >= 500_000_000n) return this.hold('fee_budget_exhausted');
    if (this.c.latched || this.c.retryAt > this.d.now()) return this.hold('swap_unavailable');
    if (this.blockedSwap) return this.hold(this.blockedSwap);
    if (!(await this.caps(lots, atoms))) return this.hold('cap_reached');
    if (paired) {
      if (!(await this.ready())) return;
      const estimate = lots * this.mark / 10n ** BigInt(this.m.baseLotsDecimals);
      if (!estimate || !this.d.simulateBuy || !(await this.d.simulateBuy(this.a, estimate))) return this.hold('swap_unavailable');
    }
    if (!(await this.caps(lots, atoms))) return this.hold('cap_reached');
    if (!(await this.resumeForRisk())) return;
    const before = this.ownQ;
    const step: WorkerStep = this.q === 0n ? { kind: 'open_short', lots, slippageBps: 100, ...this.stopParams() } :
      { kind: 'increase_short', lots, slippageBps: 100 };
    this.c.unwind = paired;
    const out = await this.step(step, scheduled);
    if (out.status !== 'confirmed') {
      if (out.status !== 'reconcile_pending' && !(out.status === 'refused' && out.reason === 'busy')) this.c.unwind = false;
      await this.handle(out, step.kind); await this.save(); return;
    }
    await this.claims();
    if (this.c.increase) return this.hold(this.pendingReason());
    if (!paired || this.ownQ <= before) {
      this.c.unwind = false;
      if (this.ownQ <= before) this.c.rebalance = null;
      if (!this.q && this.ownS <= this.dust && this.ownsSingleStop) await this.okStep({ kind: 'cancel_stops' });
      await this.save();
      return;
    }
    if (this.foreign || this.q > this.ownQ || this.s > this.ownS) {
      await this.unwind();
      await this.hold('foreign_positions');
      return;
    }
    const missing = maxBig(0n, this.ownQ - this.spotLots);
    if (!missing || !this.stop || this.d.killSwitch() || !(await this.caps(0n, missing * this.atomLot))) return this.unwind();
    const quote = missing * this.mark / 10n ** BigInt(this.m.baseLotsDecimals);
    if (!quote) return this.unwind();
    const buy = await this.step({ kind: 'swap', direction: 'buy', amountInAtoms: quote });
    if (buy.status === 'confirmed') { await this.save(); return; }
    if (buy.status === 'reconcile_pending' || (buy.status === 'refused' && buy.reason === 'busy')) {
      await this.handle(buy, 'swap'); return;
    }
    await this.read();
    await this.unwind();
    if (buy.status === 'refused' && buy.reason.startsWith('sign_') && buy.reason !== 'sign_swap_disabled') await this.handle(buy, 'swap');
  }
  // ---------- Owner-signed swaps (docs/specs/owner-swaps.md v0.5 section 4) ----------

  async actOwner(record: CarrySwapState) {
    // A record of another generation is never acted on (a late receipt never restarts a stopped generation).
    if (record.generation !== this.a.generation) return;
    const now = this.d.now();
    // An open swap operation means a spot change may be the owner's swap, not yet reconciled: do not lower the owned
    // amount from that read (Fable audit L1).
    const swapOpen = await this.d.store.hasOpenSwapOperation(this.a.agentId);
    let s = swapOpen ? record : clampToSpot(record, this.s, now);
    if (s !== record) await this.save({ carrySwap: s });
    this.c.ownS = s.remainingOwnedAtoms;
    if (this.foreign) {
      if (s.phase === 'hedging') await this.ownerHedgeAlert(s, maxBig(0n, hedgeTargetLots(s, this.s, this.atomLot) - this.ownQ));
      return this.hold('foreign_positions');
    }
    switch (s.phase) {
      case 'awaiting_swap_in': return this.ownerAwaitingSwapIn(s);
      case 'hedging': return this.ownerHedging(s);
      case 'hedged': return this.ownerHedged(s);
      case 'awaiting_swap_out': return this.ownerAwaitingSwapOut(s);
      case 'closing': return this.ownerClosing(s);
      case 'done': return;
    }
  }
  async ownerAwaitingSwapIn(s: CarrySwapState) {
    if (this.q > 0n) return this.hold('foreign_positions');
    const done: CarrySwapState = { ...s, phase: 'done', updatedAt: new Date(this.d.now()).toISOString() };
    if (this.a.state === 'stopping') {
      // Stop before any swap: the agent owns nothing (Stop is refused while a swap operation is open, so any spot
      // here is foreign).
      this.c.cleanup = true;
      await this.event('stopped', this.s > 0n
        ? 'Stopped before the swap. Your account holds spot collateral the agent did not buy: sell it on phoenix.trade, then withdraw.'
        : 'Stopped before the swap. Your USDC stays in your Phoenix account: withdraw it.',
        { state: 'stopped', stoppedAt: new Date(this.d.now()).toISOString(), heldReason: null, carrySwap: done });
      return this.cleanup();
    }
    if (swapInOpen(s, this.d.now())) {
      // A transient hold from an earlier tick must not lock the owner out of the swap in (Fable re-check N1).
      if (this.a.state === 'held' && (this.a.heldReason === 'venue_unavailable' || this.a.heldReason === 'reconcile_pending')) await this.save({ heldReason: 'swap_in_pending' });
      return;
    }
    // Section 4.5: the deadline passed. Stop only once no swap operation is open, under the agent row lock.
    if (this.a.state !== 'held' && this.a.state !== 'paused') return;
    // Smart Switch: an unsigned swap ends the leg only; the agent waits in USDC and offers again later.
    if (this.d.regimeLeg) {
      try {
        const next = await this.d.store.updateAgentUnlessSwapOpen(this.a.agentId,
          // Paused: Resume must return to running in USDC, not to the swap-in hold the Pause recorded.
          this.a.state === 'paused' ? { state: 'paused', heldReason: null, carrySwap: done, pausedFrom: { state: 'running', reason: null } }
            : { state: 'running', heldReason: null, carrySwap: done }, this.a.state);
        if (next) await this.d.store.appendActivity({ agentId: this.a.agentId, t: next.updatedAt, kind: 'regime_switch',
          text: 'The swap was not signed in time. Waiting in USDC.', signature: null, receipt: 'swap-in-timeout:' + s.generation + ':' + s.swapInDeadline });
      } catch (err) {
        if (err instanceof SwapInFlightError) return; // a released swap may still land: wait for it
        throw err;
      }
      return;
    }
    this.c.cleanup = true;
    await this.save();
    try {
      const next = await this.d.store.updateAgentUnlessSwapOpen(this.a.agentId,
        { state: 'stopped', stoppedAt: new Date(this.d.now()).toISOString(), heldReason: null, carrySwap: done }, this.a.state);
      if (next) await this.d.store.appendActivity({ agentId: this.a.agentId, t: next.updatedAt, kind: 'stopped',
        text: 'The swap was not signed in time. The agent stopped; your USDC stays in your Phoenix account.', signature: null, receipt: 'swap-in-timeout:' + s.generation });
    } catch (err) {
      if (err instanceof SwapInFlightError) return; // a released swap may still land: wait for it
      throw err;
    }
  }
  /** Largest part of the residual the hard limits allow: open interest, the leverage tier, margin (no entry-plan cap). */
  async hedgeLots(residual: bigint): Promise<bigint> {
    if (residual <= 0n || this.valuationError || !this.v) return 0n;
    await this.snapshot();
    const market = this.frame.venueMarket;
    if (market.status !== 'active' || market.isolatedOnly || market.openInterestLots === null) return 0n;
    const oiRoom = maxBig(0n, market.openInterestCapLots - market.openInterestLots);
    const fits = (add: bigint) => {
      if (add <= 0n || add > oiRoom) return false;
      const totalLots = this.q + add;
      const tier = market.leverageTiers.find(t => BigInt(t.maxSizeBaseLots) >= totalLots);
      if (!tier || !Number.isSafeInteger(tier.maxLeverage) || tier.maxLeverage < 1) return false;
      const denom = 10n ** BigInt(this.m.baseLotsDecimals) * BigInt(tier.maxLeverage);
      const projectedInitial = (totalLots * this.mark + denom - 1n) / denom;
      return this.v.equity > this.v.maintenance && maxBig(0n, projectedInitial - this.v.initial) <= this.v.available;
    };
    let lo = 0n;
    let hi = residual;
    while (lo < hi) {
      const mid = (lo + hi + 1n) / 2n;
      if (fits(mid)) lo = mid; else hi = mid - 1n;
    }
    return lo;
  }
  async ownerHedgeAlert(s: CarrySwapState, residual: bigint) {
    const since = hedgeIncompleteSince(s, residual, this.d.now());
    if (since === s.hedgeIncompleteSince) return;
    await this.save({ carrySwap: { ...s, hedgeIncompleteSince: since, updatedAt: new Date(this.d.now()).toISOString() } });
    if (since !== null) {
      this.d.log?.('error', 'carry_hedge_incomplete', { agentId: this.a.agentId, residualLots: String(residual), landedAt: s.landedAt });
      await this.event('error', `The hedge is not complete yet: ${residual} lots still to short. The agent keeps trying.`, {}, null, 'hedge-incomplete:' + s.receiptSignature);
    }
  }
  async ownerHedging(record: CarrySwapState) {
    if (this.a.state === 'stopping') return this.ownerStop(record);
    const target = hedgeTargetLots(record, this.s, this.atomLot);
    let residual = maxBig(0n, target - this.ownQ);
    // The alert first, whatever happens next this tick (held, foreign, deferred; Fable audit M3).
    await this.ownerHedgeAlert(record, residual);
    let s = this.ownerSwap ?? record;
    // A transient hold set earlier this tick (reconcile, venue) must not stall the hedge: the signer needs running.
    const transient = this.a.heldReason === 'venue_unavailable' || this.a.heldReason === 'reconcile_pending' || (this.a.heldReason === 'kill_switch' && !this.d.killSwitch()) ||
      (this.a.heldReason === 'foreign_spot' && this.s <= this.ownS + BigInt(s.unattributedAtoms));
    if (this.a.state === 'held' && transient && !this.c.unrecognizedStopSignature) await this.save({ state: 'running', heldReason: null });
    if (this.a.state !== 'running') return;
    if (this.c.increase) return; // a fill being verified
    // Spot above the owned amount (the owner added some): the step would defer silently; hold visibly instead.
    if (this.s > this.ownS + BigInt(s.unattributedAtoms)) return this.hold('foreign_spot');
    if (residual === 0n) {
      if (this.q > 0n && !this.stop) return; // the stop repair runs first
      const now = this.d.now();
      this.c.enteredAtMs ??= now;
      this.c.lastEvaluableAtMs ??= now;
      await this.event('opened', `Hedged: short ${this.ownQ} lots against the spot collateral you bought.`,
        { carrySwap: { ...s, phase: 'hedged', hedgeIncompleteSince: null, updatedAt: new Date(now).toISOString() } }, null, 'hedged:' + s.receiptSignature);
      return;
    }
    if (this.unexpectedStops || (this.q > 0n && !this.stop) || this.q > this.ownQ || this.d.killSwitch()) return;
    const lots = await this.hedgeLots(residual);
    if (lots > 0n) {
      const step: WorkerStep = this.q === 0n ? { kind: 'open_short', lots, slippageBps: 100, ...this.stopParams() } : { kind: 'increase_short', lots, slippageBps: 100 };
      const out = await this.step(step);
      if (out.status === 'confirmed') {
        await this.claims();
        residual = maxBig(0n, target - this.ownQ);
      } else await this.handle(out, step.kind);
    }
    s = this.ownerSwap ?? s;
    if (s.phase === 'hedging') await this.ownerHedgeAlert(s, residual);
  }
  async ownerHedged(s: CarrySwapState) {
    if (this.a.state === 'stopping') return this.ownerStop(s);
    if (!(await this.protect())) return;
    // Section 4.3 delta rule: after a verified drop in spot, trim the short to match.
    const larger = maxBig(this.ownQ, this.spotLots);
    const excess = this.ownQ - this.spotLots;
    const breach = excess > 0n && excess * 10_000n > larger * 300n;
    if (excess > 0n && (this.c.autoSaleDetected || breach)) {
      const target = this.protectedLots;
      if (this.ownQ > target && !(await this.trim(target))) return;
      if (this.ownQ > target) return;
    }
    // The short below the spot (its stop fired, or Phoenix reduced it): never re-hedged automatically; the owner is
    // told to Stop (Fable audit M1; re-hedging is the operator's product decision).
    if (this.ownQ < this.spotLots && !this.c.increase) {
      if (this.a.heldReason !== 'hedge_lost') this.d.log?.('error', 'carry_hedge_lost', { agentId: this.a.agentId, shortLots: String(this.ownQ), spotLots: String(this.spotLots) });
      return this.hold('hedge_lost');
    }
    if (this.a.state === 'paused' || this.a.state === 'error') { await this.save(); return; }
    if (this.unexpectedStops || this.q > this.ownQ) return this.hold('foreign_positions');
    if (this.valuationError) throw this.valuationError;
    if (this.v.resting) return this.hold('foreign_positions');
    const now = this.d.now();
    this.c.enteredAtMs ??= now;
    this.c.lastEvaluableAtMs ??= now;
    const history = await bounded(this.d.marketData.fundingHistory(this.a.market, 'phoenix', now - 168 * HOUR, now)).catch(() => []);
    const funding = decideFunding(history, now, { inTrade: true, enteredAtMs: this.c.enteredAtMs, lastEvaluableAtMs: this.c.lastEvaluableAtMs },
      BACKTEST_RULES, Number(this.frame.stats.fundingApr));
    if (funding.evaluable) this.c.lastEvaluableAtMs = now;
    const exitNow = funding.decision.action === 'exit' || funding.decision.action === 'exit_now';
    if (exitNow) this.c.exit ??= funding.decision.reason;
    if (this.v.equity <= BigInt(this.c.outsideCash) || this.v.equity <= 0n) this.c.exit ??= 'equity_depleted';
    // Ruling 4: the agent cannot exit (that needs a swap); it keeps the hedge and asks the owner to press Stop.
    if (this.a.state === 'held' && this.a.heldReason === 'exit_needs_owner') {
      // Cleared only by the in-trade rules on fresh data, never after an equity exit.
      if (!exitNow && funding.evaluable && this.c.exit !== 'equity_depleted') {
        this.c.exit = null;
        await this.event('resumed', 'Funding meets the rules again. The agent keeps the position.', { state: 'running', heldReason: null });
      } else await this.save();
      return;
    }
    if (this.c.exit) return this.hold('exit_needs_owner');
    if (this.a.state === 'held' && (this.a.heldReason === 'venue_unavailable' || this.a.heldReason === 'reconcile_pending' || this.a.heldReason === 'funding_exit' ||
      this.a.heldReason === 'hedge_lost')) {
      await this.save({ state: 'running', heldReason: null });
      return;
    }
    await this.save();
  }
  /** Section 4.4: Stop accepted. With spot held, wait for the owner's sale; without, close at once. */
  async ownerStop(s: CarrySwapState) {
    const next = afterStop(s, this.s, this.d.now());
    if (next.phase === 'awaiting_swap_out') {
      await this.save({ carrySwap: next });
      return this.hold('swap_out_pending');
    }
    await this.save({ carrySwap: next, heldReason: null });
    return this.ownerClosing(next);
  }
  async ownerAwaitingSwapOut(s: CarrySwapState) {
    if (this.a.state !== 'stopping') return;
    // An open swap out means a drop in spot may be the owner's sale: wait for its reconciliation.
    if (await this.d.store.hasOpenSwapOperation(this.a.agentId)) return;
    if (this.s === 0n) {
      const closing: CarrySwapState = { ...s, phase: 'closing', updatedAt: new Date(this.d.now()).toISOString() };
      await this.save({ carrySwap: closing, heldReason: null });
      return this.ownerClosing(closing);
    }
    if (!(await this.protect())) return;
    if (this.ownQ > this.protectedLots && !(await this.trim(this.protectedLots))) return;
    const reason: HeldReason = BigInt(s.remainingOwnedAtoms) === 0n ? 'foreign_spot' : this.a.heldReason === 'spot_residual' ? 'spot_residual' : 'swap_out_pending';
    if (this.a.heldReason !== reason) await this.hold(reason);
    else await this.save();
  }
  async ownerClosing(s: CarrySwapState) {
    if (this.a.state !== 'stopping') return;
    this.c.ownS = '0'; // closing: the owned spot is gone; anything that appears now is foreign
    this.finalPatch = { carrySwap: { ...s, phase: 'done', updatedAt: new Date(this.d.now()).toISOString() } };
    return this.finishExit(true);
  }

  async act() {
    if (!(await this.protect())) return;
    if (this.c.unwind && !this.c.increase) return this.unwind();
    if (this.resumedRepairOnly && !this.c.increase) return;
    const larger = maxBig(this.ownQ, this.spotLots);
    const excess = this.ownQ - this.spotLots;
    const breach = excess > 0n && excess * 10_000n > larger * 300n;
    if (excess > 0n && (this.c.autoSaleDetected || breach || this.c.trimSale)) {
      const target = this.protectedLots;
      if (this.ownQ > target && !(await this.trim(target))) {
        if (this.c.increase) await this.hold(this.pendingReason());
        return;
      }
      if (this.ownQ > target) return;
    }
    this.c.trimSale = false;
    if (this.c.increase && this.a.state !== 'stopping') return this.hold(this.pendingReason());
    if (this.a.state === 'stopping') {
      if (this.ownS > this.dust && this.blockedSwap) return this.hold(this.c.increase ? this.pendingReason() : this.blockedSwap);
      return this.finishExit(true);
    }
    if (this.foreignOnlyShort) return this.hold('foreign_positions');
    if (this.c.unrecognizedStopSignature) return this.hold('venue_unavailable');
    if (this.foreign || this.q > this.ownQ || this.s > this.ownS) return this.hold('foreign_positions');
    if (this.a.state === 'paused' || this.a.state === 'error') {
      if (this.unexpectedStops) await this.hold('foreign_positions');
      else if (this.blockedSwap) await this.hold(this.blockedSwap);
      else await this.save({ heldReason: null });
      return;
    }
    if (this.valuationError) throw this.valuationError;
    if (this.v.resting) return this.hold('foreign_positions');
    const now = this.d.now();
    const inTrade = this.ownQ > 0n || this.ownS > this.dust;
    if (!inTrade && this.c.enteredAtMs !== null) {
      this.c.lastExitAtMs = now; this.c.enteredAtMs = null;
    }
    if (inTrade && (this.c.enteredAtMs === null || this.c.lastEvaluableAtMs === null)) return this.hold('venue_unavailable');
    const history = await bounded(this.d.marketData.fundingHistory(this.a.market, 'phoenix', now - 168 * HOUR, now)).catch(() => []);
    const funding = decideFunding(history, now, inTrade ? { inTrade: true, enteredAtMs: this.c.enteredAtMs!, lastEvaluableAtMs: this.c.lastEvaluableAtMs! } :
      { inTrade: false, lastExitAtMs: this.c.lastExitAtMs }, BACKTEST_RULES, Number(this.frame.stats.fundingApr));
    if (inTrade && funding.evaluable) this.c.lastEvaluableAtMs = now;
    if (funding.decision.action === 'exit' || funding.decision.action === 'exit_now') this.c.exit ??= funding.decision.reason;
    if (inTrade && (this.v.equity <= BigInt(this.c.outsideCash) || this.v.equity <= 0n)) this.c.exit ??= 'equity_depleted';
    if (this.c.exit) return this.finishExit(false);
    if (this.d.killSwitch()) return this.hold('kill_switch');
    if (funding.decision.action === 'enter' && !this.blockedSwap) {
      const sized = sizeEntry({ depositMicro: minBig(this.a.depositedMicro, this.v.equity - BigInt(this.c.outsideCash)), bufferBps: this.bufferBps(),
        markPrice: this.frame.stats.markPrice, baseLotsDecimals: this.m.baseLotsDecimals, collateralDecimals: this.frame.collateral!.decimals });
      if (!sized.ok) return this.hold('cap_reached');
      return this.addShort(sized.plan.shortLots, true);
    }
    if (inTrade && !this.blockedSwap) {
      this.c.nonUrgent = this.c.nonUrgent.filter(t => t > now - DAY);
      const e = decideRebalance({ inTrade, spotAtoms: this.ownS, shortLots: this.ownQ, priceMicro: this.mark,
        bufferMicro: this.v.buffer, allocationMicro: this.a.depositedMicro, agentEquityMicro: this.v.equity - BigInt(this.c.outsideCash),
        bufferBps: this.bufferBps(), baseLotsDecimals: this.m.baseLotsDecimals, collateralDecimals: this.frame.collateral!.decimals,
        increaseRoomLots: increaseRoomLots({ venueMarket: this.frame.venueMarket, collateral: this.frame.collateral, traderSpotAtoms: this.s }),
        autoSaleDetected: this.c.autoSaleDetected === true }, { lastBandCheckAtMs: this.c.lastBandCheckAtMs, lastRebalanceAtMs: this.c.lastRebalanceAtMs,
        nonUrgentLast24h: this.c.nonUrgent.length }, now, BACKTEST_REBALANCE);
      if (e.bandChecked) this.c.lastBandCheckAtMs = now;
      const d = e.decision;
      if (d.action === 'exit') { this.c.exit = d.reason; return this.finishExit(false); }
      if (d.action === 'realign_short') {
        if (d.targetShortLots > this.ownQ) {
          return this.addShort(d.targetShortLots - this.ownQ, false, { completesOn: 'align', urgent: d.urgent });
        }
        await this.trim(d.targetShortLots, { completesOn: 'trim', urgent: d.urgent });
        return;
      }
      if (d.action === 'rebalance') {
        if (d.direction === 'increase') {
          return this.addShort(d.shortLots, true, { completesOn: 'buy', urgent: d.urgent });
        }
        if (!(await this.ready())) return;
        if (!(await this.okStep({ kind: 'swap', direction: 'sell', amountInAtoms: minBig(this.ownS, d.spotLots * this.atomLot) }, { completesOn: 'trim', urgent: d.urgent }))) return;
        if (this.ownQ > this.protectedLots && !(await this.trim(this.protectedLots))) return;
        await this.save(); return;
      }
    }
    if (this.unexpectedStops) return this.hold('foreign_positions');
    if (this.blockedSwap) return this.hold(this.blockedSwap);
    if (this.c.latched) return this.hold('swap_unavailable');
    if (!inTrade) return this.hold('funding_exit');
    await this.save({ state: 'running', heldReason: null });
  }
}
