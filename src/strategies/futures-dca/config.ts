// Futures DCA constants: the one source for the plan, the caps, the validator, the engine and GET /v1/strategies.
// FULL-CHAIN ITEM (docs/specs/futures-dca.md). Values marked PROPOSED are not operator rulings yet (spec section 12);
// RULED values cite the operator's rulings of 2026-12-06.
import type { Market } from '../../domain/markets.ts';
import { GRID_ROUTINE_UNIT_PRICE, PROTECTIVE_UNIT_PRICE } from '../grid/config.ts';

export type DcaSide = 'long' | 'short';
export const DCA_SIDES: readonly DcaSide[] = ['long', 'short'];

/** The ladder shape (spec section 2). Volume scale is fixed at 1 (RULED 2026-12-06: no martingale). */
export interface DcaShape {
  /** The first add's distance from the anchor, in bps. */
  readonly stepBps: number;
  /** Each further gap is the previous gap x stepScalePct / 100. */
  readonly stepScalePct: number;
  /** Number of add orders. */
  readonly adds: number;
  /** Base margin share = baseWeight / (baseWeight + adds x addWeight). */
  readonly baseWeight: number;
  readonly addWeight: number;
  /** Take profit and stop loss from the average entry, in bps. */
  readonly takeProfitBps: number;
  readonly stopLossBps: number;
}

export type DcaShapeId = 'steady' | 'balanced' | 'active' | 'ladder-1-3' | 'ladder-1-25' | 'ladder-2-15' | 'ladder-3-15';

export interface NamedDcaShape extends DcaShape {
  readonly id: DcaShapeId;
  readonly label: string;
  /** The leverage Codex's research measured as this shape's native setting. */
  readonly nativeLeverage: number;
}

/**
 * Codex's seven research ladders (web/tools/marketplace-dca-replay.mjs PROFILES), so the Marketplace and the deploy
 * screen speak the same numbers. Leverage is chosen separately.
 */
export const DCA_SHAPES: readonly NamedDcaShape[] = [
  { id: 'steady', label: 'Steady', nativeLeverage: 1, stepBps: 150, stepScalePct: 120, adds: 6, baseWeight: 30, addWeight: 20, takeProfitBps: 150, stopLossBps: 1500 },
  { id: 'balanced', label: 'Balanced', nativeLeverage: 2, stepBps: 100, stepScalePct: 100, adds: 8, baseWeight: 30, addWeight: 15, takeProfitBps: 120, stopLossBps: 1200 },
  { id: 'active', label: 'Active', nativeLeverage: 2, stepBps: 50, stepScalePct: 110, adds: 10, baseWeight: 30, addWeight: 12, takeProfitBps: 80, stopLossBps: 800 },
  { id: 'ladder-1-3', label: '1% steps / 3% TP', nativeLeverage: 2, stepBps: 100, stepScalePct: 100, adds: 8, baseWeight: 20, addWeight: 15, takeProfitBps: 300, stopLossBps: 1200 },
  { id: 'ladder-1-25', label: '1% steps / 2.5% TP', nativeLeverage: 2, stepBps: 100, stepScalePct: 100, adds: 8, baseWeight: 20, addWeight: 15, takeProfitBps: 250, stopLossBps: 1000 },
  { id: 'ladder-2-15', label: '2% steps / 1.5% TP', nativeLeverage: 2, stepBps: 200, stepScalePct: 100, adds: 8, baseWeight: 20, addWeight: 15, takeProfitBps: 150, stopLossBps: 1000 },
  { id: 'ladder-3-15', label: '3% steps / 1.5% TP', nativeLeverage: 2, stepBps: 300, stepScalePct: 100, adds: 8, baseWeight: 20, addWeight: 15, takeProfitBps: 150, stopLossBps: 1200 },
];

export function findDcaShape(id: unknown): NamedDcaShape | undefined {
  return typeof id === 'string' ? DCA_SHAPES.find((s) => s.id === id) : undefined;
}

/** Bounds of a custom shape (spec section 2). PROPOSED. */
export const SHAPE_BOUNDS = {
  stepBps: { min: 50, max: 500 },
  stepScalePct: { min: 100, max: 150 },
  adds: { min: 1, max: 10 },
  baseWeight: { min: 1, max: 100 },
  addWeight: { min: 1, max: 100 },
  takeProfitBps: { min: 50, max: 500 },
  stopLossBps: { min: 300, max: 2500 },
} as const satisfies Record<keyof DcaShape, { min: number; max: number }>;

