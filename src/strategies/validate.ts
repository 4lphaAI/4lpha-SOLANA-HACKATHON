// The draft validator: POST /v1/drafts/validate now, POST /v1/deploy/prepare later (same function).
// FULL-CHAIN ITEM: unreviewed. Never signs, stores or reserves anything. Every number it returns is built by
// code from the user's own inputs and live venue data; nothing comes from an LLM.
import type { FeatureFlags } from '../config/env.ts';
import { isMarket, isStrategyId, MARKETS, type Market } from '../domain/markets.ts';
import { AppError } from '../http/envelope.ts';
import { numberToDecimal, parseScaled, parseUInt, usdcForText } from '../lib/decimal.ts';
import type { FundingPoint } from '../venue/phoenix/types.ts';
import { isStrategyEnabled, type Permission } from './catalog.ts';
import { checkCaps } from './neutral-carry/caps.ts';
import {
  DEFAULT_NEUTRAL_CARRY,
  DEFAULT_PRESET_BY_MARKET,
  findPreset,
  MAX_AMOUNT_MICRO,
  MAX_MARK_ORACLE_DEVIATION_BPS,
  MAX_PRICE_AGE_MS,
  MIN_AMOUNT_MICRO,
  type NeutralCarryConfig,
} from './neutral-carry/config.ts';
import { decideFunding } from './neutral-carry/funding-rules.ts';
import { bufferCoversRise, sizeEntry } from './neutral-carry/sizing.ts';
import { validateGrid, type GridSimRequest, type GridValidationResult } from './grid/validate.ts';
import type { GridDistributionRow } from './grid/backtest.ts';
import type { MarketSnapshot } from '../services/market-data.ts';
import { validateFuturesDca, type DcaSimulation, type DcaValidationResult } from './futures-dca/validate.ts';
import type { DcaSimSetup } from './futures-dca/simulate.ts';
import { validateRegime, type RegimeValidationResult } from './regime/validate.ts';
import type { CandleBar } from '../venue/phoenix/types.ts';

const HOUR_MS = 3_600_000;

export interface FieldError {
  readonly field: string;
  readonly rule: string;
  readonly message: string;
  readonly nearestValid?: string;
}

export interface NormalizedDraft {
  readonly strategyId: 'neutral-carry';
  readonly market: Market;
  readonly preset: string;
  readonly params: { readonly bufferBps: number };
  readonly amountMicro: string;
}

export interface DraftEstimate {
  readonly markPrice: string;
  readonly baseQty: string;
  readonly collateralSymbol: string;
  readonly spotNotionalMicro: string;
  readonly bufferMicro: string;
  readonly bufferCoversRise: string;
  /** Phoenix 7-day average funding, annualised, labelled "now" by the UI; null when the history is too thin. */
  readonly fundingApr7d: string | null;
  readonly fundingRuleNow: 'enter' | 'stay_out';
  readonly asOf: string;
}

export type ValidationResult =
  | {
      readonly ok: true;
      readonly errors: readonly [];
      readonly normalized: NormalizedDraft;
      readonly summary: readonly string[];
      readonly permissions: readonly Permission[];
      readonly minimums: { readonly amountMicro: string };
      readonly warnings: readonly string[];
      readonly estimate: DraftEstimate;
    }
  | { readonly ok: false; readonly errors: readonly FieldError[] };

