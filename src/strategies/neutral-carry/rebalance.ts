// Rebalance triggers for a running Neutral Carry position. Pure; `nowMs` is injected. FULL-CHAIN ITEM:
// unreviewed. Output is a decision in perp lots; turning it into orders and swaps is the executor's job and
// goes through the full chain separately.
//
// The agent manages only its allocation (the owner's deposit), never the whole account: other USDC in the
// main account (an existing balance, a later top-up) adds margin but never size. Target split:
// spot = (1 - b) x managed, buffer = b x managed, short = spot, where managed = min(equity, allocation, the
// agent's own equity). The agent exits when its own equity reaches zero, whatever else the account holds.
// Order of checks: input guards, phase, equity, leg imbalance (a missing leg is urgent), buffer, schedule.
import type { RebalanceConfig } from './config.ts';

const BPS = 10_000n;
const HOUR_MS = 3_600_000;

export interface CarryState {
  /** False while the funding rule says stay out: rebalancing never enters a position. */
  readonly inTrade: boolean;
  /** Mark price, micro-USDC per whole token. */
  readonly priceMicro: bigint;
  readonly baseLotsDecimals: number;
  readonly collateralDecimals: number;
  /** Spot collateral held, in atoms (>= 0). */
  readonly spotAtoms: bigint;
  /** Short size in base lots, as a non-negative magnitude (Phoenix reports shorts as negative lots). */
  readonly shortLots: bigint;
  /** Effective USDC: quote balance + the short's unrealised PnL + unsettled funding (signed). */
  readonly bufferMicro: bigint;
  readonly bufferBps: number;
  /** The agent's allocation: the owner's deposit (micro-USDC). Caps the size the agent manages. */
  readonly allocationMicro: bigint;
  /**
   * The agent's own equity from its ledger: allocation + realised PnL + funding - fees + the open pair's
   * unrealised PnL. Other USDC in the account is not the agent's to lose: at or below zero the agent exits.
   */
  readonly agentEquityMicro: bigint;
  /** Lots the caps still allow the agent to add (Phoenix per-trader and global room, 4lpha caps), >= 0. */
  readonly increaseRoomLots: bigint;
  /** Phoenix sold spot collateral on its own since the last check. */
  readonly autoSaleDetected: boolean;
}

export interface RebalanceHistory {
  readonly lastRebalanceAtMs: number | null;
  /** backtest-band mode: when the last scheduled check ran. */
  readonly lastBandCheckAtMs: number | null;
  /** Non-urgent rebalances in the trailing 24 hours. */
  readonly nonUrgentLast24h: number;
}

export type RebalanceDecision =
  | { readonly action: 'none'; readonly reason: 'in_range' | 'below_lot' | 'cooldown' | 'not_due' | 'out_of_trade' | 'no_room' }
  | { readonly action: 'exit'; readonly urgent: true; readonly reason: 'equity_depleted' }
  | {
      readonly action: 'realign_short';
      readonly urgent: boolean;
      readonly reason: 'auto_sale' | 'unhedged' | 'delta_drift';
      /** The short size to reach (the spot quantity in lots); 0 closes a naked short. */
      readonly targetShortLots: bigint;
    }
  | {
      readonly action: 'rebalance';
      readonly urgent: boolean;
      readonly reason: 'buffer_exhausted' | 'buffer_urgent' | 'band' | 'buffer_low' | 'buffer_high';
      readonly direction: 'reduce' | 'increase';
      /** Spot lots to sell (reduce) or buy (increase). */
      readonly spotLots: bigint;
      /** Short lots to buy back (reduce) or add (increase). */
      readonly shortLots: bigint;
    };

export interface CarryMetrics {
  readonly spotValueMicro: bigint;
  readonly equityMicro: bigint;
  /** min(equity, allocation, agent equity): the size the agent manages. */
  readonly managedMicro: bigint;
  readonly targetBufferMicro: bigint;
  readonly targetSpotMicro: bigint;
  /** Current buffer as a share of the target buffer, in bps (null when the target is zero). */
  readonly bufferShareBps: bigint | null;
  /** |spot - short| as a share of the larger leg, in bps (null when both legs are zero). */
  readonly deltaDriftBps: bigint | null;
  /** Spot lots implied by the spot atoms (rounded down). */
  readonly spotLots: bigint;
}

