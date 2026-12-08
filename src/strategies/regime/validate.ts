// Smart Switch draft validation (docs/specs/regime-switch-worker.md section 3). Never signs, stores or reserves anything.
// Every number is built by code from the user's inputs and live venue data. The grid and Arbitrage rows are previews:
// the worker rebuilds the grid at leg start and the Arbitrage leg sizes at its own entry.
import { isMarket, MARKETS, type Market } from '../../domain/markets.ts';
import { AppError } from '../../http/envelope.ts';
import { numberToDecimal, parseUInt, usdcForText } from '../../lib/decimal.ts';
import type { MarketSnapshot } from '../../services/market-data.ts';
import type { CandleBar, FundingPoint } from '../../venue/phoenix/types.ts';
import type { Permission } from '../catalog.ts';
import { checkCaps } from '../neutral-carry/caps.ts';
import { DEFAULT_PRESET_BY_MARKET, findPreset, MAX_AMOUNT_MICRO, MIN_AMOUNT_MICRO } from '../neutral-carry/config.ts';
import { bufferCoversRise, sizeEntry } from '../neutral-carry/sizing.ts';
import { checkGridCaps } from '../grid/caps.ts';
import { lotsToQty } from '../grid/plan.ts';
import { legGrid, legGridFailureText } from './leg-grid.ts';
import { candleWindow, regimeNow } from './snapshot.ts';

const HOUR_MS = 3_600_000;

export interface RegimeFieldError {
  readonly field: string;
  readonly rule: string;
  readonly message: string;
  readonly nearestValid?: string;
}

export interface RegimeNormalizedDraft {
  readonly strategyId: 'regime';
  readonly market: Market;
  readonly preset: string;
  readonly params: { readonly bufferBps: number };
  readonly amountMicro: string;
}

export interface RegimeEstimate {
  readonly markPrice: string;
  readonly asOf: string;
  readonly now: {
    readonly regime: 'range' | 'trend' | 'unknown' | null;
    readonly adx: number | null;
    readonly atr: number | null;
    readonly fundingApr7d: string | null;
    readonly mode: 'grid' | 'carry' | 'flat' | null;
    readonly reason: string;
  };
  readonly grid: {
    readonly lowerPrice: string; readonly upperPrice: string; readonly gridCount: number;
    readonly stopLowerPrice: string; readonly stopUpperPrice: string; readonly qtyPerOrder: string;
    readonly worstLossMicro: string; readonly halfWidthBps: number;
  } | null;
  readonly carry: {
    readonly spotNotionalMicro: string; readonly baseQty: string; readonly bufferMicro: string;
    readonly bufferCoversRise: string; readonly collateralSymbol: string;
  } | null;
}

export type RegimeValidationResult =
  | {
      readonly ok: true;
      readonly errors: readonly [];
      readonly normalized: RegimeNormalizedDraft;
      readonly summary: readonly string[];
      readonly permissions: readonly Permission[];
      readonly minimums: { readonly amountMicro: string };
      readonly warnings: readonly string[];
      readonly estimate: RegimeEstimate;
    }
  | { readonly ok: false; readonly errors: readonly RegimeFieldError[] };

