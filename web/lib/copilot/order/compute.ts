// Code builds every number of a chat order (ruling 11). Fixed-point BigInt, no floats.
// These are estimates from the market's mark price; the plane's manual-order validation
// (POST /v1/manual/orders/validate) is the authority once it exists, and the wallet signs.
import type { OrderFields, OrderSide, OrderSymbol, SizeUnit, TriggerUnit } from "./parse";

/** 9 decimals: enough for BTC sizes like 0.001925 and prices like 51935.12. */
const SCALE = 1_000_000_000n;

export function toFixed(s: string): bigint | null {
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(s.replace(/,/g, "").trim());
  if (!m) return null;
  const frac = (m[3] ?? "").slice(0, 9).padEnd(9, "0");
  const v = BigInt(m[2]!) * SCALE + BigInt(frac);
  return m[1] ? -v : v;
}

/** Fixed value to a decimal string with `dp` decimals, rounded half away from zero. */
export function fmt(v: bigint, dp: number): string {
  const neg = v < 0n;
  let a = neg ? -v : v;
  const unit = 10n ** BigInt(9 - dp);
  a = (a + unit / 2n) / unit;
  const s = a.toString().padStart(dp + 1, "0");
  const out = dp === 0 ? s : `${s.slice(0, -dp)}.${s.slice(-dp)}`;
  return neg && a !== 0n ? `-${out}` : out;
}

const mul = (a: bigint, b: bigint) => (a * b) / SCALE;
const div = (a: bigint, b: bigint) => (a * SCALE) / b;
const PCT = 100n * SCALE;
const BPS = 10_000n * SCALE;

export type OrderErrorCode =
  | "missing_symbol"
  | "missing_side"
  | "missing_size"
  | "not_an_order"
  | "unsupported_market"
  | "number_not_from_user"
  | "number_not_understood"
  | "cap_exceeded"
  | "market_data_unavailable"
  | "leverage_too_high"
  | "leverage_too_low"
  | "invalid_limit_price"
  | "stop_wrong_side"
  | "stop_beyond_liquidation"
  | "take_profit_wrong_side"
  | "insufficient_margin";

export type OrderError = { code: OrderErrorCode; field: string; message: string; hint: string; nearestValid?: string };

export type MarketTerms = { symbol: string; markPrice: string; maxLeverage: number; takerBps: number; asOf: string };

export type ComputedOrder = {
  symbol: OrderSymbol;
  side: OrderSide;
  orderType: "market" | "limit";
  leverage: string;
  leverageDefaulted: boolean;
  entryPrice: string;
  markPrice: string;
  marginUsdc: string;
  notionalUsdc: string;
  sizeBase: string;
  liquidationPrice: string;
  stopPrice: string | null;
  takeProfitPrice: string | null;
  lossAtStopUsdc: string | null;
  gainAtTakeProfitUsdc: string | null;
  feeUsdc: string;
  /** How the words were read, shown on the card so the user can correct it. */
  readings: string[];
  asOf: string;
};

export type ComputeResult = { ok: true; order: ComputedOrder } | { ok: false; errors: OrderError[] };

/** Ticket default from ruling 11: the lower of 5x and the market maximum. */
export function defaultLeverage(maxLeverage: number): number {
  return Math.min(5, maxLeverage);
}

function priceDp(price: bigint): number {
  if (price >= 1000n * SCALE) return 2;
  if (price >= 10n * SCALE) return 3;
  if (price >= SCALE) return 4;
  if (price >= SCALE / 100n) return 6;
  return 9;
}

function sizeLabel(unit: SizeUnit, value: string, symbol: string): string {
  if (unit === "usd_margin") return `$${value} read as margin in USDC (position size = margin x leverage)`;
  if (unit === "usd_notional") return `$${value} read as the position's notional value`;
  return `${value} ${symbol} read as the position size in ${symbol}`;
}

function triggerLabel(kind: "Stop loss" | "Take profit", unit: TriggerUnit, value: string): string {
  if (unit === "pct") return `${kind} ${value}% read as a price move of ${value}% from the entry, triggered on the mark price`;
  if (unit === "usd_loss") return `${kind} read as a USDC amount of $${value} at the trigger`;
  return `${kind} read as a trigger price of ${value}`;
}

