// The Grid branch of the draft validator (POST /v1/drafts/validate now, POST /v1/deploy/prepare later).
// FULL-CHAIN ITEM: under review (docs/specs/grid.md section 6). Never signs, stores or reserves anything. Every
// number it returns is built by code from the user's inputs and live venue data; nothing comes from an LLM.
//
// A draft names either a preset (a quick pick centred on the mark) or a free range (lower, upper, grid count),
// optional stop prices, and the amount. The result is normalized to absolute prices: that is what the user
// approves and what the agent later trades.
import { isMarket, MARKETS, type Market } from '../../domain/markets.ts';
import { AppError } from '../../http/envelope.ts';
import { maxBig, parseScaled, parseUInt, ratioToDecimal, USDC_DECIMALS, usdcForText } from '../../lib/decimal.ts';
import type { MarketSnapshot } from '../../services/market-data.ts';
import type { Permission } from '../catalog.ts';
import { MAX_AMOUNT_MICRO, MIN_AMOUNT_MICRO } from '../neutral-carry/config.ts';
import { gridDistribution, type GridDistributionRow } from './backtest.ts';
import { checkGridCaps } from './caps.ts';
import { DEFAULT_GRID_LEVERAGE, DEFAULT_GRID_PRESET, findGridPreset, GRID_LEVERAGE_OPTIONS, GRID_PRESETS, MAX_GRID_COUNT, MIN_GRID_COUNT, type GridPresetId } from './config.ts';
import { lotsToQty, minAmountForOneLot, planGridCustom, planGridPreset, ticksToUsd, type GridPlan, type GridPlanFailure, type GridPlanResult } from './plan.ts';

export interface GridFieldError {
  readonly field: string;
  readonly rule: string;
  readonly message: string;
  readonly nearestValid?: string;
}

export interface GridNormalizedDraft {
  readonly strategyId: 'grid';
  readonly market: Market;
  /** The quick pick the range came from, or null for a free range. */
  readonly preset: GridPresetId | null;
  /** Absolute prices (USD decimals) the user approves. */
  readonly range: { readonly lowerPrice: string; readonly upperPrice: string; readonly gridCount: number };
  readonly stops: { readonly lowerPrice: string; readonly upperPrice: string };
  readonly params: { readonly leverage: number };
  readonly amountMicro: string;
}

export interface GridEstimate {
  readonly markPrice: string;
  readonly lowerPrice: string;
  readonly upperPrice: string;
  readonly stepPrice: string;
  readonly stepBps: string;
  readonly stopLowerPrice: string;
  readonly stopUpperPrice: string;
  readonly buyOrders: number;
  readonly sellOrders: number;
  readonly qtyPerOrder: string;
  readonly maxLongQty: string;
  readonly maxShortQty: string;
  /** Loss if the price runs through the range to a stop and the position closes there, excluding funding. */
  readonly worstLossAtStopMicro: string;
  /** The same as a decimal fraction of the amount. */
  readonly worstLossAtStopShare: string;
  /** The measured distribution for exactly this market, range, stops and leverage. */
  readonly distribution: GridDistributionRow;
  readonly asOf: string;
}

export type GridValidationResult =
  | {
      readonly ok: true;
      readonly errors: readonly [];
      readonly normalized: GridNormalizedDraft;
      readonly summary: readonly string[];
      readonly permissions: readonly Permission[];
      readonly minimums: { readonly amountMicro: string };
      readonly warnings: readonly string[];
      readonly estimate: GridEstimate;
    }
  | { readonly ok: false; readonly errors: readonly GridFieldError[] };

/** What the simulator needs (docs/specs/grid.md section 7): line and stop prices as ratios of the mark. */
export interface GridSimRequest {
  readonly lineRatios: readonly number[];
  readonly emptySlot: number;
  readonly stopLowerRatio: number;
  readonly stopUpperRatio: number;
  readonly leverage: number;
  readonly maxLeverage: number;
}

export interface GridValidationContext {
  readonly nowMs: number;
  snapshot(market: Market): Promise<MarketSnapshot | undefined>;
  /** Allocations of active 4lpha Grid agents in the market. */
  gridPlatformUsedMicro(market: Market): Promise<bigint>;
  /** The shared price check (fresh, mark near oracle); throws AppError('venue_unavailable') otherwise. */
  assertPricesUsable(snap: MarketSnapshot, nowMs: number): void;
  /** Simulates a free range on the stored history; undefined when no history is loaded for the market. */
  simulateGrid?(market: Market, req: GridSimRequest): GridDistributionRow | undefined;
  /** The server's agent ceiling (AGENT_MAX_USDC), when below the strategy maximum. */
  readonly maxAmountMicro?: bigint | null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const fail = (errors: GridFieldError[]): GridValidationResult => ({ ok: false, errors });
const pctText = (share: string) => `${+(Number(share) * 100).toFixed(2)} %`;
const isPrice = (v: unknown): v is string => typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) && parseScaled(v, USDC_DECIMALS) !== null;

