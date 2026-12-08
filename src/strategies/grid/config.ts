// Grid constants: the one source for the plan, the caps, the validator and the text in GET /v1/strategies.
// FULL-CHAIN ITEM (sizing and caps, docs/specs/grid.md): under review. Values marked PROPOSED are not operator
// rulings yet (spec section 10); RULED values cite CLAUDE.md or the operator rulings.
import type { Market } from '../../domain/markets.ts';

export type GridPresetId = 'tight' | 'standard' | 'wide';

export interface GridPreset {
  readonly id: GridPresetId;
  readonly label: string;
  /** Half-width of the range around the mark at start, in bps (800 = +/- 8 %). */
  readonly halfWidthBps: number;
  /** Post-only orders on each side at start. */
  readonly levelsPerSide: number;
}

/**
 * Quick picks measured by scripts/backtest-grid-presets.ts (centred on the mark). RULED 2026-12-04: users may also
 * enter a free range (lower, upper, grid count); its distribution is simulated per request.
 */
export const GRID_PRESETS: readonly GridPreset[] = [
  { id: 'tight', label: 'Tight', halfWidthBps: 800, levelsPerSide: 12 },
  { id: 'standard', label: 'Standard', halfWidthBps: 1500, levelsPerSide: 15 },
  { id: 'wide', label: 'Wide', halfWidthBps: 2500, levelsPerSide: 20 },
];
export const DEFAULT_GRID_PRESET: GridPresetId = 'standard';

/** RULED 2026-12-04: 1x only. Total notional of all orders = leverage x amount (the position reaches about half). */
export const GRID_LEVERAGE_OPTIONS: readonly number[] = [1];
export const DEFAULT_GRID_LEVERAGE = 1;

/** PROPOSED (as backtested): the range stop sits this many grid steps beyond either edge. */
export const STOP_STEPS = 2;

/** PROPOSED: a step must be at least this many bps of the highest line (a round trip, two maker fees, earns >= 25x them). */
export const MIN_STEP_BPS = 25;

/** Grid count (intervals = orders) limits: ours, and Phoenix's resting orders per side per market (fifo-order-book). */
export const MIN_GRID_COUNT = 2;
export const MAX_GRID_COUNT = 40;
export const PHOENIX_MAX_RESTING_PER_SIDE = 64;

/** PROPOSED: a free range must sit within these multiples of the mark (lower >= 0.5 x mark, upper <= 2 x mark). */
export const MIN_LOWER_OF_MARK_BPS = 5000n;
export const MAX_UPPER_OF_MARK_BPS = 20000n;

/** PROPOSED: equity left after the worst loss at the stop must cover this many times the maintenance margin. */
export const LIQ_SAFETY = 3n;

/** PROPOSED: the initial margin of every order at start may use at most this share of the amount (bps). */
export const MAX_INITIAL_MARGIN_SHARE_BPS = 5000n;

/** PROPOSED 4lpha-wide Grid caps per market (micro-USDC), apart from Neutral Carry's. */
export const GRID_PLATFORM_CAP_MICRO: Readonly<Record<Market, bigint>> = {
  SOL: 20_000_000_000n,
  BTC: 20_000_000_000n,
  ETH: 10_000_000_000n,
  HYPE: 5_000_000_000n,
};

/**
 * Exit cost assumed by the worst-loss estimate, in tenths of a bps: taker 3.5 + impact 2 + stop slippage 10
 * = 15.5 bps (the backtest's stop exit). Maker fee on grid fills: 0.5 bps = 5 tenths.
 */
export const STOP_EXIT_COST_TENTH_BPS = 155n;
export const MAKER_FEE_TENTH_BPS = 5n;

/** PROPOSED runtime values for the engine (spec section 5). */
export const MAX_MARK_AGE_MS = 60_000;
export const RECONCILE_GRACE_TICKS = 3;
/** The executor's proposed stop slippage: the on-chain backstop executes at most this far beyond its trigger. */
export const STOP_SLIPPAGE_BPS = 500n;

export function findGridPreset(id: unknown): GridPreset | undefined {
  return typeof id === 'string' ? GRID_PRESETS.find((p) => p.id === id) : undefined;
}

/** PROPOSED engine values (spec 5.2 and 5.3). Solana slots are about 0.4 s. */
export const ORDER_TTL_SLOTS = 3000n; // about 20 minutes
export const REFRESH_BEFORE_SLOTS = 1200n; // about 8 minutes
/**
 * Grid's resting order life (operator, 2026-12-08: the 20-minute refresh cost the fee payer about 60 transactions an
 * hour per agent). About 60 minutes, refreshed about 10 minutes before expiry: about four times fewer refreshes. If the
 * worker stops, orders rest up to an hour; the position keeps its on-chain stop. Futures DCA and the final watch after a
 * Stop keep ORDER_TTL_SLOTS.
 */
export const GRID_ORDER_TTL_SLOTS = 9000n;
export const GRID_REFRESH_BEFORE_SLOTS = 1500n;
/**
 * Priority fee per compute unit (micro-lamports), operator, 2026-12-08: placements and cancels are routine and go at a low
 * price (Phoenix's recent prioritization fees were 0); stops and the closing Stop keep the protective price.
 */
export const GRID_ROUTINE_UNIT_PRICE = 2_000n;
export const PROTECTIVE_UNIT_PRICE = 100_000n;
/** The unit price for a Grid transaction purpose. */
export function gridUnitPrice(purpose: string): bigint {
  return purpose === 'grid_place' || purpose === 'cancel' ? GRID_ROUTINE_UNIT_PRICE : PROTECTIVE_UNIT_PRICE;
}
export const STALE_CANCEL_TICKS = 4;
export const FILL_LAG_MAX_MS = 90_000;
/** No history ever explains the position for this long: latched position_mismatch. */
export const POSITION_MISMATCH_LATCH_MS = 600_000;
export const STOP_FAIL_LIMIT = 3;
/** Until the live gate measures the transaction size. */
export const ORDERS_PER_TX = 8;
export const TOUCH_MARGIN_BPS = 5n;
export const TOUCH_MARGIN_MIN_TICKS = 2n;
/** Equity stop at amount - 3/2 x the worst loss. */
export const EQUITY_STOP_NUM = 3n;
export const EQUITY_STOP_DEN = 2n;
export const PLACE_BACKOFF_MS = 30_000;
/** RULED 2026-12-03 for sizing; Grid placement uses the same mark-oracle guard. */
export const MAX_ORACLE_DEVIATION_BPS = 200n;
