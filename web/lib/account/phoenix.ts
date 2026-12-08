import { getPhoenixTraderSubaccountAddress, type Authority } from '@ellipsis-labs/rise';
import { cached } from '../market/cache';
import { assertPhoenixReady, notePhoenixRateLimit } from '../market/phoenix-cooldown';

const DAY = 86_400_000;
export type Range = '7d' | '30d' | 'all';
type Json = Record<string, unknown>;

function row(value: unknown): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid Phoenix record');
  return value as Json;
}
function list(value: unknown): Json[] {
  if (!Array.isArray(value)) throw Error('Invalid Phoenix list');
  return value.map(row);
}
function decimal(raw: unknown): number {
  const encoded = typeof raw === 'object' && raw !== null ? row(raw) : null;
  // Phoenix can omit the display text for an explicitly zero raw amount.
  if (encoded?.ui === '' && (encoded.value === 0 || encoded.value === '0')) return 0;
  const value = encoded ? encoded.ui : raw;
  if (!(typeof value === 'number' || (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value)))) throw Error('Invalid amount');
  const amount = Number(value);
  if (!Number.isFinite(amount)) throw Error('Invalid amount');
  return amount;
}
async function read(path: string): Promise<unknown> {
  assertPhoenixReady('account read');
  const res = await fetch('https://perp-api.phoenix.trade/v1/' + path, {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000),
  });
  if (res.status === 429) notePhoenixRateLimit(res.headers.get('retry-after'));
  if (!res.ok) throw Error('Phoenix unavailable');
  return res.json();
}

export function snapshot(raw: unknown, owner: string, trader: string) {
  const a = row(raw);
  if (a.traderKey !== trader || a.traderPdaIndex !== 0 || a.traderSubaccountIndex !== 0 ||
      (a.authority !== owner && a.state !== 'uninitialized')) throw Error('Wrong trader');
  const positions = list(a.positions).filter(p => decimal(p.positionSize) !== 0).map(p => {
    const size = decimal(p.positionSize);
    const optionalPrice = (value: unknown) => value == null || decimal(value) <= 0 ? null : String(decimal(value));
    return { symbol: String(p.symbol), side: size < 0 ? 'short' : 'long', size: String(Math.abs(size)),
      entryPrice: String(decimal(p.entryPrice)), markPrice: String(Math.abs(decimal(p.positionValue) / size)),
      unrealizedPnlMicro: String(Math.round(decimal(p.unrealizedPnl) * 1e6)), liquidationPrice: optionalPrice(p.liquidationPrice),
      leverage: decimal(a.portfolioValue) > 0 ? String(Math.abs(decimal(p.positionValue)) / decimal(a.portfolioValue)) : null,
      tp: optionalPrice(p.takeProfitPrice), sl: optionalPrice(p.stopLossPrice) };
  });
  const collateral = list(a.spotCollaterals ?? []).filter(p => decimal(p.balance) > 0).map(p => ({
    symbol: String(p.symbol), size: decimal(p.balance), mark: decimal(p.notional) / decimal(p.balance),
  }));
  const orders = a.limitOrders == null ? null : Object.entries(row(a.limitOrders)).flatMap(([symbol, entries]) =>
    list(entries).map(o => ({ symbol, side: String(o.side).toLowerCase() === 'bid' ? 'buy' : 'sell',
      price: String(decimal(o.price)), size: String(decimal(o.tradeSizeRemaining)), filled: '0', reduceOnly: o.isReduceOnly === true })));
  const withdrawal = a.withdrawableQuoteCollateral as { decimals?: unknown; ui?: unknown } | null | undefined;
  const ui = withdrawal?.decimals === 6 && typeof withdrawal.ui === 'string' && /^\d{1,20}(\.\d{1,6})?$/.test(withdrawal.ui) ? withdrawal.ui : null;
  const [whole, fraction = ''] = (ui ?? '').split('.');
  const withdrawalMarginMicro = ui === null ? null : String(BigInt(whole + fraction.padEnd(6, '0')));
  return { registered: a.state !== 'uninitialized', equity: decimal(a.portfolioValue), withdrawalMarginMicro,
    cash: decimal(a.collateralBalance), risk: String(a.riskState), positions, collateral, orders };
}
export type Snapshot = ReturnType<typeof snapshot>;
export type Point = { time: number; pnl: number; funding: number };