/** Trigger price for a stop (against the position) or a take profit (with it). */
function triggerPrice(entry: bigint, side: OrderSide, size: bigint, t: { value: string; unit: TriggerUnit }, kind: "stop" | "tp"): bigint | null {
  const v = toFixed(t.value);
  if (v === null) return null;
  const against = (side === "long") === (kind === "stop");
  if (t.unit === "price") return v;
  const move = t.unit === "pct" ? mul(entry, div(v, PCT)) : size > 0n ? div(v, size) : null;
  if (move === null) return null;
  return against ? entry - move : entry + move;
}

/**
 * Builds the order from fields that were already checked against the user's text.
 * `availableUsdc` is null when the balance is unknown (then margin is not checked here).
 */
export function computeOrder(fields: OrderFields, market: MarketTerms | null, availableUsdc: string | null): ComputeResult {
  const errors: OrderError[] = [];
  if (!fields.symbol) errors.push({ code: "missing_symbol", field: "symbol", message: "Which market?", hint: "Name a Phoenix market, for example SOL." });
  if (!fields.side) errors.push({ code: "missing_side", field: "side", message: "Long or short?", hint: "Say long or short." });
  if (!fields.size) errors.push({ code: "missing_size", field: "size", message: "How much?", hint: 'Give an amount, for example "$100" (margin) or "2 SOL".' });
  if (errors.length) return { ok: false, errors };
  if (!market) return { ok: false, errors: [{ code: "market_data_unavailable", field: "symbol", message: `No mark price for ${fields.symbol} right now.`, hint: "Try again in a moment." }] };

  const symbol = fields.symbol!;
  const side = fields.side!;
  const mark = toFixed(market.markPrice);
  if (mark === null || mark <= 0n) return { ok: false, errors: [{ code: "market_data_unavailable", field: "symbol", message: `No mark price for ${symbol} right now.`, hint: "Try again in a moment." }] };

  const readings: string[] = [];
  const leverageDefaulted = !fields.leverage;
  const levNum = fields.leverage ? Number(fields.leverage) : defaultLeverage(market.maxLeverage);
  if (!Number.isFinite(levNum) || levNum < 1) {
    errors.push({ code: "leverage_too_low", field: "leverage", message: "Leverage must be at least 1x.", hint: "Use 1x or more.", nearestValid: "1" });
  } else if (levNum > market.maxLeverage) {
    errors.push({ code: "leverage_too_high", field: "leverage", message: `${symbol} allows up to ${market.maxLeverage}x.`, hint: `Use ${market.maxLeverage}x or less.`, nearestValid: String(market.maxLeverage) });
  }
  if (leverageDefaulted) readings.push(`Leverage not given: ${levNum}x, the ticket default (the lower of 5x and the ${symbol} maximum of ${market.maxLeverage}x)`);

  let entry = mark;
  if (fields.orderType === "limit") {
    const lp = fields.limitPrice ? toFixed(fields.limitPrice) : null;
    if (lp === null || lp <= 0n) errors.push({ code: "invalid_limit_price", field: "limitPrice", message: "The limit price is not a valid number.", hint: "Give a price, for example \"at 70.5\"." });
    else {
      entry = lp;
      readings.push(`Limit order at ${fields.limitPrice}; until it fills, figures use that price`);
    }
  } else {
    readings.push(`Market order: figures use the mark price ${fmt(mark, priceDp(mark))} as of ${market.asOf}; the fill can differ`);
  }
  if (errors.length) return { ok: false, errors };

  const lev = toFixed(String(levNum))!;
  const sizeVal = toFixed(fields.size!.value)!;
  readings.unshift(sizeLabel(fields.size!.unit, fields.size!.value, symbol));
  let notional: bigint;
  let size: bigint;
  if (fields.size!.unit === "base") {
    size = sizeVal;
    notional = mul(size, entry);
  } else {
    notional = fields.size!.unit === "usd_margin" ? mul(sizeVal, lev) : sizeVal;
    size = div(notional, entry);
  }
  const margin = div(notional, lev);

  // Maintenance margin is 50 % of the market's initial margin (1 / max leverage), CLAUDE.md. With this
  // position's own margin (notional / L), equity reaches maintenance after a move of 1/L - 1/(2 * maxL).
  // Estimate on the position alone, before fees and funding; the plane's figure replaces it.
  const maxLev = toFixed(String(market.maxLeverage))!;
  const liqFrac = div(SCALE, lev) - div(SCALE, 2n * maxLev);
  const liqMove = mul(entry, liqFrac);
  const liq = side === "long" ? entry - liqMove : entry + liqMove;

  let stop: bigint | null = null;
  if (fields.stopLoss) {
    stop = triggerPrice(entry, side, size, fields.stopLoss, "stop");
    readings.push(triggerLabel("Stop loss", fields.stopLoss.unit, fields.stopLoss.value));
    if (stop !== null) {
      const wrong = side === "long" ? stop >= entry : stop <= entry;
      const beyond = side === "long" ? stop <= liq : stop >= liq;
      const dp = priceDp(entry);
      if (stop <= 0n || wrong) {
        errors.push({ code: "stop_wrong_side", field: "stopLoss", message: `A ${side} stop must be ${side === "long" ? "below" : "above"} the entry ${fmt(entry, dp)}.`, hint: "Set the stop on the losing side of the entry." });
      } else if (beyond) {
        // Nearest valid: 1 % of the entry inside the liquidation price.
        const inside = side === "long" ? liq + entry / 100n : liq - entry / 100n;
        errors.push({ code: "stop_beyond_liquidation", field: "stopLoss", message: `The stop ${fmt(stop, dp)} is past the estimated liquidation ${fmt(liq, dp)} at ${levNum}x.`, hint: "Move the stop closer to the entry or lower the leverage.", nearestValid: fmt(inside, dp) });
      }
    }
  }
  let tp: bigint | null = null;
  if (fields.takeProfit) {
    tp = triggerPrice(entry, side, size, fields.takeProfit, "tp");
    readings.push(triggerLabel("Take profit", fields.takeProfit.unit, fields.takeProfit.value));
    if (tp !== null && (tp <= 0n || (side === "long" ? tp <= entry : tp >= entry))) {
      errors.push({ code: "take_profit_wrong_side", field: "takeProfit", message: `A ${side} take profit must be ${side === "long" ? "above" : "below"} the entry ${fmt(entry, priceDp(entry))}.`, hint: "Set the take profit on the winning side of the entry." });
    }
  }

  const fee = mul(notional, div(toFixed(String(market.takerBps))!, BPS));
  if (availableUsdc !== null) {
    const avail = toFixed(availableUsdc);
    if (avail !== null && margin + fee > avail) {
      errors.push({ code: "insufficient_margin", field: "size", message: `This needs ${fmt(margin + fee, 2)} USDC of margin and fees; ${fmt(avail, 2)} USDC is available.`, hint: "Lower the amount or the leverage.", nearestValid: fmt(avail, 2) });
    }
  }
  if (errors.length) return { ok: false, errors };

  const pnlAt = (price: bigint) => mul(size, side === "long" ? price - entry : entry - price);
  const dp = priceDp(entry);
  return {
    ok: true,
    order: {
      symbol,
      side,
      orderType: fields.orderType === "limit" ? "limit" : "market",
      leverage: String(levNum),
      leverageDefaulted,
      entryPrice: fmt(entry, dp),
      markPrice: fmt(mark, priceDp(mark)),
      marginUsdc: fmt(margin, 2),
      notionalUsdc: fmt(notional, 2),
      sizeBase: fmt(size, symbol === "BTC" ? 6 : 4),
      liquidationPrice: fmt(liq, dp),
      stopPrice: stop === null ? null : fmt(stop, dp),
      takeProfitPrice: tp === null ? null : fmt(tp, dp),
      lossAtStopUsdc: stop === null ? null : fmt(-pnlAt(stop), 2),
      gainAtTakeProfitUsdc: tp === null ? null : fmt(pnlAt(tp), 2),
      feeUsdc: fmt(fee, 2),
      readings,
      asOf: market.asOf,
    },
  };
}