const PLAN_ERRORS: Partial<Record<GridPlanFailure, GridFieldError>> = {
  bad_range: { field: 'range', rule: 'bad_range', message: 'The upper price must be above the lower price.' },
  step_too_small: { field: 'range', rule: 'step_too_small', message: 'The grid steps are too small for this range. Use fewer grids or a wider range.' },
  mark_out_of_range: { field: 'range', rule: 'mark_out_of_range', message: 'The current price must be inside the range, with at least one grid line on each side.' },
  bad_stop: { field: 'stops', rule: 'bad_stop', message: 'The lower stop must be below the range and the upper stop above it.' },
  stop_not_positive: { field: 'stops', rule: 'stop_not_positive', message: 'The lower stop must be above zero.' },
};

export async function validateGrid(body: Record<string, unknown>, ctx: GridValidationContext): Promise<GridValidationResult> {
  const errors: GridFieldError[] = [];
  const known = new Set(['strategyId', 'market', 'preset', 'range', 'stops', 'params', 'amountMicro']);
  for (const key of Object.keys(body)) if (!known.has(key)) errors.push({ field: key, rule: 'unknown', message: `Unknown field ${key}.` });

  const market = body.market;
  if (!isMarket(market)) errors.push({ field: 'market', rule: 'enum', message: `Pick one of ${MARKETS.join(', ')}.`, nearestValid: 'SOL' });

  // Exactly one of preset or range.
  const hasPreset = body.preset !== undefined && body.preset !== null;
  const hasRange = body.range !== undefined && body.range !== null;
  const preset = hasPreset ? findGridPreset(body.preset) : undefined;
  let range: { lowerPrice: string; upperPrice: string; gridCount: number } | undefined;
  if (hasPreset === hasRange) {
    errors.push({ field: 'range', rule: 'one_of', message: 'Pick a preset or enter a range, not both.', nearestValid: DEFAULT_GRID_PRESET });
  } else if (hasPreset && !preset) {
    errors.push({ field: 'preset', rule: 'enum', message: `Pick a preset: ${GRID_PRESETS.map((p) => p.id).join(', ')}.`, nearestValid: DEFAULT_GRID_PRESET });
  } else if (hasRange) {
    const r = body.range;
    if (!isRecord(r) || !isPrice(r.lowerPrice) || !isPrice(r.upperPrice) || typeof r.gridCount !== 'number' || !Number.isSafeInteger(r.gridCount)) {
      errors.push({ field: 'range', rule: 'type', message: 'Enter the lower and upper prices as decimal strings and the grid count as a whole number.' });
    } else if (r.gridCount < MIN_GRID_COUNT || r.gridCount > MAX_GRID_COUNT) {
      errors.push({
        field: 'range.gridCount',
        rule: 'range',
        message: `Use between ${MIN_GRID_COUNT} and ${MAX_GRID_COUNT} grids.`,
        nearestValid: String(Math.min(Math.max(r.gridCount, MIN_GRID_COUNT), MAX_GRID_COUNT)),
      });
    } else {
      range = { lowerPrice: r.lowerPrice, upperPrice: r.upperPrice, gridCount: r.gridCount };
    }
  }

  let stops: { lowerPrice?: string; upperPrice?: string } = {};
  if (body.stops !== undefined && body.stops !== null) {
    const s = body.stops;
    if (!isRecord(s)) {
      errors.push({ field: 'stops', rule: 'type', message: 'stops must be an object.' });
    } else {
      for (const key of Object.keys(s)) if (key !== 'lowerPrice' && key !== 'upperPrice') errors.push({ field: `stops.${key}`, rule: 'unknown', message: `Unknown setting ${key}.` });
      if (s.lowerPrice !== undefined && !isPrice(s.lowerPrice)) errors.push({ field: 'stops.lowerPrice', rule: 'type', message: 'Enter the stop as a decimal string.' });
      if (s.upperPrice !== undefined && !isPrice(s.upperPrice)) errors.push({ field: 'stops.upperPrice', rule: 'type', message: 'Enter the stop as a decimal string.' });
      stops = { ...(isPrice(s.lowerPrice) ? { lowerPrice: s.lowerPrice } : {}), ...(isPrice(s.upperPrice) ? { upperPrice: s.upperPrice } : {}) };
    }
  }

  let leverage = DEFAULT_GRID_LEVERAGE;
  const params = body.params ?? {};
  if (!isRecord(params)) {
    errors.push({ field: 'params', rule: 'type', message: 'params must be an object.' });
  } else {
    for (const key of Object.keys(params)) if (key !== 'leverage') errors.push({ field: `params.${key}`, rule: 'unknown', message: `Unknown setting ${key}.` });
    if (params.leverage !== undefined) {
      if (typeof params.leverage !== 'number' || !GRID_LEVERAGE_OPTIONS.includes(params.leverage)) {
        errors.push({ field: 'params.leverage', rule: 'enum', message: `Grid uses ${GRID_LEVERAGE_OPTIONS.join(' or ')}x.`, nearestValid: String(DEFAULT_GRID_LEVERAGE) });
      } else {
        leverage = params.leverage;
      }
    }
  }

  const amount = parseUInt(body.amountMicro);
  const capped = ctx.maxAmountMicro !== undefined && ctx.maxAmountMicro !== null && ctx.maxAmountMicro < MAX_AMOUNT_MICRO;
  const maxAmount = capped ? ctx.maxAmountMicro! : MAX_AMOUNT_MICRO;
  if (amount === null) {
    errors.push({ field: 'amountMicro', rule: 'type', message: 'The amount must be a whole number of micro-USDC.' });
  } else if (amount < MIN_AMOUNT_MICRO) {
    errors.push({ field: 'amountMicro', rule: 'min', message: `The minimum is ${usdcForText(MIN_AMOUNT_MICRO)} USDC.`, nearestValid: MIN_AMOUNT_MICRO.toString() });
  } else if (amount > maxAmount) {
    errors.push({ field: 'amountMicro', rule: 'max', message: `The maximum${capped ? ' on this server' : ''} is ${usdcForText(maxAmount)} USDC.`, nearestValid: maxAmount.toString() });
  }
  if (errors.length > 0 || !isMarket(market) || amount === null || (!preset && !range)) return fail(errors);

  // Live checks. A venue failure propagates (fail closed).
  const snap = await ctx.snapshot(market);
  if (!snap) throw new AppError('venue_unavailable');
  ctx.assertPricesUsable(snap, ctx.nowMs);
  const vm = snap.venueMarket;
  if (vm.tickSize === undefined) throw new AppError('venue_unavailable');

  const common = {
    markPrice: snap.stats.markPrice,
    tickSize: vm.tickSize,
    baseLotsDecimals: vm.baseLotsDecimals,
    leverage,
    amountMicro: amount,
    ...(stops.lowerPrice !== undefined ? { stopLowerPrice: stops.lowerPrice } : {}),
    ...(stops.upperPrice !== undefined ? { stopUpperPrice: stops.upperPrice } : {}),
  };
  let planned: GridPlanResult;
  let gridCount: number;
  if (preset) {
    planned = planGridPreset({ ...common, halfWidthBps: preset.halfWidthBps, levelsPerSide: preset.levelsPerSide });
    gridCount = 2 * preset.levelsPerSide;
  } else if (range) {
    planned = planGridCustom({ ...common, lowerPrice: range.lowerPrice, upperPrice: range.upperPrice, gridCount: range.gridCount });
    gridCount = range.gridCount;
  } else {
    return fail(errors);
  }
  const markMicro = parseScaled(snap.stats.markPrice, USDC_DECIMALS) ?? 0n;
  const minAmount = maxBig(minAmountForOneLot(markMicro, gridCount, leverage, vm.baseLotsDecimals), MIN_AMOUNT_MICRO);

  if (!planned.ok) {
    if (planned.reason === 'zero_lots') {
      const fits = minAmount <= maxAmount;
      return fail([
        {
          field: 'amountMicro',
          rule: 'too_small_for_lot',
          message: fits
            ? `This grid needs at least ${usdcForText(minAmount)} USDC on ${market} for one Phoenix lot per order.`
            : `This grid needs more than the maximum amount on ${market} for one Phoenix lot per order. Use fewer grids.`,
          ...(fits ? { nearestValid: minAmount.toString() } : {}),
        },
      ]);
    }
    const mapped = PLAN_ERRORS[planned.reason];
    if (mapped) return fail([mapped]);
    throw new AppError('venue_unavailable');
  }
  const plan = planned.plan;

  const capIssues = checkGridCaps({ market, plan, venueMarket: vm, platformUsedMicro: await ctx.gridPlatformUsedMicro(market) });
  if (capIssues.length > 0) return fail(capIssues.map((c) => ({ ...c })));

  // The distribution of exactly this setting: the measured quick pick, or a simulation of the free range.
  const usesPresetRow = preset !== undefined && stops.lowerPrice === undefined && stops.upperPrice === undefined;
  const distribution = usesPresetRow
    ? gridDistribution(market, preset.id, leverage)
    : ctx.simulateGrid
      ? ctx.simulateGrid(market, simRequest(plan, vm.maxLeverage))
      : undefined;
  if (!distribution) {
    return fail([{ field: 'range', rule: 'distribution_unavailable', message: 'The backtest for this grid is not available right now, so it cannot be offered.' }]);
  }

  const worstShare = ratioToDecimal(plan.worstLossMicro, plan.amountMicro, 4);
  const lowerPrice = ticksToUsd(plan, plan.lowerTicks);
  const upperPrice = ticksToUsd(plan, plan.upperTicks);
  const stopLowerPrice = ticksToUsd(plan, plan.stopLowerTicks);
  const stopUpperPrice = ticksToUsd(plan, plan.stopUpperTicks);
  const qty = lotsToQty(plan, plan.lotsPerLevel);

  const warnings: string[] = [
    `If the price runs through the range to a stop, the loss is about ${usdcForText(plan.worstLossMicro)} USDC (${pctText(worstShare)} of the amount), excluding funding. A fast move can make it larger.`,
    `In the backtest's fast-move case the worst 30-day window lost ${pctText(String(-Number(distribution.stress.worst)))}.`,
  ];
  if (Number(distribution.stoppedShare) >= 0.75) {
    warnings.push(`In the backtest this grid stopped out in ${pctText(distribution.stoppedShare)} of 30-day windows on ${market}.`);
  }
  if (plan.buyLevels !== plan.sellLevels) {
    warnings.push(
      plan.sellLevels > plan.buyLevels
        ? 'The price sits low in this range: the grid starts with more sell orders, so it leans short as the price rises.'
        : 'The price sits high in this range: the grid starts with more buy orders, so it leans long as the price falls.',
    );
  }

  return {
    ok: true,
    errors: [],
    normalized: {
      strategyId: 'grid',
      market,
      preset: preset ? preset.id : null,
      range: { lowerPrice, upperPrice, gridCount: plan.gridCount },
      stops: { lowerPrice: stopLowerPrice, upperPrice: stopUpperPrice },
      params: { leverage },
      amountMicro: amount.toString(),
    },
    summary: [
      `Places ${plan.buyLevels} buy orders below and ${plan.sellLevels} sell orders above the ${market} price, between ${lowerPrice} and ${upperPrice} USD.`,
      `Each order is about ${qty} ${market}; after a buy fills it places a sell one step higher, and the reverse.`,
      `Closes everything at market and stops if the price reaches ${stopLowerPrice} or ${stopUpperPrice} USD, then waits for you.`,
      `The position can reach about ${lotsToQty(plan, plan.maxLongLots)} ${market} long or ${lotsToQty(plan, plan.maxShortLots)} ${market} short.`,
    ],
    permissions: [
      { kind: 'allow', text: `Place, cancel and close orders on the ${market} perpetual on Phoenix from your main Phoenix account.` },
      { kind: 'deny', text: 'Swap your collateral. Swaps stay off for a Grid account.' },
      { kind: 'deny', text: 'Withdraw funds from your Phoenix account. Only your wallet can.' },
      { kind: 'info', text: 'You can revoke this at any time, on-chain, from your wallet.' },
      { kind: 'info', text: 'Do not trade by hand in your main Phoenix account while the agent runs.' },
    ],
    minimums: { amountMicro: minAmount.toString() },
    warnings,
    estimate: {
      markPrice: snap.stats.markPrice,
      lowerPrice,
      upperPrice,
      stepPrice: ticksToUsd(plan, plan.stepTicks),
      stepBps: ratioToDecimal(plan.stepTicks * 10_000n, plan.markTicks, 1),
      stopLowerPrice,
      stopUpperPrice,
      buyOrders: plan.buyLevels,
      sellOrders: plan.sellLevels,
      qtyPerOrder: qty,
      maxLongQty: lotsToQty(plan, plan.maxLongLots),
      maxShortQty: lotsToQty(plan, plan.maxShortLots),
      worstLossAtStopMicro: plan.worstLossMicro.toString(),
      worstLossAtStopShare: worstShare,
      distribution,
      asOf: snap.stats.asOf,
    },
  };
}

/** The simulator input for a plan: every line and stop as a ratio of the mark's tick. */
export function simRequest(plan: GridPlan, maxLeverage: number): GridSimRequest {
  const mark = Number(plan.markTicks);
  return {
    lineRatios: plan.slots.map((s) => Number(s.priceTicks) / mark),
    emptySlot: plan.emptySlot,
    stopLowerRatio: Number(plan.stopLowerTicks) / mark,
    stopUpperRatio: Number(plan.stopUpperTicks) / mark,
    leverage: plan.leverage,
    maxLeverage,
  };
}