export interface ValidationContext {
  readonly flags: FeatureFlags;
  /** AGENT_MAX_USDC: the server's agent ceiling (Grid and Neutral Carry), or null. */
  readonly agentMaxMicro?: bigint | null;
  readonly nowMs: number;
  /** Live venue data; throws (VenueError) when unavailable, and validation then fails closed. */
  snapshot(market: Market): Promise<MarketSnapshot | undefined>;
  phoenixFunding(market: Market, fromMs: number, toMs: number): Promise<readonly FundingPoint[]>;
  /** Deposits of active 4lpha agents in the market (the 4lpha-wide cap). */
  platformUsedMicro(market: Market): Promise<bigint>;
  /** Allocations of active Grid agents in the market; when absent, Grid counts every strategy's (conservative). */
  gridPlatformUsedMicro?(market: Market): Promise<bigint>;
  /** Simulates a free Grid range on the stored history; absent or undefined means no distribution (Grid refuses). */
  simulateGrid?(market: Market, req: GridSimRequest): GridDistributionRow | undefined;
  /** Futures DCA: the distribution of exactly the setting on the stored history; absent means Futures DCA refuses. */
  simulateDca?(market: Market, setup: DcaSimSetup): DcaSimulation | undefined;
  /** Smart Switch: Phoenix 1h candles for the classifier window; absent means no regime "now". */
  regimeCandles?(market: Market, fromMs: number, toMs: number): Promise<readonly CandleBar[]>;
  /** Balance of the market's collateral already in the owner's main account; 0 when not known (drafts). */
  readonly traderSpotAtoms?: bigint;
  readonly config?: NeutralCarryConfig;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const fail = (errors: FieldError[]): ValidationResult => ({ ok: false, errors });

export async function validateDraft(body: unknown, ctx: ValidationContext): Promise<ValidationResult> {
  if (!isRecord(body)) return fail([{ field: 'body', rule: 'type', message: 'Send a JSON object.' }]);
  const { strategyId } = body;
  if (!isStrategyId(strategyId)) {
    return fail([{ field: 'strategyId', rule: 'enum', message: 'Pick a strategy.', nearestValid: 'neutral-carry' }]);
  }
  if (!isStrategyEnabled(strategyId, ctx.flags)) throw new AppError('strategy_disabled');
  if (strategyId !== 'neutral-carry') throw new AppError('not_implemented', 'This strategy cannot be checked yet.');
  return validateNeutralCarry(body, ctx);
}

/**
 * POST /v1/drafts/validate and the deploy re-validation: Futures DCA drafts go to the Futures DCA validator
 * (docs/specs/futures-dca.md section 8.1), everything else to validateAnyDraft, unchanged. The flag and kill-switch
 * check comes first. The cap counts every strategy's allocations until the store splits them.
 */
export async function validateStrategyDraft(body: unknown, ctx: ValidationContext): Promise<ValidationResult | GridValidationResult | DcaValidationResult | RegimeValidationResult> {
  // Smart Switch (docs/specs/regime-switch-worker.md section 3).
  if (isRecord(body) && body.strategyId === 'regime') {
    if (!isStrategyEnabled('regime', ctx.flags)) throw new AppError('strategy_disabled');
    return validateRegime(body, {
      nowMs: ctx.nowMs,
      snapshot: (m) => ctx.snapshot(m),
      phoenixFunding: (m, f, t) => ctx.phoenixFunding(m, f, t),
      ...(ctx.regimeCandles ? { candles: ctx.regimeCandles } : {}),
      platformUsedMicro: (m) => ctx.platformUsedMicro(m),
      assertPricesUsable,
      ...(ctx.agentMaxMicro ? { maxAmountMicro: ctx.agentMaxMicro } : {}),
    });
  }
  if (isRecord(body) && body.strategyId === 'futures-dca') {
    if (!isStrategyEnabled('futures-dca', ctx.flags)) throw new AppError('strategy_disabled');
    return validateFuturesDca(body, {
      nowMs: ctx.nowMs,
      snapshot: (m) => ctx.snapshot(m),
      dcaPlatformUsedMicro: (m) => ctx.platformUsedMicro(m),
      assertPricesUsable,
      ...(ctx.simulateDca ? { simulateDca: ctx.simulateDca } : {}),
      ...(ctx.agentMaxMicro ? { maxAmountMicro: ctx.agentMaxMicro } : {}),
    });
  }
  return validateAnyDraft(body, ctx);
}

/**
 * POST /v1/drafts/validate: Grid drafts go to the Grid validator (docs/specs/grid.md section 6), everything
 * else to validateDraft. The flag and kill-switch check comes first for every strategy.
 */
export async function validateAnyDraft(body: unknown, ctx: ValidationContext): Promise<ValidationResult | GridValidationResult> {
  if (isRecord(body) && body.strategyId === 'grid') {
    if (!isStrategyEnabled('grid', ctx.flags)) throw new AppError('strategy_disabled');
    return validateGrid(body, {
      nowMs: ctx.nowMs,
      snapshot: (m) => ctx.snapshot(m),
      gridPlatformUsedMicro: (m) => (ctx.gridPlatformUsedMicro ? ctx.gridPlatformUsedMicro(m) : ctx.platformUsedMicro(m)),
      assertPricesUsable,
      ...(ctx.simulateGrid ? { simulateGrid: ctx.simulateGrid } : {}),
      ...(ctx.agentMaxMicro ? { maxAmountMicro: ctx.agentMaxMicro } : {}),
    });
  }
  return validateDraft(body, ctx);
}

async function validateNeutralCarry(body: Record<string, unknown>, ctx: ValidationContext): Promise<ValidationResult> {
  const cfg = ctx.config ?? DEFAULT_NEUTRAL_CARRY;
  const errors: FieldError[] = [];

  const market = body.market;
  if (!isMarket(market)) {
    errors.push({ field: 'market', rule: 'enum', message: `Pick one of ${MARKETS.join(', ')}.`, nearestValid: 'SOL' });
  }

  const presetId = body.preset;
  const preset = typeof presetId === 'string' ? findPreset(presetId) : undefined;
  if (isMarket(market)) {
    if (!preset || !preset.markets.includes(market)) {
      errors.push({
        field: 'preset',
        rule: 'enum',
        message: `Pick a safety level offered for ${market}.`,
        nearestValid: DEFAULT_PRESET_BY_MARKET[market],
      });
    }
  }

  const params = body.params ?? {};
  if (!isRecord(params)) {
    errors.push({ field: 'params', rule: 'type', message: 'params must be an object.' });
  } else {
    for (const key of Object.keys(params)) {
      if (key !== 'bufferBps') errors.push({ field: `params.${key}`, rule: 'unknown', message: `Unknown setting ${key}.` });
    }
    if (params.bufferBps !== undefined && preset && params.bufferBps !== preset.bufferBps) {
      errors.push({
        field: 'params.bufferBps',
        rule: 'preset_mismatch',
        message: 'The buffer is set by the safety level.',
        nearestValid: String(preset.bufferBps),
      });
    }
  }

  const amount = parseUInt(body.amountMicro);
  // The server's agent ceiling (AGENT_MAX_USDC), when below the strategy maximum, as for Grid.
  const capped = ctx.agentMaxMicro !== undefined && ctx.agentMaxMicro !== null && ctx.agentMaxMicro < MAX_AMOUNT_MICRO;
  const maxAmount = capped ? ctx.agentMaxMicro! : MAX_AMOUNT_MICRO;
  if (amount === null) {
    errors.push({ field: 'amountMicro', rule: 'type', message: 'The amount must be a whole number of micro-USDC.' });
  } else if (amount < MIN_AMOUNT_MICRO) {
    errors.push({ field: 'amountMicro', rule: 'min', message: `The minimum is ${usdcForText(MIN_AMOUNT_MICRO)} USDC.`, nearestValid: MIN_AMOUNT_MICRO.toString() });
  } else if (amount > maxAmount) {
    errors.push({ field: 'amountMicro', rule: 'max', message: `The maximum${capped ? ' on this server' : ''} is ${usdcForText(maxAmount)} USDC.`, nearestValid: maxAmount.toString() });
  }

  if (errors.length > 0 || !isMarket(market) || !preset || amount === null) return fail(errors);

  // Live checks. Any venue failure propagates (fail closed): never ok without the cap checks.
  const snap = await ctx.snapshot(market);
  if (!snap) throw new AppError('venue_unavailable');
  const collateral = snap.collateral;
  if (!collateral) {
    return fail([{ field: 'market', rule: 'collateral_unavailable', message: `Phoenix does not accept ${market} as collateral right now.` }]);
  }
  assertPricesUsable(snap, ctx.nowMs);
  const sized = sizeEntry({
    depositMicro: amount,
    bufferBps: preset.bufferBps,
    markPrice: snap.stats.markPrice,
    baseLotsDecimals: snap.venueMarket.baseLotsDecimals,
    collateralDecimals: collateral.decimals,
  });
  if (!sized.ok) {
    if (sized.reason === 'zero_lots') {
      return fail([{ field: 'amountMicro', rule: 'too_small_for_lot', message: `This amount is below Phoenix's smallest ${market} order.` }]);
    }
    throw new AppError('venue_unavailable');
  }
  const plan = sized.plan;
  const capIssues = checkCaps({
    market,
    plan,
    venueMarket: snap.venueMarket,
    collateral,
    traderSpotAtoms: ctx.traderSpotAtoms ?? 0n,
    platformUsedMicro: await ctx.platformUsedMicro(market),
  });
  if (capIssues.length > 0) return fail(capIssues.map((c) => ({ ...c })));

  const funding = await ctx.phoenixFunding(market, ctx.nowMs - 8 * 24 * HOUR_MS, ctx.nowMs);
  const evaln = decideFunding(funding, ctx.nowMs, { inTrade: false, lastExitAtMs: null }, cfg.fundingRules);
  const apr7d = evaln.averages.d7.apr;

  const warnings: string[] = [];
  if (evaln.decision.action === 'stay_out') {
    warnings.push(
      evaln.decision.reason === 'below_entry' && apr7d !== null
        ? `Funding is below the entry rule now (7-day average ${pct(apr7d)} a year). The agent will hold USDC until it rises.`
        : 'Phoenix funding history is too thin to apply the entry rule now. The agent will hold USDC until it can.',
    );
  }
  if (cfg.rebalance.mode === 'backtest-band') {
    const b = preset.bufferBps / 10_000;
    const used = ((1 - b) * (cfg.rebalance.bandBps / 10_000)) / b;
    if (used > 0.5) {
      warnings.push(
        `At this safety level, a ${pct(cfg.rebalance.bandBps / 10_000)} price rise uses about ${Math.round(used * 100)} % of the buffer before the daily rebalance check.`,
      );
    }
  }

  const coll = collateral.symbol;
  const bufferPct = `${+(preset.bufferBps / 100).toFixed(2)} %`;
  const targetBufferMicro = (amount * BigInt(preset.bufferBps)) / 10_000n;
  return {
    ok: true,
    errors: [],
    normalized: { strategyId: 'neutral-carry', market, preset: preset.id, params: { bufferBps: preset.bufferBps }, amountMicro: amount.toString() },
    summary: [
      `Swaps about ${usdcForText(plan.spotNotionalMicro)} USDC into ${coll} inside your Phoenix account.`,
      `Shorts the same amount, about ${plan.baseQty} ${market}, on the ${market} perpetual.`,
      `Keeps about ${usdcForText(plan.bufferMicro)} USDC as a safety buffer (${bufferPct} level).`,
      'Amounts follow the price when the agent enters, and it enters only when the funding rule allows.',
    ],
    permissions: [
      { kind: 'allow', text: `Trade the ${market} perpetual on Phoenix from your main Phoenix account.` },
      { kind: 'allow', text: `Swap between USDC and ${coll} inside your Phoenix account. 4lpha sets a slippage limit on every swap; the chain does not enforce it.` },
      { kind: 'allow', text: `Keep at least ${usdcForText(targetBufferMicro)} USDC of your deposit as a safety buffer.` },
      { kind: 'deny', text: 'Withdraw funds from your Phoenix account. Only your wallet can.' },
      { kind: 'info', text: 'You can revoke this at any time, on-chain, from your wallet.' },
      { kind: 'info', text: 'Do not trade by hand in your main Phoenix account while the agent runs.' },
    ],
    minimums: { amountMicro: MIN_AMOUNT_MICRO.toString() },
    warnings,
    estimate: {
      markPrice: snap.stats.markPrice,
      baseQty: plan.baseQty,
      collateralSymbol: coll,
      spotNotionalMicro: plan.spotNotionalMicro.toString(),
      bufferMicro: plan.bufferMicro.toString(),
      bufferCoversRise: bufferCoversRise(preset.bufferBps),
      fundingApr7d: apr7d === null ? null : numberToDecimal(apr7d, 4),
      fundingRuleNow: evaln.decision.action === 'enter' ? 'enter' : 'stay_out',
      asOf: snap.stats.asOf,
    },
  };
}

/** Sizing uses only fresh prices whose mark and oracle agree (RULED 2026-12-03, config.ts); else fail closed. */
export function assertPricesUsable(snap: MarketSnapshot, nowMs: number): void {
  const asOf = Date.parse(snap.stats.asOf);
  if (!Number.isFinite(asOf) || nowMs - asOf > MAX_PRICE_AGE_MS) {
    throw new AppError('venue_unavailable', 'Phoenix prices are out of date right now. Try again shortly.');
  }
  const mark = parseScaled(snap.stats.markPrice, 8);
  const oracle = parseScaled(snap.stats.oraclePrice, 8);
  if (mark === null || oracle === null || mark <= 0n || oracle <= 0n) throw new AppError('venue_unavailable');
  const dev = ((mark > oracle ? mark - oracle : oracle - mark) * 10_000n) / oracle;
  if (dev > BigInt(MAX_MARK_ORACLE_DEVIATION_BPS)) {
    throw new AppError('venue_unavailable', 'Phoenix mark and oracle prices disagree right now. Try again shortly.');
  }
}

function pct(x: number): string {
  return `${+(x * 100).toFixed(2)} %`;
}
