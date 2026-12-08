// GET /v1/strategies: product facts generated from plane constants. `enabled` is the only switch the UI
// reads; strategy flags are off unless set to "1", and the kill switch turns every strategy off.
import type { FeatureFlags } from '../config/env.ts';
import { MARKETS, type Market, type StrategyId } from '../domain/markets.ts';
import {
  BUFFER_CAP_BPS,
  BUFFER_FLOOR_BPS,
  BUFFER_PRESETS,
  DEFAULT_NEUTRAL_CARRY,
  DEFAULT_PRESET_BY_MARKET,
  FEES,
  MAX_AMOUNT_MICRO,
  MIN_AMOUNT_MICRO,
  presetsForMarket,
} from './neutral-carry/config.ts';
import { describeFundingRules } from './neutral-carry/funding-rules.ts';
import { bufferCoversRise } from './neutral-carry/sizing.ts';
import { DEFAULT_GRID_PRESET, GRID_LEVERAGE_OPTIONS, GRID_PRESETS, MAX_GRID_COUNT, MIN_GRID_COUNT, STOP_STEPS } from './grid/config.ts';
import { describeRegimeRules } from './regime/describe.ts';
import {
  COOLDOWN_MS, DCA_LEVERAGE_OPTIONS, DCA_SHAPES, MAX_AMOUNT_MICRO as DCA_MAX_AMOUNT_MICRO, MIN_AMOUNT_MICRO as DCA_MIN_AMOUNT_MICRO, SHAPE_BOUNDS,
} from './futures-dca/config.ts';

export interface Permission {
  readonly kind: 'allow' | 'deny' | 'info';
  readonly text: string;
}

export interface StrategyPresetView {
  readonly id: string;
  readonly label: string;
  /** Neutral Carry: { bufferBps }. Grid: { halfWidthBps, levelsPerSide }. */
  readonly params: Readonly<Record<string, number>>;
  /** Neutral Carry only: the price rise the buffer absorbs. */
  readonly bufferCoversRise?: string;
}

export interface StrategyView {
  readonly id: StrategyId;
  readonly name: string;
  readonly enabled: boolean;
  readonly tagline: string;
  readonly markets: readonly Market[];
  readonly defaultMarket: Market;
  readonly minAmountMicro: string;
  readonly maxAmountMicro: string;
  readonly presets: readonly StrategyPresetView[];
  readonly presetsByMarket: Readonly<Record<string, readonly string[]>>;
  readonly defaultPreset: string | null;
  readonly defaultPresetByMarket: Readonly<Record<string, string>>;
  readonly fees: { readonly venueTakerBps: number; readonly venueMakerBps: number; readonly builderBps: number | null };
  readonly rules: readonly string[];
  readonly risks: readonly string[];
  readonly permissions: readonly Permission[];
}

export function isStrategyEnabled(id: StrategyId, flags: FeatureFlags): boolean {
  if (flags.killSwitch) return false;
  if (id === 'neutral-carry') return flags.neutralCarry;
  if (id === 'grid') return flags.grid;
  if (id === 'futures-dca') return flags.futuresDca === true;
  return flags.regime;
}

const pctBps = (bps: number) => `${+(bps / 100).toFixed(2)} %`;