export interface RebalanceEvaluation {
  readonly decision: RebalanceDecision;
  readonly metrics: CarryMetrics;
  /** True when a scheduled band check ran (the caller then records lastBandCheckAtMs). */
  readonly bandChecked: boolean;
}

function abs(x: bigint): bigint {
  return x < 0n ? -x : x;
}

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function assertState(s: CarryState): void {
  const intOk = (n: number, lo: number, hi: number) => Number.isInteger(n) && n >= lo && n <= hi;
  if (s.priceMicro <= 0n) throw new RangeError('rebalance: price must be positive');
  if (s.spotAtoms < 0n || s.shortLots < 0n) throw new RangeError('rebalance: spot and short quantities must be non-negative magnitudes');
  if (s.allocationMicro <= 0n) throw new RangeError('rebalance: allocation must be positive');
  if (s.increaseRoomLots < 0n) throw new RangeError('rebalance: increase room must be non-negative');
  if (!intOk(s.baseLotsDecimals, 0, 18) || !intOk(s.collateralDecimals, s.baseLotsDecimals, 18)) {
    throw new RangeError('rebalance: collateral decimals must be an integer at least the perp lot decimals');
  }
  if (!intOk(s.bufferBps, 1, 9999)) throw new RangeError('rebalance: bufferBps out of range');
}

export function carryMetrics(s: CarryState): CarryMetrics {
  const collScale = 10n ** BigInt(s.collateralDecimals);
  const atomsPerLot = 10n ** BigInt(s.collateralDecimals - s.baseLotsDecimals);
  const spotValueMicro = (s.spotAtoms * s.priceMicro) / collScale;
  const equityMicro = s.bufferMicro + spotValueMicro;
  const managedMicro = equityMicro > 0n && s.agentEquityMicro > 0n ? minBig(minBig(equityMicro, s.allocationMicro), s.agentEquityMicro) : 0n;
  const targetBufferMicro = (managedMicro * BigInt(s.bufferBps)) / BPS;
  const targetSpotMicro = managedMicro - targetBufferMicro;
  const spotLots = s.spotAtoms / atomsPerLot;
  const larger = spotLots > s.shortLots ? spotLots : s.shortLots;
  return {
    spotValueMicro,
    equityMicro,
    managedMicro,
    targetBufferMicro,
    targetSpotMicro,
    bufferShareBps: targetBufferMicro > 0n ? (s.bufferMicro * BPS) / targetBufferMicro : null,
    deltaDriftBps: larger > 0n ? (abs(spotLots - s.shortLots) * BPS) / larger : null,
    spotLots,
  };
}

function lotsFor(valueMicro: bigint, s: CarryState): bigint {
  return (abs(valueMicro) * 10n ** BigInt(s.baseLotsDecimals)) / s.priceMicro;
}

/** Moves the balanced pair toward the target spot value. Callers ensure the legs are equal before an increase. */
function toTarget(
  s: CarryState,
  m: CarryMetrics,
  urgent: boolean,
  reason: 'buffer_exhausted' | 'buffer_urgent' | 'band' | 'buffer_low' | 'buffer_high',
): RebalanceDecision {
  const diff = m.targetSpotMicro - m.spotValueMicro; // > 0: add exposure, < 0: reduce
  const lots = lotsFor(diff, s);
  if (diff < 0n) {
    const spotLots = minBig(lots, m.spotLots);
    if (spotLots === 0n) return { action: 'none', reason: 'below_lot' };
    return { action: 'rebalance', urgent, reason, direction: 'reduce', spotLots, shortLots: minBig(spotLots, s.shortLots) };
  }
  const add = minBig(lots, s.increaseRoomLots);
  if (lots === 0n) return { action: 'none', reason: 'below_lot' };
  if (add === 0n) return { action: 'none', reason: 'no_room' };
  return { action: 'rebalance', urgent, reason, direction: 'increase', spotLots: add, shortLots: add };
}

