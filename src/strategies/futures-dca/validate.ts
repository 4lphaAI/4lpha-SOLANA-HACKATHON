// The Futures DCA branch of the draft validator (POST /v1/drafts/validate; the deploy re-validation uses the same
// function). FULL-CHAIN ITEM (docs/specs/futures-dca.md v0.4.1 sections 2, 3, 8). Never signs, stores or reserves
// anything. Every number it returns is built by code from the user's inputs and live venue data; nothing comes from
// an LLM. A draft names a shape (one of Codex's seven ladders, or `custom` with every field), a side, a leverage and
// an amount. The result is normalized to the explicit integer fields: that is what the user approves, what the deploy
// stores and what the agent trades.
import { isMarket, MARKETS, type Market } from '../../domain/markets.ts';
import { AppError } from '../../http/envelope.ts';
import { formatScaled, parseScaled, parseUInt, ratioToDecimal, USDC_DECIMALS, usdcForText } from '../../lib/decimal.ts';
import type { MarketSnapshot } from '../../services/market-data.ts';
import type { Permission } from '../catalog.ts';
import { admission } from './admission.ts';
import { checkDcaCaps, dcaMaintenance } from './caps.ts';
import {
  DCA_LEVERAGE_OPTIONS, DCA_SHAPES, DCA_SIDES, findDcaShape, LIQ_SAFETY, MAX_AMOUNT_MICRO, MIN_AMOUNT_MICRO, MIN_ORDER_NOTIONAL_MICRO,
  SHAPE_BOUNDS, type DcaShape, type DcaShapeId, type DcaSide,
} from './config.ts';
import { basisOf, bracketFor, notionalMicro, planRound, provisionalBracket, shapeIssues, tickMicroOf, type DcaMarketFacts, type DcaRoundPlan, type TickPrice } from './plan.ts';
import { DCA_SIM_COST, DCA_SIM_STRESS_COST, dcaDistribution, weeklyWindows, type DcaDistribution, type DcaHistory, type DcaSimSetup } from './simulate.ts';

export const SHAPE_FIELDS = ['stepBps', 'stepScalePct', 'adds', 'baseWeight', 'addWeight', 'takeProfitBps', 'stopLossBps'] as const satisfies readonly (keyof DcaShape)[];

export interface DcaFieldError {
  readonly field: string;
  readonly rule: string;
  readonly message: string;
  readonly nearestValid?: string;
}

/** The normalized draft (spec 2): every field explicit, every number an integer. */
export interface DcaNormalizedDraft {
  readonly strategyId: 'futures-dca';
  readonly market: Market;
  readonly side: DcaSide;
  readonly shape: DcaShapeId | 'custom';
  readonly params: { readonly leverage: number } & DcaShape;
  readonly amountMicro: string;
}

export interface DcaSimulation {
  readonly base: DcaDistribution;
  readonly stress: DcaDistribution;
}

export interface DcaOrderView {
  readonly k: number;
  readonly price: string;
  readonly qty: string;
  readonly lots: string;
  readonly notionalMicro: string;
}

export interface DcaEstimate {
  readonly markPrice: string;
  readonly anchorTicks: string;
  /** The base order's price limit (the worst price it may fill at). */
  readonly baseLimitPrice: string;
  readonly base: DcaOrderView;
  readonly adds: readonly DcaOrderView[];
  readonly provisionalBracket: { readonly takeProfitPrice: string; readonly stopLossPrice: string };
  /** The admission bound (spec 3.5): the largest loss at the stop over every reachable state, fees included, excluding funding. */
  readonly worstLossMicro: string;
  readonly worstLossShare: string;
  readonly equityFloorMicro: string;
  /** Round 1's margin split (spec 3.1): the base order's margin and each add's margin. */
  readonly baseMarginMicro: string;
  readonly addMarginMicro: string;
  /** Display only: the average entry if the base fills at the mark and every add fills, with the bracket at that basis. */
  readonly allFilled: { readonly averagePrice: string; readonly takeProfitPrice: string; readonly stopLossPrice: string };
  readonly distribution: DcaSimulation;
  readonly asOf: string;
}