function neutralCarry(flags: FeatureFlags, agentMaxMicro: bigint | null = null): StrategyView {
  const levels = (m: Market) => presetsForMarket(m).map((p) => pctBps(p.bufferBps));
  const cfg = DEFAULT_NEUTRAL_CARRY;
  return {
    id: 'neutral-carry',
    name: 'Neutral Carry',
    enabled: isStrategyEnabled('neutral-carry', flags),
    tagline: 'Holds spot and an equal short on Phoenix, and collects funding while staying neutral.',
    markets: MARKETS,
    defaultMarket: 'SOL',
    minAmountMicro: MIN_AMOUNT_MICRO.toString(),
    maxAmountMicro: (agentMaxMicro !== null && agentMaxMicro < MAX_AMOUNT_MICRO ? agentMaxMicro : MAX_AMOUNT_MICRO).toString(),
    presets: BUFFER_PRESETS.map((p) => ({
      id: p.id,
      label: p.label,
      params: { bufferBps: p.bufferBps },
      bufferCoversRise: bufferCoversRise(p.bufferBps),
    })),
    presetsByMarket: Object.fromEntries(MARKETS.map((m) => [m, presetsForMarket(m).map((p) => p.id)])),
    defaultPreset: DEFAULT_PRESET_BY_MARKET.SOL,
    defaultPresetByMarket: DEFAULT_PRESET_BY_MARKET,
    fees: FEES,
    rules: [
      ...describeFundingRules(cfg.fundingRules),
      `Keeps the USDC buffer of the safety level you pick (${levels('SOL').join(', ')}; ${levels('HYPE').join(' or ')} on HYPE), never below ${pctBps(BUFFER_FLOOR_BPS)} or above ${pctBps(BUFFER_CAP_BPS)}. The level is locked while the agent runs.`,
      cfg.rebalance.mode === 'backtest-band'
        ? `Rebalances at most once a day when the position drifts more than ${pctBps(cfg.rebalance.bandBps)} from its target, and at once if the buffer runs out.`
        : 'Rebalances when the buffer falls well below its target.',
    ],
    risks: [
      'Funding can fall or turn negative. The agent then waits in USDC and earns nothing.',
      'Past funding does not predict future funding. Backtest figures are history, not an expected return.',
      'In a sharp rally the buffer can run out before the agent rebalances; Phoenix can then sell part of your spot collateral and the position stops being neutral.',
      'Every entry, exit, swap and rebalance costs fees. Leaving soon after entering can lose money.',
      '4lpha sets a slippage limit on every swap; the chain does not enforce it.',
      'Phoenix, Jupiter and Solana can fail or change their rules, discounts and limits.',
    ],
    permissions: [
      { kind: 'allow', text: 'Trade one perpetual market you choose on Phoenix from your account.' },
      { kind: 'allow', text: "Swap between USDC and that market's spot collateral inside your Phoenix account." },
      { kind: 'deny', text: 'Withdraw funds from your Phoenix account. Only your wallet can.' },
      { kind: 'info', text: 'You can revoke this at any time, on-chain, from your wallet.' },
    ],
  };
}

// docs/specs/grid.md: a free range or a quick pick, each shown with its measured distribution (1x only, RULED 2026-12-04).
function grid(flags: FeatureFlags, agentMaxMicro: bigint | null = null): StrategyView {
  const pct = (bps: number) => `${+(bps / 100).toFixed(2)} %`;
  return {
    id: 'grid',
    name: 'Grid',
    enabled: isStrategyEnabled('grid', flags),
    tagline: 'Places buy and sell orders across a price range you set, with stops outside the range.',
    markets: MARKETS,
    defaultMarket: 'SOL',
    minAmountMicro: MIN_AMOUNT_MICRO.toString(),
    // The server's agent ceiling (AGENT_MAX_USDC) when it is below the strategy maximum.
    maxAmountMicro: (agentMaxMicro !== null && agentMaxMicro < MAX_AMOUNT_MICRO ? agentMaxMicro : MAX_AMOUNT_MICRO).toString(),
    presets: GRID_PRESETS.map((p) => ({ id: p.id, label: p.label, params: { halfWidthBps: p.halfWidthBps, levelsPerSide: p.levelsPerSide } })),
    presetsByMarket: Object.fromEntries(MARKETS.map((m) => [m, GRID_PRESETS.map((p) => p.id)])),
    defaultPreset: DEFAULT_GRID_PRESET,
    defaultPresetByMarket: Object.fromEntries(MARKETS.map((m) => [m, DEFAULT_GRID_PRESET])),
    fees: FEES,
    rules: [
      `You set the lower and upper price and the number of grids (${MIN_GRID_COUNT} to ${MAX_GRID_COUNT}), or pick a range centred on the price: ${GRID_PRESETS.map((p) => `${p.label} +/- ${pct(p.halfWidthBps)} with ${2 * p.levelsPerSide} grids`).join('; ')}.`,
      'Buys rest below the price and sells above it; the grid line nearest the price stays empty.',
      'After a buy fills it places a sell one step higher, and after a sell fills it places a buy one step lower.',
      `Stops sit below and above the range (by default ${STOP_STEPS} steps beyond each edge). If the price reaches one, it cancels the orders, closes the position at market and waits for you. It does not restart by itself.`,
      `Orders together use ${GRID_LEVERAGE_OPTIONS.join(' or ')}x your amount, so the position can reach about half of your amount, long or short.`,
      'Swaps stay off for a Grid account.',
    ],
    risks: [
      'In the backtest most 30-day windows lost a little, narrow ranges almost always stopped out, and trends out of the range cost more than the grid earned.',
      'The stop closes at market: in a fast move the loss can be larger than the estimate.',
      'Funding is paid on the position while it is open and is not in the loss estimate.',
      'Backtest figures are history, not an expected return.',
      'Phoenix and Solana can fail or change their rules and limits.',
    ],
    permissions: [
      { kind: 'allow', text: 'Place, cancel and close orders on one perpetual market you choose, from your Phoenix account.' },
      { kind: 'deny', text: 'Swap your collateral.' },
      { kind: 'info', text: 'Do not trade by hand in your main Phoenix account while the agent runs.' },
      { kind: 'deny', text: 'Withdraw funds from your Phoenix account. Only your wallet can.' },
      { kind: 'info', text: 'You can revoke this at any time, on-chain, from your wallet.' },
    ],
  };
}