export async function publicHistory(owner: string, kind: 'trades' | 'orders' | 'funding', cursor: string | null) {
  const params = new URLSearchParams({ limit: '30' });
  if (cursor) params.set('cursor', cursor);
  let path: string;
  if (kind === 'funding') {
    params.set('traderPdaIndex', '0');
    path = 'trader/' + owner + '/funding-history';
  } else {
    const trader = await getPhoenixTraderSubaccountAddress({ authority: owner as Authority, traderPdaIndex: 0, subaccountIndex: 0 });
    params.set('trader_pda_index', '0');
    params.set('subaccount_index', '0');
    path = 'traders/' + trader + '/' + (kind === 'trades' ? 'trades_v2' : 'orders_v2');
  }
  return cached('account:page:' + path + '?' + params, 15000, 120000, async () => {
    const page = row(await read(path + '?' + params));
    const items = list(kind === 'funding' ? page.events : page.data).filter(e =>
      kind === 'funding' ? e.subaccountIndex === 0 : (e.subaccountIndex ?? e.traderSubaccountIndex ?? 0) === 0 && (e.traderPdaIndex ?? 0) === 0);
    return { nextCursor: typeof page.nextCursor === 'string' ? page.nextCursor : null, items: items.map(e => {
      if (kind === 'funding') return { symbol: e.symbol, text: '', time: e.timestamp, signature: null,
        fields: { side: e.positionSide, size: e.positionSize, payment: e.fundingPayment, ratePct: e.fundingRatePercentage } };
      if (kind === 'trades') {
        const delta = String(e.baseLotsDelta ?? '');
        return { symbol: e.marketSymbol, text: '', time: e.timestamp, signature: e.signature,
          fields: { side: delta.startsWith('-') ? 'sell' : 'buy', size: delta.replace(/^-/, ''), price: e.price,
            fee: e.fees, realizedPnl: e.realizedPnl, liquidity: e.liquidity, type: e.tradeType } };
      }
      const intended = row(e.intended ?? {}), state = row(e.currentOrderState ?? {}), fill = row(e.fillBeforePlacement ?? {});
      return { symbol: e.marketSymbol, text: '', time: e.createdAt, signature: null,
        fields: { side: intended.side, type: e.orderType, status: e.status, price: e.price ?? state.price ?? intended.priceUsd,
          size: intended.baseQty, filled: state.filledBaseQty ?? fill.totalBaseQtyFilled, reduceOnly: e.isReduceOnly === true,
          trigger: e.isConditionalOrder === true ? (e.isStopLoss === true ? 'stop_loss' : 'take_profit') : null } };
    }) };
  });
}

export function pnlPoints(payload: unknown): Point[] {
  const points = new Map<number, Point>();
  for (const p of list(payload)) {
    const time = decimal(p.timestamp) * 1000;
    const funding = decimal(p.cumulativeFundingPayment);
    const pnl = decimal(p.cumulativePnl) + decimal(p.unrealizedPnl) + funding
      - decimal(p.cumulativeMakerFee) - decimal(p.cumulativeTakerFee);
    points.set(time, { time, pnl, funding });
  }
  return [...points.values()].sort((a, b) => a.time - b.time);
}

export async function collateralFlows(trader: string, get: typeof read = read) {
  let deposited: number | null = 0, withdrawn: number | null = 0, oldest = Infinity;
  const seen = new Set<string>();
  let cursor = '';
  for (let page = 0; page < 25; page++) {
    const raw = row(await get('traders/' + trader + '/collateral-history-v2?limit=1000' +
      (cursor ? '&nextCursor=' + encodeURIComponent(cursor) : '')));
    for (const e of list(raw.data)) {
      if (e.traderPdaIndex !== 0 || e.traderSubaccountIndex !== 0) throw Error('Wrong account history');
      const t = typeof e.timestamp === 'number' ? e.timestamp : Date.parse(String(e.timestamp));
      if (!Number.isFinite(t)) throw Error('Invalid event time');
      oldest = Math.min(t, oldest);
      if (e.category !== 'deposit' && e.category !== 'withdrawal') continue;
      const value = e.valueUsd != null ? Math.abs(decimal(e.valueUsd))
        : e.symbol === 'USDC' ? Math.abs(decimal(e.amount)) / 1e6 : null;
      if (e.category === 'deposit') deposited = deposited !== null && value !== null ? deposited + value : null;
      else withdrawn = withdrawn !== null && value !== null ? withdrawn + value : null;
    }
    if (raw.hasMore === false) return { deposited, withdrawn, oldest: Number.isFinite(oldest) ? oldest : null };
    if (raw.hasMore !== true || typeof raw.nextCursor !== 'string' || !raw.nextCursor || seen.has(raw.nextCursor)) break;
    cursor = raw.nextCursor;
    seen.add(cursor);
  }
  throw Error('Incomplete history');
}

async function dailyHistory(trader: string, from: number, now: number) {
  const points = new Map<number, Point>();
  // Phoenix accepts at most one year per request. Include a close at the left edge.
  for (let start = from; start < now;) {
    const end = Math.min(start + 364 * DAY, now);
    const data = await read('traders/' + trader + '/pnl?resolution=1d&limit=400&startTime=' + start +
      '&endTime=' + end + '&includeEarliest=' + (start === from) + '&includeLatest=' + (end === now));
    for (const point of pnlPoints(data)) if (point.time >= from && point.time <= now) points.set(point.time, point);
    start = end;
  }
  return [...points.values()].sort((a, b) => a.time - b.time);
}

export async function accountPart(owner: string, part: 'snapshot' | 'flows' | 'history' | 'all') {
  const trader = await getPhoenixTraderSubaccountAddress({ authority: owner as Authority, traderPdaIndex: 0, subaccountIndex: 0 });
  // Display only: through a Phoenix rate limit, the last good value is served for up to 2 minutes.
  const flows = () => cached('account:flows:' + trader, 60000, 120000, () => collateralFlows(trader));
  if (part === 'flows') return flows();
  return cached('account:' + part + ':' + trader, part === 'snapshot' ? 10000 : 30000, 120000, async () => {
    if (part === 'snapshot') return snapshot(await read('view/trader/' + trader), owner, trader);
    const now = Date.now(), today = Math.floor(now / DAY) * DAY;
    const first = part === 'all' ? (await flows()).oldest : null;
    if (part === 'all' && first === null) return [];
    const from = first !== null ? Math.floor(first / DAY) * DAY - DAY : today - 31 * DAY;
    return dailyHistory(trader, from, now);
  });
}
