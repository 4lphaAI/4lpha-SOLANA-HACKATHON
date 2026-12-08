import { createHash } from 'node:crypto';
import type { PhoenixClient } from '@ellipsis-labs/rise';
import { parseScaled } from '../../lib/decimal.ts';
import type { GridObservation, ObservedFill, ObservedOrderStatus } from '../../strategies/grid/io.ts';

type Row = Record<string, unknown>;
export function row(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RangeError('invalid history record');
  return value as Row;
}
export function integer(value: unknown): bigint {
  if (typeof value === 'bigint' || (typeof value === 'number' && Number.isSafeInteger(value)) ||
      (typeof value === 'string' && /^-?\d+$/.test(value))) return BigInt(value);
  throw new RangeError('inexact integer');
}
const U64 = (1n << 64n) - 1n;
export function unsignedOrderId(value: unknown, side: 'buy' | 'sell'): bigint {
  const seq = integer(value);
  if (seq < -(1n << 63n) || seq > U64) throw new RangeError('invalid order sequence');
  const bits = BigInt.asUintN(64, seq);
  if (side === 'sell' && bits >> 63n) throw new RangeError('order side mismatch');
  return side === 'buy' && !(bits >> 63n) ? U64 ^ bits : bits;
}
export function historySide(value: unknown): 'buy' | 'sell' {
  if (value === 'bid' || value === 'buy') return 'buy';
  if (value === 'ask' || value === 'sell') return 'sell';
  throw new RangeError('invalid order side');
}
function field(value: unknown): string {
  if (typeof value !== 'string' || !value.length) throw new RangeError('invalid history field');
  return value;
}
export function exactAmount(value: unknown, decimals: number): bigint {
  const s = field(value);
  const n = parseScaled(s, decimals);
  if (n === null || /[1-9]/.test(s.split('.')[1]?.slice(decimals) ?? '')) throw new RangeError('inexact history amount');
  return n;
}
/**
 * A base quantity from Phoenix's history API, in lots. Phoenix renders numbers through floats (its prices arrive as
 * "67.14999999999999", gate G9 2026-12-04), so a lot count such as 57 can arrive as "0.5700000000000001". Take the
 * exact decimal when it fits the lot decimals; otherwise round to the nearest lot and accept only a float rendering
 * error (under a billionth of a lot; a real rendering error is near 1e-14 lot). Anything else throws.
 */
export function historyLots(value: unknown, decimals: number): bigint {
  try { return exactAmount(value, decimals); } catch { /* try a float rendering below */ }
  const s = field(value);
  if (!/^-?\d+(\.\d+)?(e-?\d+)?$/i.test(s)) throw new RangeError('inexact history amount');
  const scaled = Number(s) * 10 ** decimals;
  const rounded = Math.round(scaled);
  if (!Number.isFinite(scaled) || !Number.isSafeInteger(rounded) || Math.abs(scaled - rounded) > 1e-9) throw new RangeError('inexact history amount');
  return BigInt(rounded);
}
export interface HistoryMarket { readonly tickSize: number; readonly baseLotsDecimals: number }
// Phoenix trades_v2 (recorded live by gate G9, 2026-12-04): baseLotsBefore, baseLotsAfter and baseLotsDelta are
// decimal strings in WHOLE TOKENS ("-0.01" SOL = -1 lot at 2 base-lot decimals), price a decimal USD string.
function parseGridFill(r: Row, market: HistoryMarket): ObservedFill {
  const lots = (v: unknown) => historyLots(v, market.baseLotsDecimals);
  const delta = lots(r.baseLotsDelta);
  const after = lots(r.baseLotsAfter);
  if (!delta || after - lots(r.baseLotsBefore) !== delta) throw new RangeError('invalid fill delta');
  const side = delta > 0n ? 'buy' : 'sell';
  if (r.liquidity !== 'maker' && r.liquidity !== 'taker') throw new RangeError('unknown fill liquidity');
  const instruction = field(r.instructionType).toLowerCase().replaceAll('_', '');
  const tradeType = r.tradeType === 'liquidation' || r.tradeType === 'adl' ? r.tradeType :
    r.tradeType === 'stop' ? 'stop' : r.tradeType === 'limit' || r.tradeType === 'market' ?
    (['executestoploss', 'executeconditionalorders', 'executeconditionalorder', 'executepositionconditionalorder'].includes(instruction) && r.liquidity === 'taker' ? 'stop' : 'trade') : 'other';
  // Phoenix sends the price as a float-rendered string ("67.14999999999999" for 67.15, gate G9 2026-12-04). Round
  // to the nearest tick, and accept only a float rendering error (under a millionth of a tick); anything else
  // is not on a tick and maps to 'other'.
  const tickMicro = BigInt(market.tickSize) * 10n ** BigInt(market.baseLotsDecimals);
  const shown = Number(field(r.price));
  const exactTicks = (shown * 1e6) / Number(tickMicro);
  const roundedTicks = Math.round(exactTicks);
  if (!Number.isFinite(shown) || shown <= 0 || !Number.isSafeInteger(roundedTicks) || Math.abs(exactTicks - roundedTicks) > 1e-6) throw new RangeError('invalid fill ticks');
  const micro = BigInt(roundedTicks) * tickMicro;
  const slot = integer(r.slot);
  const location = [slot, integer(r.slotIndex), integer(r.instructionIndex), integer(r.eventIndex)];
  if (location.some(n => n < 0n)) throw new RangeError('invalid fill coordinates');
  return { fillId: r.fillId == null ? location.join(':') : field(r.fillId), symbol: field(r.marketSymbol),
    orderSeq: r.orderSequenceNumber == null ? null : unsignedOrderId(r.orderSequenceNumber, side), side,
    priceTicks: micro / tickMicro, lots: delta > 0n ? delta : -delta, baseLotsAfter: after, tradeType, slot };
}

