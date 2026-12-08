// Neutral Carry constants: the one source for the engine, the validator and the text in GET /v1/strategies.
// FULL-CHAIN ITEM (sizing and caps): unreviewed. Values marked PROPOSED are not operator rulings yet
// (docs/specs/neutral-carry.md lists them); values marked RULED cite CLAUDE.md or the operator rulings of
// 2026-12-03 recorded in .agents/HANDOFF.md.
import type { Market } from '../../domain/markets.ts';

export interface BufferPreset {
  readonly id: string;
  readonly label: string;
  readonly bufferBps: number;
  readonly markets: readonly Market[];
}

/** RULED (decision 8): Conservative 30 %, Standard 20 % (default), Efficient 12 %. HYPE 35 / 25 % is PROPOSED. */
export const BUFFER_PRESETS: readonly BufferPreset[] = [
  { id: 'conservative', label: 'Conservative', bufferBps: 3000, markets: ['SOL', 'BTC', 'ETH'] },
  { id: 'standard', label: 'Standard', bufferBps: 2000, markets: ['SOL', 'BTC', 'ETH'] },
  { id: 'efficient', label: 'Efficient', bufferBps: 1200, markets: ['SOL', 'BTC', 'ETH'] },
  { id: 'conservative-hype', label: 'Conservative', bufferBps: 3500, markets: ['HYPE'] },
  { id: 'standard-hype', label: 'Standard', bufferBps: 2500, markets: ['HYPE'] },
];

export const DEFAULT_PRESET_BY_MARKET: Readonly<Record<Market, string>> = {
  SOL: 'standard',
  BTC: 'standard',
  ETH: 'standard',
  HYPE: 'standard-hype',
};

/** RULED (decision 8): floor 10 %, cap 40 %. */
export const BUFFER_FLOOR_BPS = 1000;
export const BUFFER_CAP_BPS = 4000;

/**
 * Funding entry and exit rules. Rates are decimal fractions per year, computed from hourly rates x 8760
 * (the backtest's 24 x 365). Averages use the points present in a trailing time window.
 */
export interface FundingRuleSet {
  readonly id: string;
  /** Enter when the 7-day average is above this. */
  readonly enterApr7d: number;
  /** Also require the 3-day average to be at least this (null = not used). */
  readonly enterMinApr3d: number | null;
  /** Also require the 24-hour average to be above this (null = not used). */
  readonly enterMinApr24h: number | null;
  /** Exit after the minimum hold when the 7-day average is below this (null = not used). */
  readonly exitBelowApr7d: number | null;
  /** Exit after the minimum hold when the 3-day average is below this (null = not used). */
  readonly exitBelowApr3d: number | null;
  readonly minHoldHours: number;
  /** Exit at once, at any time, when the 24-hour average is below this. */
  readonly panicBelowApr24h: number;
  /** Hours after an exit before entry is considered again. */
  readonly reentryCooldownHours: number;
  /** Data sufficiency: minimum points in each window, and the newest point's maximum age. */
  readonly minPoints: { readonly h24: number; readonly d3: number; readonly d7: number };
  readonly maxStalenessHours: number;
  /** In a trade: exit when the history has been unusable for this long (null = hold). RULED 2026-12-03 (6 h). */
  readonly staleExitAfterHours: number | null;
}

/**
 * DEFAULT: the rules of the carry backtest the UI quotes (carry-backtest.mjs RULES: enterApr 0.05, exitApr 0,
 * minHoldDays 7, panicApr -0.3). The backtest windows were the last 168 and 24 data points; here they are
 * time windows (168 h, 24 h) with a minimum point count, so missing hours cannot stretch a window.
 * minPoints and maxStalenessHours are PROPOSED. staleExitAfterHours (6) is RULED by the operator on 2026-12-03
 * (it closes the audit finding that a trade held forever on missing data).
 */
export const BACKTEST_RULES: FundingRuleSet = {
  id: 'backtest-2026-12-03',
  enterApr7d: 0.05,
  enterMinApr3d: null,
  enterMinApr24h: null,
  exitBelowApr7d: 0,
  exitBelowApr3d: null,
  minHoldHours: 7 * 24,
  panicBelowApr24h: -0.3,
  reentryCooldownHours: 0,
  minPoints: { h24: 12, d3: 36, d7: 120 },
  maxStalenessHours: 3,
  staleExitAfterHours: 6,
};