export type DcaValidationResult =
  | {
      readonly ok: true;
      readonly errors: readonly [];
      readonly normalized: DcaNormalizedDraft;
      readonly summary: readonly string[];
      readonly permissions: readonly Permission[];
      readonly minimums: { readonly amountMicro: string; readonly researchMinOrderMarginMicro: string };
      readonly warnings: readonly string[];
      /** What the numbers are and are not (spec 8.2). Always shown next to them. */
      readonly disclosures: readonly string[];
      readonly estimate: DcaEstimate;
    }
  | { readonly ok: false; readonly errors: readonly DcaFieldError[] };

export interface DcaValidationContext {
  readonly nowMs: number;
  snapshot(market: Market): Promise<MarketSnapshot | undefined>;
  /** Allocations of active 4lpha agents in the market (Futures DCA's cap counts every strategy until the store splits). */
  dcaPlatformUsedMicro(market: Market): Promise<bigint>;
  /** The shared price check (fresh, mark near the oracle); throws AppError('venue_unavailable') otherwise. */
  assertPricesUsable(snap: MarketSnapshot, nowMs: number): void;
  /** The distribution of exactly this setting on the stored history; undefined when no history is loaded (fail closed). */
  simulateDca?(market: Market, setup: DcaSimSetup): DcaSimulation | undefined;
  /** The server's agent ceiling (AGENT_MAX_USDC), when below the strategy maximum (as Grid). */
  readonly maxAmountMicro?: bigint | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const fail = (errors: DcaFieldError[]): DcaValidationResult => ({ ok: false, errors });
const pct = (share: string) => `${+(Number(share) * 100).toFixed(2)} %`;
const pctFloat = (x: number) => `${+(x * 100).toFixed(2)} %`;
const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(Math.round(v), lo), hi);

/** The distribution over every complete 30-day window of the stored history, base and stress (spec 8.2). */
export function simulateDcaHistory(history: DcaHistory | undefined, setup: DcaSimSetup): DcaSimulation | undefined {
  if (!history || history.bars.length === 0) return undefined;
  const set = weeklyWindows(history, history.bars[0]!.t, history.bars[history.bars.length - 1]!.t + 3_600_000);
  const base = dcaDistribution(set, history.funding, setup, DCA_SIM_COST);
  const stress = dcaDistribution(set, history.funding, setup, DCA_SIM_STRESS_COST);
  return base && stress ? { base, stress } : undefined;
}

/** The disclosures shown next to every Futures DCA number (spec 8.2, R52). */
export const DCA_DISCLOSURES: readonly string[] = [
  'History, not an expected return: 30-day windows started weekly on Binance USDT-M hourly prices with Hyperliquid funding.',
  "The research replay uses continuous sizes: it does not reproduce Phoenix's tick and lot rounding, nor the base order sized at its worst price. This matters most at small amounts.",
  'Not modelled: the 2,000 USDC reinvest ceiling, the venue minimums, the equity stop, the 60 s cooldown instead of the next hour, Phoenix mark prices instead of Binance prices, and queue position.',
  "The stress case doubles the price impact and the stop slippage (Codex's cost stress).",
  "The named shapes come from Codex's sweep of 210 setups; 4 passed his training and validation, all ETH short.",
];

function ticksToUsd(facts: DcaMarketFacts, ticks: bigint): string {
  return formatScaled(ticks * tickMicroOf(facts), USDC_DECIMALS);
}

function lotsToQty(facts: DcaMarketFacts, lots: bigint): string {
  return formatScaled(lots, facts.baseLotsDecimals);
}

/** Every new-risk order meets the venue minimum (spec 3.6): at least one lot and MIN_ORDER_NOTIONAL at its price. */
export function meetsVenueMinimum(facts: DcaMarketFacts, plan: DcaRoundPlan): boolean {
  const ok = (lots: bigint, price: bigint) => lots >= 1n && notionalMicro(facts, lots, price) >= MIN_ORDER_NOTIONAL_MICRO;
  return ok(plan.baseLots, plan.side === 'long' ? plan.worstBaseTicks : plan.anchorTicks) && plan.adds.every((a) => ok(a.lots, a.priceTicks));
}

/** The smallest whole-USDC amount whose round-1 plan meets the venue minimum, or null when none up to the maximum does. */
export function minimumDcaAmount(facts: DcaMarketFacts, side: DcaSide, leverage: number, shape: DcaShape, anchorTicks: bigint): bigint | null {
  const fits = (usdc: bigint) => {
    try { return meetsVenueMinimum(facts, planRound(facts, { side, leverage, shape, capitalMicro: usdc * 1_000_000n, anchorTicks })); } catch { return false; }
  };
  let lo = MIN_AMOUNT_MICRO / 1_000_000n;
  let hi = MAX_AMOUNT_MICRO / 1_000_000n;
  if (!fits(hi)) return null;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (fits(mid)) hi = mid;
    else lo = mid + 1n;
  }
  return lo * 1_000_000n;
}