export function maybeInteger(value: unknown): bigint | null {
  try { return integer(value); } catch { return null; }
}

export function mapGridFill(r: Row, market: HistoryMarket | undefined): ObservedFill {
  try {
    if (!market || integer(r.traderPdaIndex) !== 0n || integer(r.subaccountIndex) !== 0n) throw new Error('unrecognized fill');
    return parseGridFill(r, market);
  } catch {
    // Without a valid slot the event cannot be classified as pre-deployment.
    const slot = maybeInteger(r.slot);
    const digest = createHash('sha256').update(JSON.stringify(r, (_k, v: unknown) => typeof v === 'bigint' ? String(v) : v)).digest('hex');
    const delta = maybeInteger(r.baseLotsDelta) ?? 0n;
    return { fillId: typeof r.fillId === 'string' && r.fillId ? r.fillId : 'unparsed:' + digest,
      symbol: typeof r.marketSymbol === 'string' ? r.marketSymbol : '', side: delta < 0n ? 'sell' : 'buy',
      lots: delta < 0n ? -delta : delta, baseLotsAfter: maybeInteger(r.baseLotsAfter) ?? 0n,
      priceTicks: 0n, orderSeq: null, tradeType: 'other', slot: slot !== null && slot >= 0n ? slot : U64 };
  }
}

export interface HistoryPage {
  readonly data: readonly Row[];
  readonly prevCursor: string | null;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}
// The SDK narrows sequence numbers to Number and rejects unknown trade types before mapping.
// Preserve JSON integer tokens before either transform.
export async function historyPage(client: PhoenixClient, trader: string, route: 'orders_v2' | 'trades_v2', cursor: string | null, market?: string): Promise<HistoryPage> {
  const res = await client.api.fetch('GET', '/v1/traders/' + encodeURIComponent(trader) + '/' + route,
    { params: { limit: 1000, trader_pda_index: 0, subaccount_index: 0, ...(cursor ? { cursor } : {}), ...(market ? { market_symbol: market } : {}) } });
  if (!res.ok) throw new Error('history unavailable');
  const raw: unknown = JSON.parse(await res.text(), (_k: string, value: unknown, context?: { source?: string }) =>
    typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value) ? field(context?.source) : value);
  const p = row(raw);
  if (!Array.isArray(p.data) || typeof p.hasMore !== 'boolean') throw new RangeError('invalid history page');
  return { data: p.data.map((v: unknown) => v && typeof v === 'object' && !Array.isArray(v) ? row(v) : { unrecognized: v }), hasMore: p.hasMore, prevCursor: p.prevCursor == null ? null : field(p.prevCursor),
    nextCursor: p.nextCursor == null ? null : field(p.nextCursor) };
}