// docs/specs/regime-switch-worker.md: Smart Switch. The start transaction is Grid's (swaps off); the owner signs each
// Arbitrage swap. The safety levels are Neutral Carry's.
function regime(flags: FeatureFlags, agentMaxMicro: bigint | null = null): StrategyView {
  return {
    id: 'regime',
    name: 'Smart Switch',
    enabled: isStrategyEnabled('regime', flags),
    tagline: 'Runs a grid in a range, Arbitrage in a trend with funding, and waits in USDC otherwise.',
    markets: MARKETS,
    defaultMarket: 'SOL',
    minAmountMicro: MIN_AMOUNT_MICRO.toString(),
    // The server's agent ceiling (AGENT_MAX_USDC) when it is below the strategy maximum, as Grid.
    maxAmountMicro: (agentMaxMicro !== null && agentMaxMicro < MAX_AMOUNT_MICRO ? agentMaxMicro : MAX_AMOUNT_MICRO).toString(),
    presets: BUFFER_PRESETS.map((p) => ({ id: p.id, label: p.label, params: { bufferBps: p.bufferBps }, bufferCoversRise: bufferCoversRise(p.bufferBps) })),
    presetsByMarket: Object.fromEntries(MARKETS.map((m) => [m, presetsForMarket(m).map((p) => p.id)])),
    defaultPreset: DEFAULT_PRESET_BY_MARKET.SOL,
    defaultPresetByMarket: DEFAULT_PRESET_BY_MARKET,
    fees: FEES,
    rules: [
      ...describeRegimeRules(),
      'The grid is rebuilt at each start from the price and the ATR, with fewer grids when the amount is small, and stops two steps outside.',
      'Neutral Carry mode needs your signature for each swap. Until you sign, the agent waits in USDC.',
    ],
    risks: [
      'In the 2023 to 2026 backtest it stayed below Neutral Carry alone.',
      'Each switch costs fees, and a grid stop closes at market.',
      'Backtest figures are history, not an expected return.',
      'Phoenix and Solana can fail or change their rules and limits.',
    ],
    permissions: [
      { kind: 'allow', text: 'Trade one perpetual market you choose from your main Phoenix account.' },
      { kind: 'deny', text: 'Swap your collateral. You sign each swap yourself.' },
      { kind: 'deny', text: 'Withdraw funds from your Phoenix account. Only your wallet can.' },
      { kind: 'info', text: 'Do not trade by hand in your main Phoenix account while the agent runs.' },
      { kind: 'info', text: 'You can revoke this at any time, on-chain, from your wallet.' },
    ],
  };
}