/** ALTERNATIVE (CARRY-SETTINGS-RESEARCH.md 5.4 and 5.5), not the default until the operator rules and it is backtested. */
export const RESEARCH_RULES: FundingRuleSet = {
  id: 'research-2026-12-03',
  enterApr7d: 0.08,
  enterMinApr3d: 0.05,
  enterMinApr24h: 0,
  exitBelowApr7d: 0.01,
  exitBelowApr3d: 0,
  minHoldHours: 7 * 24,
  panicBelowApr24h: -0.3,
  reentryCooldownHours: 48,
  minPoints: { h24: 12, d3: 36, d7: 120 },
  maxStalenessHours: 2,
  staleExitAfterHours: 6,
};

export type RebalanceMode = 'backtest-band' | 'buffer-share';

export interface RebalanceConfig {
  readonly mode: RebalanceMode;
  /** backtest-band: rebalance when the spot value drifts more than this from its target (bps of target). */
  readonly bandBps: number;
  /** backtest-band: hours between non-urgent checks (the backtest checked once a day). */
  readonly bandCheckHours: number;
  /** buffer-share: rebalance below this share of the target buffer (bps), urgently below the second. */
  readonly bufferLowBps: number;
  readonly bufferUrgentBps: number;
  /** buffer-share: add exposure when the buffer is above this share of target and the drift exceeds topUpDriftBps. */
  readonly bufferHighBps: number;
  readonly topUpDriftBps: number;
  /** buffer-share: cooldown and daily cap for non-urgent rebalances. */
  readonly cooldownHours: number;
  readonly maxPerDay: number;
  /** Both modes, PROPOSED: realign the short when |spot - short| exceeds this share of the larger leg (bps). */
  readonly deltaDriftBps: number;
  /** marginHealth "watch" below this share of the target buffer (bps). PROPOSED. */
  readonly watchBelowBps: number;
}

/** DEFAULT: the backtest's daily 10 % band (carry-backtest.mjs REBAL_BAND). Safety triggers are PROPOSED. */
export const BACKTEST_REBALANCE: RebalanceConfig = {
  mode: 'backtest-band',
  bandBps: 1000,
  bandCheckHours: 24,
  bufferLowBps: 6000,
  bufferUrgentBps: 4000,
  bufferHighBps: 14000,
  topUpDriftBps: 500,
  cooldownHours: 6,
  maxPerDay: 3,
  deltaDriftBps: 300,
  watchBelowBps: 6000,
};

/** ALTERNATIVE (CARRY-SETTINGS-RESEARCH.md 5.3): buffer-share triggers with a cooldown. */
export const RESEARCH_REBALANCE: RebalanceConfig = { ...BACKTEST_REBALANCE, mode: 'buffer-share' };

/** Per-user limits: minimum 10 USDC RULED 2026-12-03 (easy to try); maximum 2,000 USDC still PROPOSED. */
export const MIN_AMOUNT_MICRO = 10_000_000n;
export const MAX_AMOUNT_MICRO = 2_000_000_000n;

/** PROPOSED 4lpha-wide caps per market (all agents exit together when funding flips; HYPE and ETH are tightest). */
export const PLATFORM_CAP_MICRO: Readonly<Record<Market, bigint>> = {
  SOL: 50_000_000_000n,
  BTC: 25_000_000_000n,
  ETH: 15_000_000_000n,
  HYPE: 10_000_000_000n,
};

/** PROPOSED: one deploy may use at most this share of Phoenix's remaining global collateral room (bps). */
export const MAX_SHARE_OF_GLOBAL_ROOM_BPS = 1000;

/** RULED 2026-12-03: sizing uses prices at most 5 minutes old, with the mark within 2 % (200 bps) of the oracle. */
export const MAX_PRICE_AGE_MS = 5 * 60_000;
export const MAX_MARK_ORACLE_DEVIATION_BPS = 200;

/** Venue fees shown to users (Phoenix market config on 2026-12-03). builderBps is open decision 6. */
export const FEES = { venueTakerBps: 3.5, venueMakerBps: 0.5, builderBps: null } as const;

export interface NeutralCarryConfig {
  readonly fundingRules: FundingRuleSet;
  readonly rebalance: RebalanceConfig;
}

export const DEFAULT_NEUTRAL_CARRY: NeutralCarryConfig = {
  fundingRules: BACKTEST_RULES,
  rebalance: BACKTEST_REBALANCE,
};

export function presetsForMarket(market: Market): readonly BufferPreset[] {
  return BUFFER_PRESETS.filter((p) => p.markets.includes(market));
}

export function findPreset(id: string): BufferPreset | undefined {
  return BUFFER_PRESETS.find((p) => p.id === id);
}
