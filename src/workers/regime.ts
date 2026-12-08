// Smart Switch worker core (docs/specs/regime-switch-worker.md section 5). One agent: reads its row, runs the active
// grid leg, evaluates the regime at most once a minute, and starts or ends legs. Everything that touches the chain or
// signs is behind `RegimeDeps` (the grid leg is the Grid runtime with its own signer checks); this module only decides.
// Stage 1: grid and USDC; an Arbitrage target waits in USDC ("Arbitrage leg not active yet").
import { parseScaled } from '../lib/decimal.ts';
import type { AgentRecord } from '../store/types.ts';
import type { GridPhase } from '../strategies/grid/engine.ts';
import { checkGridCaps } from '../strategies/grid/caps.ts';
import { lotsToQty } from '../strategies/grid/plan.ts';
import type { VenueMarket } from '../venue/phoenix/types.ts';
import type { CandleBar, FundingPoint } from '../venue/phoenix/types.ts';
import { decideFunding, type CarryPhase } from '../strategies/neutral-carry/funding-rules.ts';
import type { Mode } from '../strategies/regime/classifier.ts';
import { BUCKET_MS, HOUR_MS, REGIME_RULES } from '../strategies/regime/config.ts';
import { carryEntryAllowed, decideRegime } from '../strategies/regime/decide.ts';
import { legGrid, legGridFailureText } from '../strategies/regime/leg-grid.ts';
import { regimeNow } from '../strategies/regime/snapshot.ts';
import { resolveProposal, type DecisionSource, type SourceContext } from '../strategies/regime/source.ts';
import type { RegimeLegRecord, RegimeWorkerState } from '../strategies/regime/state.ts';
import type { RegimeStateStore } from '../store/regime-state.ts';

export const EVALUATE_EVERY_MS = 60_000;
/** A Phoenix mark older than this, or this far from the oracle, never sizes a leg (Grid's own limits). */
export const LEG_MARK_MAX_AGE_MS = 60_000;
export const LEG_MAX_ORACLE_DEVIATION_BPS = 200n;

export interface MarketInputs {
  readonly candles: readonly CandleBar[];
  readonly funding: readonly FundingPoint[];
  readonly liveApr: number | null;
  readonly markPrice: string;
  readonly oraclePrice: string;
  readonly asOfMs: number;
  readonly venueMarket: VenueMarket;
}

export interface AccountRead {
  readonly observedSlot: bigint;
  /** Any position, live order, stop or conditional order in the main account (the agent is flat here). */
  readonly exposure: boolean;
  readonly equityMicro: bigint | null;
}

/** The active grid leg (the Grid runtime of scripts/lib/grid-worker.ts). */
export interface LegHandle {
  phase(): GridPhase;
  stopReason(): string | null;
  request(): 'none' | 'pause' | 'resume' | 'stop' | 'clear_hold';
  ask(r: 'pause' | 'resume' | 'stop'): void;
  finished(): boolean;
  halted(): boolean;
  observedSlot(): bigint;
  tick(): Promise<void>;
  /** Waits for an open send to settle (detach, exit). Sends nothing. */
  settle(): Promise<void>;
  close(): Promise<void>;
}