// docs/specs/futures-dca.md: seven named ladders or a custom shape, each shown with its own distribution (rulings of 2026-12-06).
function futuresDca(flags: FeatureFlags, agentMaxMicro: bigint | null = null): StrategyView {
  const p = (bps: number) => `${+(bps / 100).toFixed(2)} %`;
  return {
    id: 'futures-dca',
    name: 'Futures DCA',
    enabled: isStrategyEnabled('futures-dca', flags),
    tagline: 'Opens a long or a short, adds equal orders as the price moves against it, and takes profit from the average entry.',
    markets: MARKETS,
    defaultMarket: 'SOL',
    minAmountMicro: DCA_MIN_AMOUNT_MICRO.toString(),
    // The server's agent ceiling (AGENT_MAX_USDC) when it is below the strategy maximum, as Grid.
    maxAmountMicro: (agentMaxMicro !== null && agentMaxMicro < DCA_MAX_AMOUNT_MICRO ? agentMaxMicro : DCA_MAX_AMOUNT_MICRO).toString(),
    presets: DCA_SHAPES.map((s) => ({ id: s.id, label: s.label, params: { nativeLeverage: s.nativeLeverage, stepBps: s.stepBps, stepScalePct: s.stepScalePct,
      adds: s.adds, baseWeight: s.baseWeight, addWeight: s.addWeight, takeProfitBps: s.takeProfitBps, stopLossBps: s.stopLossBps } })),
    presetsByMarket: Object.fromEntries(MARKETS.map((m) => [m, DCA_SHAPES.map((s) => s.id)])),
    defaultPreset: 'balanced',
    defaultPresetByMarket: Object.fromEntries(MARKETS.map((m) => [m, 'balanced'])),
    fees: FEES,
    rules: [
      `You pick the market, long or short, ${DCA_LEVERAGE_OPTIONS.join(', ')}x, and a shape: ${DCA_SHAPES.map((s) => s.label).join(', ')}, or your own steps, take profit and stop.`,
      'A round opens a base order at market with a take profit and a stop loss attached, then rests add orders of the same margin as the price moves against it. There is no martingale.',
      'After each add fills, the take profit and the stop are moved to the new average entry.',
      `The take profit closes the round; after a ${COOLDOWN_MS / 1000} s cooldown the next round opens, sized from the result.`,
      'A stop loss closes everything and ends the agent. You deploy again to continue.',
      'A round that ends with a loss after a late add, or a deposit or withdrawal while it runs, holds the agent for review.',
      `Steps from ${p(SHAPE_BOUNDS.stepBps.min)} to ${p(SHAPE_BOUNDS.stepBps.max)}, take profit from ${p(SHAPE_BOUNDS.takeProfitBps.min)} to ${p(SHAPE_BOUNDS.takeProfitBps.max)}, stop from ${p(SHAPE_BOUNDS.stopLossBps.min)} to ${p(SHAPE_BOUNDS.stopLossBps.max)}.`,
      'Swaps stay off for a Futures DCA account.',
    ],
    risks: [
      "In Codex's research only one shape (ETH short with 3 % steps and a 1.5 % take profit) passed training and validation; most settings lost money in the median month.",
      'The pattern is many small wins and occasional large losses: the stop loss can take most of a month of gains, and in a fast move the loss can be larger than the estimate.',
      'Funding is paid on the position while it is open and is not in the loss estimate.',
      'Backtest figures are history, not an expected return.',
      'Phoenix and Solana can fail or change their rules and limits.',
    ],
    permissions: [
      { kind: 'allow', text: 'Place, cancel and close orders on one perpetual market you choose, from your Phoenix account.' },
      { kind: 'deny', text: 'Swap your collateral.' },
      { kind: 'info', text: 'Do not trade by hand, deposit or withdraw in your main Phoenix account while the agent runs.' },
      { kind: 'deny', text: 'Withdraw funds from your Phoenix account. Only your wallet can.' },
      { kind: 'info', text: 'You can revoke this at any time, on-chain, from your wallet.' },
    ],
  };
}

export function strategyCatalog(flags: FeatureFlags, agentMaxMicro: bigint | null = null): StrategyView[] {
  return [neutralCarry(flags, agentMaxMicro), grid(flags, agentMaxMicro), regime(flags, agentMaxMicro), futuresDca(flags, agentMaxMicro)];
}