/** The most adds (1..shape.adds) whose round-1 plan at this amount meets the venue minimum, every other field unchanged; 0 when none. */
export function maxAddsThatFit(facts: DcaMarketFacts, side: DcaSide, leverage: number, shape: DcaShape, capitalMicro: bigint, anchorTicks: bigint): number {
  for (let n = shape.adds; n >= SHAPE_BOUNDS.adds.min; n--) {
    try {
      if (meetsVenueMinimum(facts, planRound(facts, { side, leverage, shape: { ...shape, adds: n }, capitalMicro, anchorTicks }))) return n;
    } catch { /* this count puts two orders on one price: try fewer */ }
  }
  return 0;
}

/** An exact tick price as USD, rounded half up to the tick's decimals (display only). */
function priceOf(facts: DcaMarketFacts, p: TickPrice): string {
  const tickMicro = tickMicroOf(facts);
  return formatScaled((p.num * tickMicro + p.den / 2n) / p.den, USDC_DECIMALS);
}

interface ParsedDraft {
  readonly market: Market;
  readonly side: DcaSide;
  readonly shapeId: DcaShapeId | 'custom';
  readonly shape: DcaShape;
  readonly leverage: number;
  readonly amount: bigint;
}

/** Field checks (spec 2): no network. Returns the parsed draft or the field errors. */
export function parseDcaDraft(body: Record<string, unknown>): ParsedDraft | DcaFieldError[] {
  const errors: DcaFieldError[] = [];
  const known = new Set(['strategyId', 'market', 'side', 'shape', 'params', 'amountMicro']);
  for (const key of Object.keys(body)) if (!known.has(key)) errors.push({ field: key, rule: 'unknown', message: `Unknown field ${key}.` });
  const market = body.market;
  if (!isMarket(market)) errors.push({ field: 'market', rule: 'enum', message: `Pick one of ${MARKETS.join(', ')}.`, nearestValid: 'SOL' });
  const side = body.side;
  if (side !== 'long' && side !== 'short') errors.push({ field: 'side', rule: 'enum', message: `Pick ${DCA_SIDES.join(' or ')}.`, nearestValid: 'long' });
  const named = findDcaShape(body.shape);
  const custom = body.shape === 'custom';
  if (!named && !custom) {
    errors.push({ field: 'shape', rule: 'enum', message: `Pick a shape: ${DCA_SHAPES.map((s) => s.id).join(', ')}, or custom.`, nearestValid: 'balanced' });
  }
  const params = body.params ?? {};
  let leverage = 0;
  const shape: Partial<Record<keyof DcaShape, number>> = {};
  if (!isRecord(params)) {
    errors.push({ field: 'params', rule: 'type', message: 'params must be an object.' });
  } else {
    for (const key of Object.keys(params)) {
      if (key !== 'leverage' && !(SHAPE_FIELDS as readonly string[]).includes(key)) errors.push({ field: `params.${key}`, rule: 'unknown', message: `Unknown setting ${key}.` });
    }
    const lev = params.leverage;
    if (typeof lev !== 'number' || !Number.isInteger(lev) || !DCA_LEVERAGE_OPTIONS.includes(lev)) {
      errors.push({ field: 'params.leverage', rule: 'enum', message: `Use ${DCA_LEVERAGE_OPTIONS.join(', ')}x.`,
        nearestValid: String(typeof lev === 'number' && Number.isFinite(lev) ? clamp(lev, 1, 3) : 1) });
    } else {
      leverage = lev;
    }
    for (const field of SHAPE_FIELDS) {
      const v = params[field];
      const { min, max } = SHAPE_BOUNDS[field];
      if (v === undefined) {
        if (custom) errors.push({ field: `params.${field}`, rule: 'required', message: `A custom shape needs ${field}.`, nearestValid: String(min) });
        else if (named) shape[field] = named[field];
        continue;
      }
      if (typeof v !== 'number' || !Number.isInteger(v)) {
        errors.push({ field: `params.${field}`, rule: 'integer', message: `${field} must be a whole number.`,
          ...(typeof v === 'number' && Number.isFinite(v) ? { nearestValid: String(clamp(v, min, max)) } : {}) });
      } else if (v < min || v > max) {
        errors.push({ field: `params.${field}`, rule: 'range', message: `${field} must be between ${min} and ${max}.`, nearestValid: String(clamp(v, min, max)) });
      } else if (named && v !== named[field]) {
        errors.push({ field: `params.${field}`, rule: 'shape_mismatch', message: `The ${named.label} shape uses ${field} ${named[field]}. Pick custom to change it.`, nearestValid: String(named[field]) });
      } else {
        shape[field] = v;
      }
    }
  }
  const amount = parseUInt(body.amountMicro);
  if (amount === null) errors.push({ field: 'amountMicro', rule: 'type', message: 'The amount must be a whole number of micro-USDC.' });
  else if (amount < MIN_AMOUNT_MICRO) errors.push({ field: 'amountMicro', rule: 'min', message: `The minimum is ${usdcForText(MIN_AMOUNT_MICRO)} USDC.`, nearestValid: MIN_AMOUNT_MICRO.toString() });
  else if (amount > MAX_AMOUNT_MICRO) errors.push({ field: 'amountMicro', rule: 'max', message: `The maximum is ${usdcForText(MAX_AMOUNT_MICRO)} USDC.`, nearestValid: MAX_AMOUNT_MICRO.toString() });
  if (errors.length > 0 || !isMarket(market) || (side !== 'long' && side !== 'short') || amount === null) return errors;
  const full = shape as DcaShape;
  const deep = shapeIssues(full);
  if (deep.length) {
    return deep.map((i) => i.field === 'shape'
      ? { field: 'params.stepBps', rule: i.rule, message: 'The deepest add must sit within 50 % of the starting price. Use smaller steps, a smaller step scale or fewer adds.' }
      : { field: `params.${i.field}`, rule: i.rule, message: `${i.field} is outside its bounds.` });
  }
  return { market, side, shapeId: named ? named.id : 'custom', shape: full, leverage, amount };
}