export interface RegimeDeps {
  readonly agentId: string;
  readonly market: AgentRecord['market'];
  readonly depositedMicro: bigint;
  readonly source: DecisionSource;
  readonly store: RegimeStateStore;
  now(): number;
  log(line: string): void;
  killSwitch(): boolean;
  readRow(): Promise<AgentRecord | null>;
  /** The row the leg's signer and executor see (null blocks new risk). */
  setDurable(row: AgentRecord | null): void;
  inputs(nowMs: number): Promise<MarketInputs>;
  account(): Promise<AccountRead>;
  /** Allocations of other active agents in the market (Grid's cap). */
  usage(): Promise<bigint>;
  /** Opens (or resumes) the leg's Grid runtime. Throws when the runtime refuses; `hasLedger` then says whether it saved. */
  openLeg(leg: RegimeLegRecord): Promise<LegHandle>;
  hasLedger(leg: RegimeLegRecord): Promise<boolean>;
  /** The finalized flat check, then stopped (true) or stopping with reconcile_pending (false). */
  finishStop(floorSlot: bigint): Promise<boolean>;
  activity(text: string, receipt: string): Promise<void>;
  /**
   * Stage 2: offers the Arbitrage leg. Compare-and-set from the row read: `held/swap_in_pending` with a fresh swap record
   * and a fresh carry checkpoint, so the owner can sign the swap in (the web opens it). False when the row moved.
   */
  enterCarry(row: AgentRecord): Promise<boolean>;
  /** Stage 2: leaves the Arbitrage leg through Neutral Carry's Stop path, with the switch marker (CAS). False when the row moved. */
  exitCarry(row: AgentRecord): Promise<boolean>;
  /** Stage 2: opens (or resumes) the in-process Neutral Carry worker in leg mode. */
  openCarry(): Promise<CarryHandle>;
}

/** The Arbitrage leg's worker (Neutral Carry's live worker with `regimeLeg`). */
export interface CarryHandle {
  tick(): Promise<void>;
  close(): Promise<void>;
}

const iso = (ms: number) => new Date(ms).toISOString();
const MODE_TEXT: Record<Mode, string> = { grid: 'Grid', carry: 'Arbitrage', flat: 'USDC' };

/** The mark is fresh and near the oracle (as Grid requires before it sizes). */
export function markUsable(i: Pick<MarketInputs, 'markPrice' | 'oraclePrice' | 'asOfMs'>, nowMs: number): boolean {
  const age = nowMs - i.asOfMs;
  if (!Number.isFinite(age) || age > LEG_MARK_MAX_AGE_MS || age < -5_000) return false;
  const m = parseScaled(i.markPrice, 8);
  const o = parseScaled(i.oraclePrice, 8);
  if (m === null || o === null || m <= 0n || o <= 0n) return false;
  return ((m > o ? m - o : o - m) * 10_000n) / o <= LEG_MAX_ORACLE_DEVIATION_BPS;
}

