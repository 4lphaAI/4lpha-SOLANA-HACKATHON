import { AppError } from '../../http/envelope.ts';
import { isMarket, type Market } from '../../domain/markets.ts';
import { formatScaled, numberToPlain } from '../../lib/decimal.ts';

export const refuse = (message: string): never => {
  throw new AppError('validation_failed', message);
};
export type Side = 'buy' | 'sell';
export type ManualAction = 'order' | 'close' | 'cancel' | 'cancelTrigger';
export interface ManualDraft {
  action: ManualAction;
  symbol: Market;
  side: Side;
  type: 'market' | 'limit';
  margin: string;
  leverage: number;
  limitPrice: string | null;
  stopLoss: string | null;
  takeProfit: string | null;
  slippageBps: number;
  id: string | null;
  postOnly: boolean;
}
export interface Ticket {
  action: ManualAction;
  symbol: Market;
  side: Side;
  type: 'market' | 'limit';
  size: string;
  price: string;
  stopLoss: string | null;
  takeProfit: string | null;
  slippageBps: number;
  id: string | null;
  postOnly: boolean;
}
export function decimal(value: unknown, places: number): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,15})(\.\d{1,12})?$/.test(value))
    return refuse('Enter a positive decimal amount.');
  const [whole, fraction = ''] = value.split('.');
  if (fraction.slice(places).replace(/0/g, '')) return refuse('Amount has too many decimal places.');
  return BigInt(whole! + fraction.slice(0, places).padEnd(places, '0'));
}
export function readDraft(input: unknown): ManualDraft {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return refuse('Invalid order.');
  const r = input as Record<string, unknown>;
  const fields = [
    'action',
    'symbol',
    'side',
    'type',
    'margin',
    'leverage',
    'limitPrice',
    'stopLoss',
    'takeProfit',
    'slippageBps',
    'postOnly',
    'id',
  ];
  if (Object.keys(r).some((key) => !fields.includes(key)))
    return refuse('Unsupported order field. Use Close position for a reduce-only close.');
  if (!isMarket(r.symbol) || !['order', 'close', 'cancel', 'cancelTrigger'].includes(String(r.action)))
    return refuse('Choose a supported market and action.');
  const action = r.action as ManualAction;
  if (
    action === 'order' &&
    ((r.side !== 'buy' && r.side !== 'sell') || (r.type !== 'market' && r.type !== 'limit'))
  )
    return refuse('Choose a side and order type.');
  const price = (v: unknown) => {
    if (v == null || v === '') return null;
    if (!decimal(v, 12)) return refuse('Price must be positive.');
    return String(v);
  };
  const slippage = r.slippageBps ?? 50;
  if (typeof slippage !== 'number' || !Number.isInteger(slippage) || slippage < 10 || slippage > 300)
    return refuse('Slippage must be 0.10% to 3.00%.');
  const leverage = action === 'order' ? r.leverage : 1;
  if (typeof leverage !== 'number' || !Number.isSafeInteger(leverage) || leverage < 1 || leverage > 1000)
    return refuse('Invalid leverage.');
  const id = action.startsWith('cancel') ? r.id : null;
  if (action.startsWith('cancel') && (typeof id !== 'string' || !/^\d{1,20}$/.test(id)))
    return refuse('Invalid order identifier.');
  if (action === 'order' && decimal(r.margin, 6) === 0n) return refuse('Margin must be positive.');
  const type = action === 'order' && r.type === 'limit' ? 'limit' : 'market';
  const limitPrice = price(r.limitPrice);
  if ((type === 'limit') !== Boolean(limitPrice))
    return refuse('A limit price is required only for limit orders.');
  if (r.postOnly != null && (typeof r.postOnly !== 'boolean' || (r.postOnly && type !== 'limit')))
    return refuse('Post-only requires a limit order.');
  return {
    action,
    symbol: r.symbol,
    side: r.side === 'sell' ? 'sell' : 'buy',
    type,
    margin: action === 'order' ? String(r.margin) : '0',
    leverage,
    slippageBps: slippage,
    postOnly: r.postOnly === true,
    limitPrice,
    stopLoss: action === 'order' ? price(r.stopLoss) : null,
    takeProfit: action === 'order' ? price(r.takeProfit) : null,
    id: typeof id === 'string' ? id : null,
  };
}
export interface BookInput {
  decimals: number;
  tickSize: bigint;
  mark: string;
  availableMicro: bigint;
  feePpm: bigint;
  tiers: readonly { maxSizeBaseLots: number; maxLeverage: number }[];
  bids: readonly (readonly [number, number])[];
  asks: readonly (readonly [number, number])[];
  position: { side: string; size: string } | undefined;
}
export function quoteOrder(d: ManualDraft, m: BookInput, approved?: Ticket) {
  const quote = priceOrder(d, m, approved);
  if (d.action === 'order' && BigInt(quote.marginMicro) + BigInt(quote.feeMicro) > m.availableMicro)
    return refuse('Available margin must cover the order and fees.');
  return quote;
}
/** Display pricing and lot rounding only. All executable orders use quoteOrder's account check. */
export function priceOrder(d: ManualDraft, m: Omit<BookInput, 'availableMicro'>, approved?: Ticket) {
  const factor = 10n ** BigInt(m.decimals);
  const tick = m.tickSize * factor * 1_000_000n; // micro-USDC per base lot to trillionths per token
  if (tick <= 0n) return refuse('Unsupported tick precision.');
  const mark = decimal(m.mark, 12);
  if (mark === 0n) return refuse('Market price unavailable.');
  const side = d.action === 'close' ? (m.position?.side === 'long' ? 'sell' : 'buy') : d.side;
  if (d.action === 'close' && !m.position) return refuse('This position is already closed.');
  const buy = side === 'buy';
  const rawLimit = d.limitPrice
    ? decimal(d.limitPrice, 12)
    : (mark * BigInt(10_000 + (buy ? 1 : -1) * d.slippageBps)) / 10_000n;
  const price =
    approved && d.type === 'market'
      ? decimal(approved.price, 12)
      : (buy ? rawLimit / tick : (rawLimit + tick - 1n) / tick) * tick;
  if (!price || (d.type === 'limit' && (price * 10n < mark * 9n || price * 10n > mark * 11n)))
    return refuse('Limit price must be within 10% of the mark.');
  const margin = decimal(d.margin, 6);
  // Size from the maximum of the mark and the executable price so a buy cannot exceed the reviewed budget.
  const sizePrice = d.type === 'limit' || price > mark ? price : mark;
  const lots =
    d.action === 'close'
      ? decimal(m.position!.size, m.decimals)
      : approved
        ? decimal(approved.size, m.decimals)
        : (margin * BigInt(d.leverage) * factor * 1_000_000n) / sizePrice;
  if (!lots || lots >= 1n << 64n) return refuse('Size is outside the market lot range.');
  const size = formatScaled(lots, m.decimals);
  const previousLots = m.position
    ? decimal(m.position.size, m.decimals) * (m.position.side === 'long' ? 1n : -1n)
    : 0n;
  const net = previousLots + lots * (buy ? 1n : -1n);
  const totalExposure = net < 0n ? -net : net;
  const tier = m.tiers.find((t) => BigInt(t.maxSizeBaseLots) >= totalExposure);
  if (d.action === 'order' && (!tier || d.leverage > tier.maxLeverage))
    return refuse('Leverage exceeds this market tier.');
  let fill = price;
  if (d.type === 'market') {
    let remaining = lots,
      total = 0n;
    for (const [px, qty] of buy ? m.asks : m.bids) {
      const level = decimal(numberToPlain(px), 12);
      if (buy ? level > price || level > rawLimit : level < price || level < rawLimit) break;
      const available = (decimal(numberToPlain(qty), 12) * factor) / 1_000_000_000_000n;
      const take = available < remaining ? available : remaining;
      total += take * level;
      remaining -= take;
      if (!remaining) break;
    }
    if (remaining) return refuse('Insufficient depth inside your slippage limit.');
    fill = total / lots;
  }
  const feeMicro =
    (lots * (fill > price ? fill : price) * m.feePpm + factor * 1_000_000_000_000n - 1n) /
    (factor * 1_000_000_000_000n);
  function trigger(value: string | null, isStop: boolean) {
    if (!value) return null;
    const p = decimal(value, 12);
    if (p % tick !== 0n) return refuse('Trigger price must fall on a market tick.');
    if (buy === isStop ? p >= fill : p <= fill) return refuse('Trigger price is on the wrong side of entry.');
    return formatScaled(p, 12);
  }
  const ticket: Ticket = {
    action: d.action,
    type: d.type,
    symbol: d.symbol,
    side,
    size,
    price: formatScaled(price, 12),
    stopLoss: trigger(d.stopLoss, true),
    takeProfit: trigger(d.takeProfit, false),
    id: null,
    slippageBps: d.slippageBps,
    postOnly: d.postOnly,
  };
  return {
    ticket,
    fillPrice: formatScaled(fill, 12),
    feeMicro: String(feeMicro),
    marginMicro: String(margin),
    lots,
    fill,
  };
}