export interface RegimeValidationContext {
  readonly nowMs: number;
  snapshot(market: Market): Promise<MarketSnapshot | undefined>;
  phoenixFunding(market: Market, fromMs: number, toMs: number): Promise<readonly FundingPoint[]>;
  /** Phoenix 1h candles for the classifier window; absent means no "now" (the form shows --). */
  candles?(market: Market, fromMs: number, toMs: number): Promise<readonly CandleBar[]>;
  /** Allocations of active 4lpha agents in the market (Grid's and Neutral Carry's caps). */
  platformUsedMicro(market: Market): Promise<bigint>;
  assertPricesUsable(snap: MarketSnapshot, nowMs: number): void;
  readonly maxAmountMicro?: bigint | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const fail = (errors: RegimeFieldError[]): RegimeValidationResult => ({ ok: false, errors });

export const REGIME_PERMISSIONS = (market: Market): Permission[] => [
  { kind: 'allow', text: `Trade the ${market} perpetual from your main Phoenix account.` },
  { kind: 'deny', text: 'Swap your collateral. You sign each swap yourself.' },
  { kind: 'deny', text: 'Withdraw funds. Only your wallet can.' },
  { kind: 'info', text: 'Do not trade by hand in this account while the agent runs.' },
  { kind: 'info', text: 'You can revoke this at any time from your wallet.' },
];

export async function validateRegime(body: Record<string, unknown>, ctx: RegimeValidationContext): Promise<RegimeValidationResult> {
  const errors: RegimeFieldError[] = [];
  for (const key of Object.keys(body)) {
    if (!['strategyId', 'market', 'preset', 'params', 'amountMicro'].includes(key)) errors.push({ field: key, rule: 'unknown', message: `Unknown setting ${key}.` });
  }
  const market = body.market;
  if (!isMarket(market)) errors.push({ field: 'market', rule: 'enum', message: `Pick one of ${MARKETS.join(', ')}.`, nearestValid: 'SOL' });
  const preset = typeof body.preset === 'string' ? findPreset(body.preset) : undefined;
  if (isMarket(market) && (!preset || !preset.markets.includes(market))) {
    errors.push({ field: 'preset', rule: 'enum', message: `Pick a safety level offered for ${market}.`, nearestValid: DEFAULT_PRESET_BY_MARKET[market] });
  }
  if (body.params !== undefined) {
    if (!isRecord(body.params)) errors.push({ field: 'params', rule: 'type', message: 'params must be an object.' });
    else {
      for (const key of Object.keys(body.params)) if (key !== 'bufferBps') errors.push({ field: `params.${key}`, rule: 'unknown', message: `Unknown setting ${key}.` });
      if (body.params.bufferBps !== undefined && preset && body.params.bufferBps !== preset.bufferBps) {
        errors.push({ field: 'params.bufferBps', rule: 'preset_mismatch', message: 'The buffer is set by the safety level.', nearestValid: String(preset.bufferBps) });
      }
    }
  }
  const amount = parseUInt(body.amountMicro);
  const capped = ctx.maxAmountMicro !== undefined && ctx.maxAmountMicro !== null && ctx.maxAmountMicro < MAX_AMOUNT_MICRO;
  const maxAmount = capped ? ctx.maxAmountMicro! : MAX_AMOUNT_MICRO;
  if (amount === null) errors.push({ field: 'amountMicro', rule: 'type', message: 'The amount must be a whole number of micro-USDC.' });
  else if (amount < MIN_AMOUNT_MICRO) errors.push({ field: 'amountMicro', rule: 'min', message: `The minimum is ${usdcForText(MIN_AMOUNT_MICRO)} USDC.`, nearestValid: MIN_AMOUNT_MICRO.toString() });
  else if (amount > maxAmount) errors.push({ field: 'amountMicro', rule: 'max', message: `The maximum${capped ? ' on this server' : ''} is ${usdcForText(maxAmount)} USDC.`, nearestValid: maxAmount.toString() });
  if (errors.length > 0 || !isMarket(market) || !preset || amount === null) return fail(errors);

  // Live checks. Every venue failure propagates (fail closed).
  const snap = await ctx.snapshot(market);
  if (!snap) throw new AppError('venue_unavailable');
  ctx.assertPricesUsable(snap, ctx.nowMs);
  const vm = snap.venueMarket;
  if (vm.tickSize === undefined) throw new AppError('venue_unavailable');
  const liveApr = Number(snap.stats.fundingApr);
  const funding = await ctx.phoenixFunding(market, ctx.nowMs - 8 * 24 * HOUR_MS, ctx.nowMs);
  const win = candleWindow(ctx.nowMs);
  const candles = ctx.candles ? await ctx.candles(market, win.fromMs, win.toMs) : [];
  const now = regimeNow(candles, funding, ctx.nowMs, Number.isFinite(liveApr) ? liveApr : null);
  const warnings: string[] = [];

  // The grid leg at today's mark and ATR. Without an ATR yet, the narrowest range is shown.
  const leg = legGrid({ market, tickSize: vm.tickSize, baseLotsDecimals: vm.baseLotsDecimals, gridAtr: now.gridAtr ?? 0,
    markPrice: snap.stats.markPrice, amountMicro: amount });
  if (!leg.ok) {
    return fail([{ field: 'amountMicro', rule: 'grid_' + leg.reason, message: legGridFailureText(leg.reason) }]);
  }
  const p = leg.leg.plan;
  const used = await ctx.platformUsedMicro(market);
  const gridIssues = checkGridCaps({ market, plan: p, venueMarket: vm, platformUsedMicro: used });
  if (gridIssues.length > 0) return fail(gridIssues.map((i) => ({ field: i.field === 'amountMicro' || i.field === 'market' ? i.field : 'amountMicro', rule: i.rule, message: i.message,
    ...(i.nearestValid ? { nearestValid: i.nearestValid } : {}) })));
  if (leg.leg.levelsPerSide * 2 < 20) warnings.push(`${market} fits ${p.gridCount} grids at this amount, not 20.`);

  // The Arbitrage preview: a warning when it would not fit (the leg checks again when it enters).
  let carry: RegimeEstimate['carry'] = null;
  const coll = snap.collateral;
  if (!coll) warnings.push(`Arbitrage mode is not available on ${market} now.`);
  else {
    const sized = sizeEntry({ depositMicro: amount, bufferBps: preset.bufferBps, markPrice: snap.stats.markPrice,
      baseLotsDecimals: vm.baseLotsDecimals, collateralDecimals: coll.decimals });
    if (!sized.ok) warnings.push('Arbitrage mode needs a larger amount on this market.');
    else {
      const issues = checkCaps({ market, plan: sized.plan, venueMarket: vm, collateral: coll, traderSpotAtoms: 0n, platformUsedMicro: used });
      if (issues.length > 0) warnings.push(`Arbitrage mode is not available now: ${issues[0]!.message}`);
      carry = { spotNotionalMicro: sized.plan.spotNotionalMicro.toString(), baseQty: sized.plan.baseQty, bufferMicro: sized.plan.bufferMicro.toString(),
        bufferCoversRise: bufferCoversRise(preset.bufferBps), collateralSymbol: coll.symbol };
    }
  }

  return {
    ok: true,
    errors: [],
    normalized: { strategyId: 'regime', market, preset: preset.id, params: { bufferBps: preset.bufferBps }, amountMicro: amount.toString() },
    summary: [
      'Range: runs a grid. Trend with funding: Arbitrage, after you sign the swap. Otherwise: waits in USDC.',
      `The grid is rebuilt at each start from the price and ATR (now ${p.gridCount} grids, ${lotsToQty(p, p.lotsPerLevel)} ${market} each).`,
      'Arbitrage mode: you sign each swap in your wallet. Unsigned after 30 minutes, the agent waits in USDC.',
    ],
    permissions: REGIME_PERMISSIONS(market),
    minimums: { amountMicro: MIN_AMOUNT_MICRO.toString() },
    warnings,
    estimate: {
      markPrice: snap.stats.markPrice,
      asOf: snap.stats.asOf,
      now: { regime: now.regime, adx: now.adx, atr: now.atr, fundingApr7d: now.fundingApr7d === null ? null : numberToDecimal(now.fundingApr7d, 4),
        mode: now.mode, reason: now.reason },
      grid: { lowerPrice: leg.leg.draft.range.lowerPrice, upperPrice: leg.leg.draft.range.upperPrice, gridCount: p.gridCount,
        stopLowerPrice: leg.leg.draft.stops.lowerPrice, stopUpperPrice: leg.leg.draft.stops.upperPrice,
        qtyPerOrder: lotsToQty(p, p.lotsPerLevel), worstLossMicro: p.worstLossMicro.toString(), halfWidthBps: leg.leg.halfWidthBps },
      carry,
    },
  };
}