export async function pollGridFills(previous: string | null, page: (cursor: string | null) => Promise<HistoryPage>,
  market: (symbol: string) => HistoryMarket): Promise<Pick<GridObservation, 'fills' | 'historyComplete' | 'fillCursor'>> {
  const rows = new Map<string, { fill: ObservedFill; coordinates: bigint[] }>();
  const cursors = new Set<string | null>();
  let cursor = previous;
  let newest = previous;
  try {
    for (;;) {
      if (cursors.has(cursor)) throw new Error('repeated cursor');
      cursors.add(cursor);
      const p = await page(cursor);
      if (!p.data.length && p.hasMore) throw new Error('empty nonterminal page');
      if (p.data.length && !p.prevCursor) throw new Error('missing polling cursor');
      if (p.prevCursor && (previous !== null || cursors.size === 1)) newest = p.prevCursor;
      for (const r of p.data) {
        if ((maybeInteger(r.traderPdaIndex) ?? 0n) > 0n || (maybeInteger(r.subaccountIndex) ?? 0n) > 0n) continue;
        let params: HistoryMarket | undefined;
        try { params = market(field(r.marketSymbol)); } catch { /* keep foreign or unrecognized symbols */ }
        const fill = mapGridFill(r, params);
        rows.set(fill.fillId, { fill, coordinates: [fill.slot, maybeInteger(r.slotIndex) ?? U64, maybeInteger(r.instructionIndex) ?? U64, maybeInteger(r.eventIndex) ?? U64] });
      }
      // Backfill from the head using next. Poll forward from a saved previous cursor.
      if (previous === null ? !p.hasMore : !p.data.length || (!p.hasMore && p.data.length < 1000)) break;
      cursor = previous === null ? p.nextCursor : p.prevCursor;
      if (!cursor) throw new Error('missing page cursor');
    }
    const ordered = [...rows.values()].sort((a, b) => {
      for (const [i, n] of a.coordinates.entries()) {
        const m = b.coordinates[i]!;
        if (n !== m) return n < m ? -1 : 1;
      }
      return 0;
    });
    return { fills: ordered.map(x => x.fill), historyComplete: true, fillCursor: newest };
  } catch {
    return { fills: [], historyComplete: false, fillCursor: previous };
  }
}
export interface GridOrderStatus extends ObservedOrderStatus { readonly reason: string | null }
export function mapGridStatus(item: Row, decimals: number): GridOrderStatus | null {
  let orderSeq: bigint | undefined;
  try {
    const current = row(item.currentOrderState);
    orderSeq = unsignedOrderId(current.orderSequenceNumber, historySide(current.side));
    return parseGridStatus(item, current, orderSeq, decimals);
  } catch {
    return orderSeq === undefined ? null : { orderSeq, status: 'unknown', filledLots: 0n, reason: null };
  }
}
function parseGridStatus(item: Row, current: Row, orderSeq: bigint, decimals: number): GridOrderStatus {
  const raw = field(current.orderStatus).toLowerCase();
  const events = Array.isArray(item.events) ? item.events.map(row) : [];
  const terminal = events.sort((a, b) => {
    const delta = integer(b.slot) - integer(a.slot) || integer(b.slotIndex ?? 0) - integer(a.slotIndex ?? 0) ||
      integer(b.eventIndex ?? 0) - integer(a.eventIndex ?? 0);
    return delta > 0n ? 1 : delta < 0n ? -1 : 0;
  })[0];
  const reason = current.cancelReason ?? item.cancelReason ?? current.cancellationReason ?? item.cancellationReason ?? current.reason ?? item.reason ??
    (raw === 'cancelled' || raw === 'expired' ? terminal?.reason : null);
  const status = raw === 'active' || raw === 'open' ? 'open' : raw === 'expired' || (raw === 'cancelled' && reason === 'expired') ? 'expired' :
    raw === 'filled' || raw === 'cancelled' ? raw : 'unknown';
  const filledLots = historyLots(current.filledBaseQty, decimals);
  if (filledLots < 0n) throw new RangeError('negative filled lots');
  return { orderSeq, status, filledLots, reason: reason == null ? null : field(reason) };
}
export async function gridStatuses(ids: readonly bigint[], market: string, decimals: number,
  page: (cursor: string | null) => Promise<HistoryPage>): Promise<GridOrderStatus[]> {
  const missing = new Set(ids);
  const found: GridOrderStatus[] = [];
  const seen = new Set<string | null>();
  let cursor: string | null = null;
  while (missing.size) {
    if (seen.has(cursor)) throw new RangeError('repeated order history cursor');
    seen.add(cursor);
    const p = await page(cursor);
    for (const item of p.data) {
      if (item.marketSymbol !== market || maybeInteger(item.traderPdaIndex) !== 0n || maybeInteger(item.traderSubaccountIndex) !== 0n) continue;
      const status = mapGridStatus(item, decimals);
      if (status && missing.delete(status.orderSeq)) found.push(status);
    }
    if (!p.hasMore) break;
    cursor = p.nextCursor;
    if (!cursor) throw new RangeError('missing order history cursor');
  }
  return [...found, ...[...missing].map(orderSeq => ({ orderSeq, status: 'unknown' as const, filledLots: 0n, reason: null }))];
}