export function createRegimeAgent(d: RegimeDeps, initial: RegimeWorkerState) {
  let s = initial;
  let leg: LegHandle | null = null;
  let carry: CarryHandle | null = null;
  let lastEvalMs = 0;
  let lastFinishMs = 0;
  let pendingTarget: Mode | null = null;

  const save = async (next: RegimeWorkerState) => {
    s = { ...next, updatedAt: iso(d.now()) };
    await d.store.save(s);
  };

  const nextCheck = (mode: Mode, nowMs: number) => {
    const step = mode === 'flat' ? HOUR_MS : BUCKET_MS;
    return iso(Math.floor(nowMs / step) * step + step + REGIME_RULES.settleMs);
  };

  async function closeLeg(reasonStop: boolean, ownerStop: boolean) {
    const done = leg;
    leg = null;
    await done?.close().catch(() => undefined);
    const now = d.now();
    const from = s.leg;
    const to: Mode = pendingTarget ?? 'flat';
    pendingTarget = null;
    await save({ ...s, mode: 'flat', leg: null, legPhase: 'idle', lastGridStopMs: reasonStop ? now : s.lastGridStopMs,
      lastSwitch: { at: iso(now), from: 'grid', to: 'flat', price: null }, nextCheckAt: nextCheck('flat', now) });
    const text = ownerStop ? 'Grid closed for Stop.' : reasonStop ? 'Grid stopped out. Waiting in USDC.'
      : to === 'carry' ? 'Grid closed. Arbitrage leg not active yet: waiting in USDC.' : 'Grid closed. Waiting in USDC.';
    await d.activity(text, 'regime-leg' + (from?.no ?? 0) + '-closed');
  }

  async function startLeg(gridAtr: number | null, inp: MarketInputs, acct: AccountRead, why: string): Promise<string | null> {
    if (gridAtr === null) return 'No usable ATR yet.';
    const now = d.now();
    if (!markUsable(inp, now)) return 'Phoenix price is stale. Retrying.';
    if (acct.exposure) return 'The account holds something the agent did not open.';
    const equity = acct.equityMicro;
    if (equity === null) return 'Account equity unknown. Retrying.';
    const amount = equity < d.depositedMicro ? equity : d.depositedMicro;
    const vm = inp.venueMarket;
    if (vm.tickSize === undefined) return 'Market facts unavailable. Retrying.';
    const built = legGrid({ market: d.market, tickSize: vm.tickSize, baseLotsDecimals: vm.baseLotsDecimals, gridAtr, markPrice: inp.markPrice, amountMicro: amount });
    if (!built.ok) return legGridFailureText(built.reason);
    const issues = checkGridCaps({ market: d.market, plan: built.leg.plan, venueMarket: vm, platformUsedMicro: await d.usage() });
    if (issues.length > 0) return issues[0]!.message;
    const no = s.legNo + 1;
    const plan = JSON.parse(JSON.stringify(built.leg.plan, (_k, v: unknown) => typeof v === 'bigint' ? v.toString() : v)) as Record<string, unknown>;
    const record: RegimeLegRecord = { no, startSlot: acct.observedSlot.toString(), draft: built.leg.draft, plan, startedAt: iso(now), exitFor: null };
    // Persist the leg before its runtime opens: a restart resumes this exact leg.
    await save({ ...s, mode: 'grid', legNo: no, legPhase: 'starting', leg: record, lastSwitch: { at: iso(now), from: 'flat', to: 'grid', price: inp.markPrice } });
    try {
      leg = await d.openLeg(record);
    } catch (error) {
      if (await d.hasLedger(record).catch(() => true)) {
        d.log('WATCHDOG: the grid leg ' + no + ' saved a ledger but did not open. It is retried on the next tick.');
        return null;
      }
      await save({ ...s, mode: 'flat', leg: null, legPhase: 'idle' });
      return 'Grid could not start: ' + (error instanceof Error ? error.message : 'refused');
    }
    await save({ ...s, legPhase: 'running', nextCheckAt: nextCheck('grid', now) });
    const p = built.leg.plan;
    await d.activity(`Grid started: ${record.draft.range.lowerPrice} to ${record.draft.range.upperPrice}, ${p.gridCount} grids of ${lotsToQty(p, p.lotsPerLevel)} ${d.market}. ${why}`,
      'regime-leg' + no + '-start');
    return null;
  }

  async function evaluate(row: AgentRecord) {
    const now = d.now();
    lastEvalMs = now;
    let inp: MarketInputs;
    try { inp = await d.inputs(now); } catch {
      await save({ ...s, lastDecision: { at: iso(now), regime: s.lastDecision?.regime ?? null, adx: s.lastDecision?.adx ?? null, atr: s.lastDecision?.atr ?? null,
        fundingApr7d: s.lastDecision?.fundingApr7d ?? null, target: null, reason: 'Phoenix data unavailable. Retrying.', source: d.source.id } });
      return;
    }
    const acct = s.mode === 'flat' ? await d.account() : null;
    const paused = row.state === 'paused';
    const killSwitch = d.killSwitch();
    const cl = s.carryLeg ?? null;
    const inCarry = s.mode === 'carry' && cl !== null && cl.enteredAtMs !== null;
    const phase: CarryPhase = inCarry
      ? { inTrade: true, enteredAtMs: cl.enteredAtMs!, lastEvaluableAtMs: cl.lastEvaluableAtMs ?? cl.enteredAtMs! }
      : { inTrade: false, lastExitAtMs: null };
    const decision = decideRegime({ nowMs: now, candles: inp.candles, interval: '1h', mode: s.mode, phase, funding: inp.funding,
      liveApr: inp.liveApr, hour: { endMs: Math.floor(now / HOUR_MS) * HOUR_MS }, lastProcessedBucketEndMs: s.lastProcessedBucketEndMs,
      lastGridStopMs: s.lastGridStopMs, paused, killSwitch, foreignPositionsOrOrders: acct?.exposure ?? false, startInProgress: false, engineExit: null });
    const snap = regimeNow(inp.candles, inp.funding, now, inp.liveApr);
    const funding = decideFunding(inp.funding, now, phase, REGIME_RULES.funding, inp.liveApr);
    const latestHour = Math.floor(now / HOUR_MS) * HOUR_MS;
    const gridAtr = decision.kind === 'decision' ? decision.gridAtr ?? snap.gridAtr : snap.gridAtr;
    const fundingExit = funding.decision.action === 'exit' || funding.decision.action === 'exit_now';
    const ctx: SourceContext = { mode: s.mode, decision, carryOk: carryEntryAllowed(funding, inp.liveApr),
      carryHeld: phase.inTrade && now - phase.enteredAtMs >= REGIME_RULES.funding.minHoldHours * HOUR_MS, carryExitDue: inCarry && fundingExit,
      gridStartOk: gridAtr !== null && (s.lastGridStopMs === null || latestHour > s.lastGridStopMs), paused, killSwitch };
    const proposal = await d.source.propose(ctx);
    const r = resolveProposal(d.source.id, ctx, proposal);
    let reason = r.target === null ? holdText(r.reason, snap.reason) : snap.reason;
    const bucket = decision.lastProcessedBucketEndMs ?? Math.floor(now / BUCKET_MS) * BUCKET_MS;
    s = { ...s, lastProcessedBucketEndMs: decision.lastProcessedBucketEndMs, nextCheckAt: nextCheck(s.mode, now),
      ...(inCarry && funding.evaluable ? { carryLeg: { ...cl!, lastEvaluableAtMs: now } } : {}) };
    if (r.steps.includes('cancel_grid_orders') && s.mode === 'grid' && s.leg) {
      pendingTarget = r.target;
      await save({ ...s, legPhase: 'exiting', leg: { ...s.leg, exitFor: 'switch' } });
      if (leg && leg.request() !== 'stop') leg.ask('stop');
      await d.activity(`Switching to ${MODE_TEXT[r.target ?? 'flat']}: ${snap.reason} Closing the grid.`, 'regime-leg' + s.leg!.no + '-exit');
    } else if (r.steps.includes('start_grid') && s.mode === 'flat' && acct) {
      const refused = await startLeg(gridAtr, inp, acct, snap.reason);
      if (refused) reason = refused;
    } else if (r.steps.includes('enter_carry') && s.mode === 'flat') {
      // One offer per 4h close: an unsigned offer expires after 30 minutes and comes back at the next close at the earliest.
      if (s.lastCarryOfferBucketEndMs === bucket) reason = 'Arbitrage offer expired. Next offer after the next 4h close.';
      else if (acct?.exposure) reason = 'The account holds something the agent did not open.';
      else reason = (await startCarry(row, bucket, snap.reason)) ?? 'Sign the swap to start Arbitrage.';
    } else if (r.steps.includes('exit_carry') && inCarry && row.state === 'running') {
      await startCarryExit(row, r.target ?? 'flat', snap.reason);
      reason = 'Switching: sign the swap back.';
    }
    await save({ ...s, lastDecision: { at: iso(now), regime: snap.regime, adx: snap.adx, atr: snap.atr, fundingApr7d: snap.fundingApr7d,
      target: r.target ?? (proposal.target === 'hold' ? 'hold' : s.mode), reason, source: d.source.id } });
  }

  /** Stage 2: offer the Arbitrage leg (the owner signs the swap in; the web opens it). Returns a refusal text or null. */
  async function startCarry(row: AgentRecord, bucket: number, why: string): Promise<string | null> {
    if (row.state !== 'running') return 'Paused. No new mode starts.';
    const now = d.now();
    if (!(await d.enterCarry(row))) return 'The agent changed. Retrying.';
    const no = s.legNo + 1;
    await save({ ...s, mode: 'carry', legNo: no, legPhase: 'starting', lastCarryOfferBucketEndMs: bucket,
      carryLeg: { no, offeredAt: iso(now), offerBucketEndMs: bucket, enteredAtMs: null, lastEvaluableAtMs: null, exitFor: null },
      lastSwitch: { at: iso(now), from: 'flat', to: 'carry', price: null }, nextCheckAt: nextCheck('carry', now) });
    await d.activity(`${why} Sign the swap to start Arbitrage (30 minutes).`, 'regime-carry' + no + '-offer');
    return null;
  }

  /** Stage 2: leave the Arbitrage leg through its Stop path with the switch marker; the owner signs the swap back. */
  async function startCarryExit(row: AgentRecord, target: Mode, why: string) {
    if (!s.carryLeg || s.carryLeg.exitFor === 'switch') return;
    if (!(await d.exitCarry(row))) return;
    pendingTarget = target;
    await save({ ...s, legPhase: 'exiting', carryLeg: { ...s.carryLeg, exitFor: 'switch' } });
    await d.activity(`Switching to ${MODE_TEXT[target]}: ${why} Sign the swap back.`, 'regime-carry' + s.carryLeg.no + '-exit');
  }

  async function closeCarry(after: AgentRecord) {
    const done = carry;
    carry = null;
    await done?.close().catch(() => undefined);
    const now = d.now();
    const entered = s.carryLeg?.enteredAtMs !== null && s.carryLeg?.enteredAtMs !== undefined;
    pendingTarget = null;
    await save({ ...s, mode: 'flat', legPhase: 'idle', carryLeg: null, nextCheckAt: nextCheck('flat', now),
      lastSwitch: entered ? { at: iso(now), from: 'carry', to: 'flat', price: null } : s.lastSwitch });
    void after;
  }

  /** Stage 2: one step of the Arbitrage leg. Returns 'exit' when the agent is stopped, else whether to go on this tick. */
  async function carryStep(row: AgentRecord): Promise<'exit' | 'done' | 'wait'> {
    if (!carry) {
      try { carry = await d.openCarry(); } catch (error) {
        d.log('WATCHDOG: the Arbitrage leg did not open: ' + (error instanceof Error ? error.message : 'refused') + '. Retrying.');
        return 'wait';
      }
      if (s.legPhase === 'starting') await save({ ...s, legPhase: 'running' });
    }
    await carry.tick();
    const after = (await d.readRow()) ?? row;
    if (after.state === 'stopped' || after.state === 'error') {
      await carry.close().catch(() => undefined);
      carry = null;
      return 'exit';
    }
    const legDone = (after.state === 'running' || after.state === 'paused') && (!after.carrySwap || after.carrySwap.phase === 'done');
    if (legDone) { await closeCarry(after); return 'done'; }
    const cl = s.carryLeg!;
    if (cl.enteredAtMs === null && after.carrySwap?.landedAt) {
      const at = Date.parse(after.carrySwap.landedAt);
      await save({ ...s, carryLeg: { ...cl, enteredAtMs: at, lastEvaluableAtMs: at } });
      await d.activity('Swap landed. Arbitrage started.', 'regime-carry' + cl.no + '-entered');
    }
    // Neutral Carry keeps the hedge and asks the owner to press Stop on a funding exit; Smart Switch starts the swap back.
    if (after.state === 'held' && after.heldReason === 'exit_needs_owner') await startCarryExit(after, 'flat', 'Funding turned negative.');
    if (after.state === 'running' && s.carryLeg?.exitFor !== 'switch' && s.carryLeg?.enteredAtMs !== null && d.now() - lastEvalMs >= EVALUATE_EVERY_MS) {
      await evaluate(after);
    }
    return 'wait';
  }

  return {
    state: () => s,
    leg: () => leg,
    /** One step. 'exit' when the agent is stopped (or gone) and the worker should end. */
    async tick(): Promise<'continue' | 'exit'> {
      let row: AgentRecord | null;
      try { row = await d.readRow(); } catch {
        d.setDurable(null);
        d.log('WATCHDOG: the agent row could not be read. New risk is blocked.');
        return 'continue';
      }
      d.setDurable(row);
      if (!row || row.state === 'stopped' || row.state === 'error' || row.state === 'preparing') {
        await leg?.settle().catch(() => undefined);
        await carry?.close().catch(() => undefined);
        carry = null;
        return 'exit';
      }
      // Stage 2: the Arbitrage leg owns the row while it runs (its own Pause, Stop and swap phases).
      if (s.mode === 'carry' && s.carryLeg) {
        const step = await carryStep(row);
        if (step === 'exit') return 'exit';
        if (step === 'wait') return 'continue';
        row = (await d.readRow()) ?? row;
      }
      const now = d.now();
      if (s.mode === 'grid' && s.leg) {
        if (!leg) {
          try { leg = await d.openLeg(s.leg); } catch (error) {
            d.log('WATCHDOG: the grid leg ' + s.leg.no + ' did not reopen: ' + (error instanceof Error ? error.message : 'refused') + '. Retrying.');
            return 'continue';
          }
          if (s.legPhase === 'starting') await save({ ...s, legPhase: 'running' });
        }
        if (leg.halted()) return 'continue';
        const exitWanted = row.state === 'stopping' || s.legPhase === 'exiting';
        const phase = leg.phase();
        const ending = phase === 'stopping' || phase === 'stopped' || phase === 'stopped_out';
        if (exitWanted) { if (!ending && leg.request() !== 'stop') leg.ask('stop'); }
        else if (row.state === 'paused') { if (phase === 'running' && leg.request() === 'none') leg.ask('pause'); }
        else if (phase === 'paused' && leg.request() === 'none') leg.ask('resume');
        if (!leg.finished()) await leg.tick();
        if (leg.finished()) {
          const floor = leg.observedSlot();
          const rangeStop = leg.phase() === 'stopped_out' && s.legPhase !== 'exiting' && row.state !== 'stopping';
          await closeLeg(rangeStop, row.state === 'stopping');
          if (row.state === 'stopping') {
            lastFinishMs = d.now();
            return (await d.finishStop(floor)) ? 'exit' : 'continue';
          }
        }
        if (s.mode === 'grid' && (leg?.phase() === 'held')) return 'continue'; // a held leg suspends decisions
      }
      if (s.mode === 'flat' && row.state === 'stopping') {
        if (now - lastFinishMs < EVALUATE_EVERY_MS) return 'continue';
        lastFinishMs = now;
        return (await d.finishStop(0n)) ? 'exit' : 'continue';
      }
      const busy = s.legPhase === 'starting' || s.legPhase === 'exiting';
      if ((row.state === 'running' || row.state === 'paused') && !busy && now - lastEvalMs >= EVALUATE_EVERY_MS) await evaluate(row);
      return 'continue';
    },
    /** Detach: settle any open send of the leg; leave orders and the on-chain stop. */
    async detach() {
      await leg?.settle().catch(() => undefined);
      await leg?.close().catch(() => undefined);
      leg = null;
    },
  };
}

/** Short text for a hold. */
function holdText(reason: string, now: string): string {
  switch (reason) {
    case 'reset': return 'First check done. Next check within the hour.';
    case 'already_processed': return now;
    case 'regime_unknown': return 'Waiting for 3 confirming candles.';
    case 'settling': return 'Waiting for the candle to settle.';
    case 'foreign_positions': return 'The account holds something the agent did not open.';
    case 'await_stop_boundary': return 'Grid stopped out. Next start after the hour.';
    case 'candle_gap': case 'short_history': case 'missing_close': case 'invalid_candle': case 'unaligned_candle':
      return 'Phoenix candles incomplete. Waiting.';
    default: return now;
  }
}