/** Strict parse of a stored normalized draft (the worker's plan file, the deploy's stored draft). Throws on any mismatch. */
export function approvedDcaDraft(raw: unknown): DcaNormalizedDraft {
  if (!isRecord(raw) || raw.strategyId !== 'futures-dca') throw new RangeError('Not a Futures DCA draft');
  const p = parseDcaDraft(raw);
  if (Array.isArray(p)) throw new RangeError('Invalid Futures DCA draft: ' + p.map((e) => e.field + ' ' + e.rule).join(', '));
  const params = raw.params;
  if (!isRecord(params) || SHAPE_FIELDS.some((f) => params[f] === undefined)) throw new RangeError('A normalized draft names every shape field');
  return normalizedOf(p);
}

function normalizedOf(p: ParsedDraft): DcaNormalizedDraft {
  return { strategyId: 'futures-dca', market: p.market, side: p.side, shape: p.shapeId, params: { leverage: p.leverage, ...p.shape }, amountMicro: p.amount.toString() };
}

export async function validateFuturesDca(body: Record<string, unknown>, ctx: DcaValidationContext): Promise<DcaValidationResult> {
  const parsed = parseDcaDraft(body);
  if (Array.isArray(parsed)) return fail(parsed);
  const { market, side, shape, shapeId, leverage, amount } = parsed;
  // The server's agent ceiling (AGENT_MAX_USDC, operator ruling 12), as Grid.
  const ceiling = ctx.maxAmountMicro ?? null;
  if (ceiling !== null && ceiling < MAX_AMOUNT_MICRO && amount > ceiling) {
    return fail([{ field: 'amountMicro', rule: 'max', message: `The maximum on this server is ${usdcForText(ceiling)} USDC.`, nearestValid: ceiling.toString() }]);
  }

  // Live checks. A venue failure propagates (fail closed).
  const snap = await ctx.snapshot(market);
  if (!snap) throw new AppError('venue_unavailable');
  ctx.assertPricesUsable(snap, ctx.nowMs);
  const vm = snap.venueMarket;
  if (vm.tickSize === undefined || vm.tickSize <= 0) throw new AppError('venue_unavailable');
  if (leverage > vm.maxLeverage) {
    return fail([{ field: 'params.leverage', rule: 'leverage_cap', message: `Phoenix allows at most ${vm.maxLeverage}x on ${market}.`, nearestValid: '1' }]);
  }
  const facts: DcaMarketFacts = { tickSize: BigInt(vm.tickSize), baseLotsDecimals: vm.baseLotsDecimals };
  const markMicro = parseScaled(snap.stats.markPrice, USDC_DECIMALS);
  const tickMicro = tickMicroOf(facts);
  if (markMicro === null || markMicro <= 0n) throw new AppError('venue_unavailable');
  const anchorTicks = (markMicro + tickMicro / 2n) / tickMicro;
  if (anchorTicks <= 0n) throw new AppError('venue_unavailable');

  let plan: DcaRoundPlan;
  try {
    plan = planRound(facts, { side, leverage, shape, capitalMicro: amount, anchorTicks });
  } catch {
    return fail([{ field: 'params.stepBps', rule: 'ladder_invalid', message: `At the current ${market} price these steps put two orders on the same price. Use larger steps.` }]);
  }
  const minAmount = minimumDcaAmount(facts, side, leverage, shape, anchorTicks);
  if (!meetsVenueMinimum(facts, plan)) {
    const errors: DcaFieldError[] = [{
      field: 'amountMicro', rule: 'too_small_for_orders',
      message: minAmount !== null
        ? `Every order must be at least one Phoenix lot and ${usdcForText(MIN_ORDER_NOTIONAL_MICRO)} USDC. This shape needs at least ${usdcForText(minAmount)} USDC on ${market}.`
        : `Every order must be at least one Phoenix lot and ${usdcForText(MIN_ORDER_NOTIONAL_MICRO)} USDC. This shape needs more than the maximum on ${market}. Use fewer adds.`,
      ...(minAmount !== null ? { nearestValid: minAmount.toString() } : {}),
    }];
    // The most adds that fit this amount with every other field unchanged (the form cuts the ladder, as Grid cuts its grid count).
    const fit = maxAddsThatFit(facts, side, leverage, shape, amount, anchorTicks);
    if (fit > 0) {
      errors.push({ field: 'params.adds', rule: 'too_many_for_amount', message: `At ${usdcForText(amount)} USDC, up to ${fit} adds of this shape fit.`, nearestValid: String(fit) });
    }
    return fail(errors);
  }

  const adm = admission({ facts, plan, shape, roundStartEquityMicro: amount, maintenanceMicro: dcaMaintenance(vm), liqSafety: LIQ_SAFETY });
  const admErrors: DcaFieldError[] = adm.issues.map((i) => {
    switch (i) {
      case 'floor_not_positive':
        return { field: 'params.stopLossBps', rule: 'loss_too_large', message: 'A run to the stop would lose most of the amount at this leverage. Use a closer stop or a lower leverage.' };
      case 'liquidation_too_close':
        return { field: 'params.leverage', rule: 'liquidation_too_close', message: 'A run to the stop would bring the account too close to liquidation. Use a lower leverage or a closer stop.', nearestValid: '1' };
      case 'tier_unknown':
        return { field: 'market', rule: 'leverage_tier_unknown', message: `Phoenix's leverage limits for ${market} do not cover this size.` };
      case 'no_base':
        return { field: 'amountMicro', rule: 'too_small_for_orders', message: 'The amount is too small for one base order.', ...(minAmount !== null ? { nearestValid: minAmount.toString() } : {}) };
    }
  });
  if (admErrors.length) return fail(admErrors);

  const capIssues = checkDcaCaps({ market, plan, venueMarket: vm, platformUsedMicro: await ctx.dcaPlatformUsedMicro(market) });
  if (capIssues.length) return fail(capIssues.map((c) => ({ ...c })));

  const distribution = ctx.simulateDca ? ctx.simulateDca(market, { market, side, leverage, shape }) : undefined;
  if (!distribution) {
    return fail([{ field: 'shape', rule: 'distribution_unavailable', message: 'The backtest for this setting is not available right now, so it cannot be offered.' }]);
  }
  const d = distribution.base;
  const researchMinMargin = BigInt(Math.floor(d.minOrderShare * Number(amount)));
  const worstShare = ratioToDecimal(adm.worstLossMicro, amount, 4);
  const named = findDcaShape(shapeId);
  const warnings: string[] = [
    `If the price runs through every add to the stop, the loss is about ${usdcForText(adm.worstLossMicro)} USDC (${pct(worstShare)} of the amount), fees included, excluding funding. A fast move can make it larger.`,
  ];
  if (d.median <= 0) warnings.push(`In the backtest the median 30-day result of exactly this setting was ${pctFloat(d.median)}: it lost money in a typical month.`);
  if (d.p10 < -0.2) warnings.push(`The worst 10 % of 30-day windows lost more than ${pctFloat(-d.p10)}.`);
  if (d.stoppedShare >= 0.5) warnings.push(`This setting hit its stop loss in ${pctFloat(d.stoppedShare)} of 30-day windows. A stop loss ends the agent.`);
  if (researchMinMargin < 5_000_000n) warnings.push(`At this amount the smallest order margin in the research replay is about ${usdcForText(researchMinMargin)} USDC, below Codex's 5 USDC research threshold.`);
  if (named && leverage > named.nativeLeverage) warnings.push(`The ${named.label} shape was measured natively at ${named.nativeLeverage}x; ${leverage}x raises both the gains and the losses.`);
  if (market === 'HYPE') warnings.push('HYPE has no 2023-24 history in the backtest, so its distribution covers fewer windows.');

  const order = (k: number, lots: bigint, price: bigint): DcaOrderView => ({ k, price: ticksToUsd(facts, price), qty: lotsToQty(facts, lots), lots: lots.toString(),
    notionalMicro: notionalMicro(facts, lots, price).toString() });
  const bracket = provisionalBracket(side, shape, anchorTicks);
  const allBasis = basisOf([{ priceTicks: plan.anchorTicks, lots: plan.baseLots }, ...plan.adds.map((a) => ({ priceTicks: a.priceTicks, lots: a.lots }))]);
  const allBracket = bracketFor(side, shape, allBasis);
  const addWord = side === 'long' ? 'below' : 'above';
  return {
    ok: true,
    errors: [],
    normalized: normalizedOf(parsed),
    summary: [
      `Opens a ${side} on the ${market} perpetual with a base order of about ${lotsToQty(facts, plan.baseLots)} ${market} at market, with a take profit and a stop loss attached.`,
      `Rests ${plan.adds.length} add orders of the same margin ${addWord} the price, at steps starting at ${+(shape.stepBps / 100).toFixed(2)} %.`,
      `Takes profit at ${+(shape.takeProfitBps / 100).toFixed(2)} % from the average entry, then starts the next round after a short cooldown, sized from the result.`,
      `Stops at ${+(shape.stopLossBps / 100).toFixed(2)} % against the average entry. A stop loss closes everything and ends the agent; you deploy again to continue.`,
    ],
    permissions: [
      { kind: 'allow', text: `Place, cancel and close orders on the ${market} perpetual on Phoenix from your main Phoenix account.` },
      { kind: 'deny', text: 'Swap your collateral. Swaps stay off for a Futures DCA account.' },
      { kind: 'deny', text: 'Withdraw funds from your Phoenix account. Only your wallet can.' },
      { kind: 'info', text: 'You can revoke this at any time, on-chain, from your wallet.' },
      { kind: 'info', text: 'Do not trade by hand, deposit or withdraw in your main Phoenix account while the agent runs: the agent holds for review.' },
    ],
    minimums: { amountMicro: (minAmount ?? amount).toString(), researchMinOrderMarginMicro: researchMinMargin.toString() },
    warnings,
    disclosures: DCA_DISCLOSURES,
    estimate: {
      markPrice: snap.stats.markPrice,
      anchorTicks: anchorTicks.toString(),
      baseLimitPrice: ticksToUsd(facts, plan.worstBaseTicks),
      base: order(0, plan.baseLots, plan.anchorTicks),
      adds: plan.adds.map((a) => order(a.k, a.lots, a.priceTicks)),
      provisionalBracket: { takeProfitPrice: ticksToUsd(facts, bracket.takeProfit.triggerTicks), stopLossPrice: ticksToUsd(facts, bracket.stopLoss.triggerTicks) },
      worstLossMicro: adm.worstLossMicro.toString(),
      worstLossShare: worstShare,
      equityFloorMicro: adm.equityFloorMicro.toString(),
      baseMarginMicro: plan.baseMarginMicro.toString(),
      addMarginMicro: plan.addMarginMicro.toString(),
      allFilled: {
        averagePrice: priceOf(facts, allBasis),
        takeProfitPrice: ticksToUsd(facts, allBracket.takeProfit.triggerTicks),
        stopLossPrice: ticksToUsd(facts, allBracket.stopLoss.triggerTicks),
      },
      distribution,
      asOf: snap.stats.asOf,
    },
  };
}