/** PROPOSED: the deepest add must sit within this many parts per million of the anchor (50 %). */
export const MAX_DEEPEST_OFFSET_PPM = 500_000n;

/** RULED 2026-12-06: 1x to 3x, and at most the market maximum. */
export const DCA_LEVERAGE_OPTIONS: readonly number[] = [1, 2, 3];

/** Phoenix maximum leverage per market (CLAUDE.md "Things that bite"). */
export const MARKET_MAX_LEVERAGE: Readonly<Record<Market, number>> = { SOL: 25, BTC: 40, ETH: 25, HYPE: 10 };

/** PROPOSED per-user amount bounds (micro-USDC), as Grid. */
export const MIN_AMOUNT_MICRO = 10_000_000n;
export const MAX_AMOUNT_MICRO = 2_000_000_000n;
/** PROPOSED: a later round is sized from equity, never above this (spec 3.1). */
export const MAX_ROUND_CAPITAL_MICRO = MAX_AMOUNT_MICRO;
/** PROPOSED: every order's notional at its price is at least this (Codex's research threshold). */
export const MIN_ORDER_NOTIONAL_MICRO = 5_000_000n;

/** PROPOSED 4lpha-wide Futures DCA caps per market (micro-USDC), Grid's values. */
export const DCA_PLATFORM_CAP_MICRO: Readonly<Record<Market, bigint>> = {
  SOL: 20_000_000_000n,
  BTC: 20_000_000_000n,
  ETH: 10_000_000_000n,
  HYPE: 5_000_000_000n,
};

/** Exit cost of the worst-loss walk, tenths of a bps: taker 3.5 + impact 2 + stop 10 (Grid's). Fees on fills. */
export const STOP_EXIT_COST_TENTH_BPS = 155n;
export const TAKER_FEE_TENTH_BPS = 35n;
export const MAKER_FEE_TENTH_BPS = 5n;

/** PROPOSED: equity after the worst loss covers this many times the maintenance margin (spec 3.5). */
export const LIQ_SAFETY = 3n;
/** Phoenix maintenance margin is 50 % of the first-tier initial margin (riskFactors.maintenance). */
export const MAINTENANCE_SHARE_BPS = 5000n;
/** Equity stop at round start equity - 3/2 x the round's worst loss. */
export const EQUITY_STOP_NUM = 3n;
export const EQUITY_STOP_DEN = 2n;

/** Slippage bounds of the bracket legs and the open order, bps (spec 3.4, 6). PROPOSED except the stop (Grid's). */
export const TP_SLIPPAGE_BPS = 25n;
export const STOP_SLIPPAGE_BPS = 500n;
export const OPEN_SLIPPAGE_BPS = 100n;

/** PROPOSED engine values (spec sections 4, 5 and 12). Solana slots are about 0.4 s. */
export const COOLDOWN_MS = 60_000;
export const OPEN_BACKOFF_MS = 30_000;
export const TP_BACKUP_TICKS = 2;
export const ROUND_IDLE_ALERT_MS = 600_000;
export const CLEANUP_FAIL_LIMIT = 3;
/**
 * A required read that fails (the signer's evidence, the executor's chain read before a send) is tried once more after
 * this pause before the step is refused (operator, 2026-12-07: transient RPC and Phoenix API failures refused live steps).
 */
export const DCA_READ_RETRY_MS = 600;
/** PROPOSED: unknown evidence (an unexplained trade, position or outcome) latches after this long (spec 4.1). */
export const RECONCILE_MAX_MS = 600_000;
/**
 * Priority fee per compute unit (micro-lamports) for a DCA transaction (operator, 2026-12-08, spec 6 "Priority fee"):
 * an add placement and the near-expiry refresh cancel are routine and go at Grid's routine price; every other DCA
 * transaction (open, bracket, stop, exit, leg cancels, and the protective cancels of the adds) keeps the protective
 * price. Priced from the action because `dca_cancel` carries both kinds of cancel.
 */
export function dcaUnitPrice(purpose: string, action: { readonly kind: string; readonly refresh?: true }): bigint {
  const routine = (purpose === 'dca_place' && action.kind === 'dca_place') ||
    (purpose === 'dca_cancel' && action.kind === 'cancel_adds' && action.refresh === true);
  return routine ? GRID_ROUTINE_UNIT_PRICE : PROTECTIVE_UNIT_PRICE;
}
/** PROPOSED: chain equity matches the accounted capital within max(10,000 micro, 1 bp of the amount) (spec 3.7). */
export const EQUITY_TOLERANCE_FLOOR_MICRO = 10_000n;
export const EQUITY_TOLERANCE_BPS = 1n;