export function decideRebalance(s: CarryState, h: RebalanceHistory, nowMs: number, cfg: RebalanceConfig): RebalanceEvaluation {
  assertState(s);
  const m = carryMetrics(s);
  const done = (decision: RebalanceDecision, bandChecked = false): RebalanceEvaluation => ({ decision, metrics: m, bandChecked });

  // Flattening on an exit is the executor's job; rebalancing never opens a position.
  if (!s.inTrade) return done({ action: 'none', reason: 'out_of_trade' });
  if (m.equityMicro <= 0n || s.agentEquityMicro <= 0n) return done({ action: 'exit', urgent: true, reason: 'equity_depleted' });

  const cooledDown = h.lastRebalanceAtMs === null || nowMs - h.lastRebalanceAtMs >= cfg.cooldownHours * HOUR_MS;
  const underDailyCap = h.nonUrgentLast24h < cfg.maxPerDay;
  const legsEqual = m.spotLots === s.shortLots;

  // Leg imbalance first. A missing leg or a Phoenix auto-sale is urgent (PROPOSED safety triggers).
  if (!legsEqual) {
    if (s.autoSaleDetected) return done({ action: 'realign_short', urgent: true, reason: 'auto_sale', targetShortLots: m.spotLots });
    if (m.spotLots === 0n || s.shortLots === 0n) {
      return done({ action: 'realign_short', urgent: true, reason: 'unhedged', targetShortLots: m.spotLots });
    }
    if (m.deltaDriftBps !== null && m.deltaDriftBps > BigInt(cfg.deltaDriftBps)) {
      if (cfg.mode === 'buffer-share' && !(cooledDown && underDailyCap)) return done({ action: 'none', reason: 'cooldown' });
      return done({ action: 'realign_short', urgent: false, reason: 'delta_drift', targetShortLots: m.spotLots });
    }
  }

  // Buffer safety, both modes (PROPOSED): USDC debt is reduced at once, ignoring the schedule.
  if (s.bufferMicro <= 0n) return done(toTarget(s, m, true, 'buffer_exhausted'));
  if (cfg.mode === 'buffer-share' && m.bufferShareBps !== null && m.bufferShareBps < BigInt(cfg.bufferUrgentBps)) {
    return done(toTarget(s, m, true, 'buffer_urgent'));
  }

  // An increase only ever happens on equal legs: align a small residual drift first.
  const guardIncrease = (d: RebalanceDecision, checked: boolean): RebalanceEvaluation =>
    d.action === 'rebalance' && d.direction === 'increase' && !legsEqual
      ? done({ action: 'realign_short', urgent: false, reason: 'delta_drift', targetShortLots: m.spotLots }, checked)
      : done(d, checked);

  if (cfg.mode === 'backtest-band') {
    const due = h.lastBandCheckAtMs === null || nowMs - h.lastBandCheckAtMs >= cfg.bandCheckHours * HOUR_MS;
    if (!due) return done({ action: 'none', reason: 'not_due' });
    if (m.targetSpotMicro <= 0n) return done({ action: 'none', reason: 'in_range' }, true);
    const driftBps = (abs(m.spotValueMicro - m.targetSpotMicro) * BPS) / m.targetSpotMicro;
    if (driftBps > BigInt(cfg.bandBps)) return guardIncrease(toTarget(s, m, false, 'band'), true);
    return done({ action: 'none', reason: 'in_range' }, true);
  }

  // buffer-share mode.
  if (m.bufferShareBps === null) return done({ action: 'none', reason: 'in_range' });
  const low = m.bufferShareBps < BigInt(cfg.bufferLowBps);
  let high = false;
  if (m.bufferShareBps > BigInt(cfg.bufferHighBps) && m.targetSpotMicro > 0n) {
    const driftBps = (abs(m.spotValueMicro - m.targetSpotMicro) * BPS) / m.targetSpotMicro;
    high = driftBps > BigInt(cfg.topUpDriftBps);
  }
  if (!low && !high) return done({ action: 'none', reason: 'in_range' });
  if (!(cooledDown && underDailyCap)) return done({ action: 'none', reason: 'cooldown' });
  return guardIncrease(toTarget(s, m, false, low ? 'buffer_low' : 'buffer_high'), false);
}

export type MarginHealth = 'ok' | 'watch' | 'act';

/** docs/API.md marginHealth: act = rebalancing now, watch = rebalance soon, ok otherwise. */
export function marginHealth(e: RebalanceEvaluation, cfg: RebalanceConfig): MarginHealth {
  const d = e.decision;
  if (d.action === 'exit' || d.action === 'realign_short' || d.action === 'rebalance') return 'act';
  const { bufferShareBps, deltaDriftBps } = e.metrics;
  if (bufferShareBps !== null && bufferShareBps < BigInt(cfg.watchBelowBps)) return 'watch';
  if (deltaDriftBps !== null && deltaDriftBps * 2n > BigInt(cfg.deltaDriftBps)) return 'watch';
  return 'ok';
}
