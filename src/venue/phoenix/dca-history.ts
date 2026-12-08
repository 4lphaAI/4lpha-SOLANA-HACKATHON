// Futures DCA history reads (docs/specs/futures-dca.md v0.4.1 sections 3.7, 4.1, 5.1 and 5.8). FULL-CHAIN ITEM.
// Pure mappers from Phoenix's REST rows to the engine's contract (src/strategies/futures-dca/io.ts), plus thin
// fetchers that page to completion. Every number is parsed exactly (dca-parse.ts); a row that will not parse is
// never turned into a fake trade or record: it is reported as unparsed so the engine keeps it unresolved (spec 4.1).
// Any failed request or unfinished paging gives `{ available: false }`, never an empty success (spec 5.1, R51).
import type { PhoenixClient } from '@ellipsis-labs/rise';
import type {
  Available, DcaCloseReason, DcaOrderRecord, DcaPositionRecord, DcaTrade, DcaTradeKind, TradeSide,
} from '../../strategies/futures-dca/io.ts';
import { exactLots, exactMicro, exactTicks } from './dca-parse.ts';
import { historySide, integer, maybeInteger, row, unsignedOrderId, type HistoryPage } from './grid-history.ts';
import { clientOrderIdOf } from './grid-reader.ts';

type Row = Record<string, unknown>;

/** Phoenix's on-chain asset index of the quote asset (USDC) in collateral history (docs: 4294967295). */
export const QUOTE_ASSET_INDEX = 4294967295n;
/** Collateral events that count as an external flow (spec 3.7, ruling 7). */
const FLOW_CATEGORIES = new Set(['deposit', 'withdrawal', 'transfer']);
/** Instructions whose taker fills are conditional-order executions (Grid's inference, `grid-history.ts:67`). */
const CONDITIONAL_INSTRUCTIONS = new Set(['executestoploss', 'executeconditionalorders', 'executeconditionalorder', 'executepositionconditionalorder']);
/**
 * Order statuses that end an order's life. Anything else, an unknown or new value included, is non-terminal:
 * an order is never released on a status the build does not recognize (spec 4.1 item 3, 6 reservations).
 */
const TERMINAL_STATUSES = new Set(['filled', 'cancelled', 'canceled', 'expired', 'rejected']);
const CLOSE_REASONS: readonly DcaCloseReason[] = ['closed', 'reversed', 'liquidated', 'adl', 'marketSettled', 'takeProfit', 'stopLoss'];
/** Bound on paging loops: past it the read is unavailable rather than partial. */
const MAX_PAGES = 50;

export interface HistoryMarketFacts {
  readonly symbol: string;
  /** micro-USDC per whole token per tick: tickSize x 10^baseLotsDecimals. */
  readonly tickMicro: bigint;
  readonly baseLotsDecimals: number;
}

const str = (v: unknown): string => {
  if (typeof v !== 'string' || v.length === 0) throw new RangeError('invalid history field');
  return v;
};
const nonNegative = (v: unknown): bigint => {
  const n = integer(v);
  if (n < 0n) throw new RangeError('negative coordinate');
  return n;
};
const smallInt = (v: unknown): number => {
  const n = nonNegative(v);
  if (n > 2_147_483_647n) throw new RangeError('coordinate out of range');
  return Number(n);
};
const inMainAccount = (r: Row, sub: 'subaccountIndex' | 'traderSubaccountIndex'): boolean =>
  (maybeInteger(r.traderPdaIndex) ?? -1n) === 0n && (maybeInteger(r[sub]) ?? -1n) === 0n;

// ------------------------------------------------------------------------------------------------ trades

export interface DcaTradeRead {
  /** Parsed trades of the main account in every market, oldest first, deduplicated by key. */
  readonly rows: readonly DcaTrade[];
  /** Rows of the main account that would not parse: their best-effort keys, kept unresolved by the engine. */
  readonly unparsed: readonly string[];
  readonly complete: boolean;
  readonly cursor: string | null;
}

/** The coordinate key of a trade-history row, or null when its coordinates themselves are invalid. */
export function tradeKeyOf(r: Row): string | null {
  try {
    return [nonNegative(r.slot), smallInt(r.slotIndex), smallInt(r.instructionIndex), smallInt(r.eventIndex)].join(':');
  } catch {
    return null;
  }
}

/**
 * One trade-history-v2 row of the main account as a DcaTrade. Throws when anything does not parse exactly; the
 * caller reports the row as unparsed. `market` gives the facts of the row's market (throws for an unknown one).
 */
export function mapDcaTrade(r: Row, market: (symbol: string) => HistoryMarketFacts): DcaTrade {
  const symbol = str(r.marketSymbol);
  const facts = market(symbol);
  const slot = nonNegative(r.slot);
  const slotIndex = smallInt(r.slotIndex);
  const instructionIndex = smallInt(r.instructionIndex);
  const eventIndex = smallInt(r.eventIndex);
  const before = exactLots(str(r.baseLotsBefore), facts.baseLotsDecimals);
  const after = exactLots(str(r.baseLotsAfter), facts.baseLotsDecimals);
  const delta = exactLots(str(r.baseLotsDelta), facts.baseLotsDecimals);
  if (delta === 0n || after - before !== delta) throw new RangeError('invalid trade delta');
  const side: TradeSide = delta > 0n ? 'buy' : 'sell';
  if (r.liquidity !== 'maker' && r.liquidity !== 'taker') throw new RangeError('unknown liquidity');
  const priceTicks = exactTicks(str(r.price), facts.tickMicro);
  if (priceTicks <= 0n) throw new RangeError('non-positive price');
  const instruction = typeof r.instructionType === 'string' ? r.instructionType.toLowerCase().replaceAll('_', '') : '';
  let kind: DcaTradeKind;
  if (r.tradeType === 'liquidation' || r.tradeType === 'adl') kind = r.tradeType;
  else if (r.tradeType === 'stop') kind = 'conditional';
  else if (r.tradeType === 'limit' || r.tradeType === 'market') kind = CONDITIONAL_INSTRUCTIONS.has(instruction) && r.liquidity === 'taker' ? 'conditional' : 'trade';
  else kind = 'other';
  if (r.signature !== null && r.signature !== undefined && typeof r.signature !== 'string') throw new RangeError('invalid signature');
  return {
    key: [slot, slotIndex, instructionIndex, eventIndex].join(':'),
    signature: typeof r.signature === 'string' && r.signature.length ? r.signature : null,
    slot, slotIndex, instructionIndex, eventIndex, symbol, side, lots: delta > 0n ? delta : -delta, priceTicks,
    orderSeq: r.orderSequenceNumber === null || r.orderSequenceNumber === undefined ? null : unsignedOrderId(r.orderSequenceNumber, side),
    baseLotsAfter: after, kind,
  };
}

const compareKeys = (a: DcaTrade, b: DcaTrade): number => {
  if (a.slot !== b.slot) return a.slot < b.slot ? -1 : 1;
  return a.slotIndex - b.slotIndex || a.instructionIndex - b.instructionIndex || a.eventIndex - b.eventIndex;
};

/**
 * Page trade history v2 from `previous` (Grid's cursor semantics: a null cursor backfills from the head with
 * `nextCursor`; a saved cursor polls forward with `prevCursor`). Rows of other trader accounts are skipped.
 */
export async function pollDcaTrades(previous: string | null, page: (cursor: string | null) => Promise<HistoryPage>,
  market: (symbol: string) => HistoryMarketFacts): Promise<Available<DcaTradeRead>> {
  const rows = new Map<string, DcaTrade>();
  const unparsed = new Set<string>();
  const cursors = new Set<string | null>();
  let cursor = previous;
  let newest = previous;
  try {
    for (let n = 0; ; n++) {
      if (n >= MAX_PAGES || cursors.has(cursor)) throw new Error('trade paging did not finish');
      cursors.add(cursor);
      const p = await page(cursor);
      if (!p.data.length && p.hasMore) throw new Error('empty nonterminal page');
      if (p.data.length && !p.prevCursor) throw new Error('missing polling cursor');
      if (p.prevCursor && (previous !== null || cursors.size === 1)) newest = p.prevCursor;
      for (const r of p.data) {
        if (!inMainAccount(r, 'subaccountIndex')) continue;
        try {
          const t = mapDcaTrade(r, market);
          rows.set(t.key, t);
        } catch {
          unparsed.add(tradeKeyOf(r) ?? 'unkeyed:' + JSON.stringify(r, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v)));
        }
      }
      if (previous === null ? !p.hasMore : !p.data.length || (!p.hasMore && p.data.length < 1000)) break;
      cursor = previous === null ? p.nextCursor : p.prevCursor;
      if (!cursor) throw new Error('missing page cursor');
    }
  } catch {
    return { available: false };
  }
  return { available: true, value: { rows: [...rows.values()].sort(compareKeys), unparsed: [...unparsed].sort(), complete: true, cursor: newest } };
}

// ------------------------------------------------------------------------------------------------ positions

const keyOf3 = (k: unknown): string => {
  const o = row(k);
  return [nonNegative(o.slot), smallInt(o.slotIndex), smallInt(o.eventIndex)].join(':');
};

/**
 * A positions-API summary plus its position trades as a DcaPositionRecord (spec 4.1 item 2). Throws when the
 * identity fields do not parse; amounts that do not parse leave `netPnlMicro` null and the record incomplete.
 */
export function mapDcaPosition(summary: Row, trades: readonly Row[] | null): DcaPositionRecord {
  const positionId = str(summary.positionId);
  const symbol = str(summary.marketSymbol);
  const status = summary.status === 'open' || summary.status === 'closed' ? summary.status : 'unknown';
  const side = summary.side === 'long' || summary.side === 'short' ? summary.side : 'unknown';
  const openKey = keyOf3(summary.openKey);
  let complete = summary.complete === true;
  let closeReason: DcaCloseReason | null = null;
  if (summary.closeReason !== null && summary.closeReason !== undefined) {
    closeReason = (CLOSE_REASONS as readonly unknown[]).includes(summary.closeReason) ? (summary.closeReason as DcaCloseReason) : 'unknown';
  }
  let netPnlMicro: bigint | null = null;
  try {
    netPnlMicro = exactMicro(str(summary.netPnl));
  } catch {
    complete = false;
  }
  const mapped: { key: string; tpsl: 'takeProfit' | 'stopLoss' | null }[] = [];
  if (trades === null) complete = false;
  else {
    for (const t of trades) {
      try {
        const tpsl = t.tpsl === null || t.tpsl === undefined ? null : t.tpsl === 'takeProfit' || t.tpsl === 'stopLoss' ? t.tpsl : undefined;
        if (tpsl === undefined) throw new RangeError('unknown tpsl');
        mapped.push({ key: keyOf3(t), tpsl });
      } catch {
        // an unreadable trade of the position: its record cannot be trusted as complete
        complete = false;
      }
    }
  }
  // Phoenix lists a position's trades newest first (its cursor fetches "older results"); keep them oldest first by
  // chain coordinates so `trades.at(-1)` is the closing trade for every reader (Fable F2).
  const coords = (k: string) => k.split(':').map((x) => BigInt(x));
  mapped.sort((a, b) => {
    const x = coords(a.key);
    const y = coords(b.key);
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
    return 0;
  });
  // a closed record whose own closing trade is missing from the list cannot be trusted as complete
  if (status === 'closed' && summary.closeKey !== null && summary.closeKey !== undefined) {
    try {
      const closeKey = keyOf3(summary.closeKey);
      if (!mapped.some((t) => t.key === closeKey)) complete = false;
    } catch {
      complete = false;
    }
  }
  return { positionId, symbol, status, side, openKey, closeReason, complete, netPnlMicro, trades: mapped };
}

export interface JsonPage {
  readonly data: readonly Row[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

/** Page a cursor-paged route to completion; throws past MAX_PAGES or on a repeated or missing cursor. */
async function allPages(page: (cursor: string | null) => Promise<JsonPage>, stop?: (p: JsonPage) => boolean): Promise<Row[]> {
  const out: Row[] = [];
  const seen = new Set<string | null>();
  let cursor: string | null = null;
  for (let n = 0; ; n++) {
    if (n >= MAX_PAGES || seen.has(cursor)) throw new Error('paging did not finish');
    seen.add(cursor);
    const p = await page(cursor);
    out.push(...p.data);
    if (!p.hasMore || stop?.(p)) return out;
    cursor = p.nextCursor;
    if (!cursor) throw new Error('missing page cursor');
  }
}

export interface PositionQuery {
  /** Records by id (the bound position, owned residuals). */
  readonly positionIds: readonly string[];
  /** Also every position of the market whose opening trade is at or after this slot. */
  readonly sinceSlot: bigint | null;
}

export interface PositionApi {
  /** GET /v1/users/{owner}/positions?traderPdaIndex=0&marketSymbol=..., newest first, one page. */
  list(cursor: string | null): Promise<JsonPage>;
  /** GET /v1/users/{owner}/positions/{id}?traderPdaIndex=0 */
  get(positionId: string): Promise<Row>;
  /** GET /v1/users/{owner}/positions/{id}/trades?traderPdaIndex=0, one page. */
  trades(positionId: string, cursor: string | null): Promise<JsonPage>;
}

/**
 * The records the engine asked for (spec 5.1): each by id, plus every position of the market opened at or after
 * `sinceSlot` (owned residuals, unexplained positions, an open's fast close). Cross-account positions only.
 * Unavailable on any failure: a missing record is never "no position".
 */
export async function readDcaPositions(api: PositionApi, market: string, q: PositionQuery): Promise<Available<DcaPositionRecord[]>> {
  try {
    const summaries = new Map<string, Row>();
    if (q.sinceSlot !== null) {
      const since = q.sinceSlot;
      const openSlot = (r: Row) => nonNegative(row(r.openKey).slot);
      // The listing's sort key is not documented as the opening trade, so it is paged to completion (bounded):
      // stopping at the first older position could miss a newer one further down (an owned residual).
      const listed = await allPages((c) => api.list(c));
      for (const r of listed) {
        if (r.marketSymbol !== market || !inMainAccount(r, 'subaccountIndex')) continue;
        if (openSlot(r) >= since) summaries.set(str(r.positionId), r);
      }
    }
    for (const id of q.positionIds) {
      if (summaries.has(id)) continue;
      const r = row(await api.get(id));
      if (str(r.positionId) !== id) throw new Error('position id mismatch');
      if (r.marketSymbol !== market || !inMainAccount(r, 'subaccountIndex')) throw new Error('position outside the agent market');
      summaries.set(id, r);
    }
    const records: DcaPositionRecord[] = [];
    for (const [id, s] of summaries) {
      const trades = await allPages((c) => api.trades(id, c));
      records.push(mapDcaPosition(s, trades));
    }
    return { available: true, value: records };
  } catch {
    return { available: false };
  }
}

// ------------------------------------------------------------------------------------------------ order history

/**
 * An order-history-v2 row as a DcaOrderRecord, or null when its coordinates do not parse (it then matches nothing).
 * Filled lots: a resting order's from its current state; an order that never rested (an IOC) from its fills before
 * placement; null when the needed aggregate is absent or the two disagree in kind (never a guessed zero).
 */
export function mapDcaOrderRow(item: Row, baseLotsDecimals: number): DcaOrderRecord | null {
  let slot: bigint;
  let slotIndex: number;
  let instructionIndex: number;
  try {
    slot = nonNegative(item.slot);
    slotIndex = smallInt(item.slotIndex);
    instructionIndex = smallInt(item.instructionIndex);
  } catch {
    return null;
  }
  const intended = item.intended && typeof item.intended === 'object' ? row(item.intended) : null;
  const placed = item.placedOrder && typeof item.placedOrder === 'object' ? row(item.placedOrder) : null;
  const current = item.currentOrderState && typeof item.currentOrderState === 'object' ? row(item.currentOrderState) : null;
  const before = item.fillBeforePlacement && typeof item.fillBeforePlacement === 'object' ? row(item.fillBeforePlacement) : null;
  let clientOrderId: bigint | null = null;
  try {
    const raw = placed?.clientOrderId ?? intended?.clientOrderId;
    clientOrderId = raw === null || raw === undefined ? null : clientOrderIdOf(raw);
  } catch {
    clientOrderId = null;
  }
  let orderSeq: bigint | null = null;
  try {
    const src = placed ?? current;
    if (src) orderSeq = unsignedOrderId(src.orderSequenceNumber, historySide(src.side));
  } catch {
    orderSeq = null;
  }
  let fillsBeforePlacement: number | null = null;
  let beforeLots: bigint | null = null;
  try {
    if (before) {
      fillsBeforePlacement = smallInt(before.totalNumFills);
      beforeLots = exactLots(str(before.totalBaseQtyFilled), baseLotsDecimals);
      if (beforeLots < 0n || (fillsBeforePlacement === 0) !== (beforeLots === 0n)) throw new RangeError('contradictory fill aggregate');
    }
  } catch {
    fillsBeforePlacement = null;
    beforeLots = null;
  }
  let currentLots: bigint | null = null;
  try {
    if (current) {
      currentLots = exactLots(str(current.filledBaseQty), baseLotsDecimals);
      if (currentLots < 0n) throw new RangeError('negative filled lots');
    }
  } catch {
    currentLots = null;
  }
  let filledLots: bigint | null;
  if (placed) {
    // A resting order: its current state counts its fills; a positive pre-placement aggregate as well would be
    // counted twice or not at all depending on Phoenix's convention, so the total is unknown.
    filledLots = beforeLots !== null && beforeLots > 0n ? null : currentLots;
  } else {
    filledLots = current ? null : beforeLots;
  }
  const status = typeof item.status === 'string' ? item.status : '';
  const currentStatus = current && typeof current.orderStatus === 'string' ? current.orderStatus.toLowerCase() : null;
  // A resting order keeps the row status "placed" for life; its current state carries the end (cancelled, filled,
  // expired). Live 2026-12-07: cancelled adds read as not terminal, so the signer never settled them and held the
  // slots' allowance. An order that never rested ends by the row status.
  const terminal = placed
    ? currentStatus !== null && TERMINAL_STATUSES.has(currentStatus)
    : TERMINAL_STATUSES.has(status.toLowerCase()) && (currentStatus === null || TERMINAL_STATUSES.has(currentStatus));
  return { slot, slotIndex, instructionIndex, clientOrderId, orderSeq, status, placedOrderPresent: placed !== null, fillsBeforePlacement, filledLots, terminal };
}

export interface OrderRowQuery {
  /** Our instructions: slot, the transaction index when known, the Phoenix instruction ordinal. */
  readonly instructions: readonly { readonly slot: bigint; readonly slotIndex: number | null; readonly instructionIndex: number }[];
  /** Our add orders by sequence. */
  readonly orderSeqs: readonly bigint[];
  /** Our add orders by client order id (deployment-tagged). */
  readonly clientOrderIds: readonly bigint[];
}

const matchesQuery = (r: DcaOrderRecord, q: OrderRowQuery): boolean =>
  q.instructions.some((w) => r.slot === w.slot && r.instructionIndex === w.instructionIndex && (w.slotIndex === null || r.slotIndex === w.slotIndex)) ||
  (r.orderSeq !== null && q.orderSeqs.includes(r.orderSeq)) ||
  (r.clientOrderId !== null && q.clientOrderIds.includes(r.clientOrderId));

/** The rows of one market and the main account that match the query (pure). */
export function matchOrderRows(items: readonly Row[], market: string, baseLotsDecimals: number, q: OrderRowQuery): DcaOrderRecord[] {
  const out: DcaOrderRecord[] = [];
  for (const item of items) {
    if (item.marketSymbol !== market || !inMainAccount(item, 'traderSubaccountIndex')) continue;
    const r = mapDcaOrderRow(item, baseLotsDecimals);
    if (r && matchesQuery(r, q)) out.push(r);
  }
  return out;
}

/**
 * Order history v2 is sorted by last update (FINDINGS: orders_v2), so a match can sit on any page: page to
 * completion (bounded) and match. Unavailable on any failure or when paging does not finish.
 */
export async function readDcaOrderRows(page: (cursor: string | null) => Promise<HistoryPage>, market: string, baseLotsDecimals: number,
  q: OrderRowQuery): Promise<Available<DcaOrderRecord[]>> {
  if (!q.instructions.length && !q.orderSeqs.length && !q.clientOrderIds.length) return { available: true, value: [] };
  try {
    const items = await allPages(async (c) => {
      const p = await page(c);
      return { data: p.data, hasMore: p.hasMore, nextCursor: p.nextCursor };
    });
    return { available: true, value: matchOrderRows(items, market, baseLotsDecimals, q) };
  } catch {
    return { available: false };
  }
}

/**
 * Spec 4.1 item 3, the zero-fill predicate: exactly one matched row, never placed, an explicit fill aggregate of zero,
 * zero filled lots and a terminal status. Anything else (unknown status, null fields, duplicates, a positive quantity)
 * is not proof.
 */
export function zeroFillProven(rows: readonly DcaOrderRecord[]): boolean {
  if (rows.length !== 1) return false;
  const r = rows[0]!;
  return !r.placedOrderPresent && r.fillsBeforePlacement === 0 && r.filledLots === 0n && r.terminal;
}

// ------------------------------------------------------------------------------------------------ collateral flows

export interface DeployCoordinates {
  readonly slot: bigint;
  readonly slotIndex: number;
}

/**
 * Spec 3.7 (ruling 7): true when any deposit, withdrawal or transfer of the quote asset in the main account
 * happened after the deploy transaction. Offsetting flows still count. Throws on a row it cannot place in time.
 */
export function externalFlowAfter(rows: readonly Row[], deploy: DeployCoordinates): boolean {
  for (const r of rows) {
    if (!inMainAccount(r, 'traderSubaccountIndex')) continue;
    if ((maybeInteger(r.assetIndex) ?? -1n) !== QUOTE_ASSET_INDEX) continue;
    if (typeof r.category !== 'string' || !FLOW_CATEGORIES.has(r.category)) continue;
    const slot = nonNegative(r.slot);
    const slotIndex = smallInt(r.slotIndex);
    if (slot > deploy.slot || (slot === deploy.slot && slotIndex > deploy.slotIndex)) return true;
  }
  return false;
}

/**
 * Page trader collateral history v2 (newest first) until an event at or before the deploy coordinates is seen or the
 * history ends, then decide. Unavailable on any failure.
 */
export async function readExternalFlow(page: (cursor: string | null) => Promise<JsonPage>, deploy: DeployCoordinates): Promise<Available<boolean>> {
  try {
    const atOrBefore = (r: Row) => {
      const slot = nonNegative(r.slot);
      return slot < deploy.slot || (slot === deploy.slot && smallInt(r.slotIndex) <= deploy.slotIndex);
    };
    const rows = await allPages(page, (p) => p.data.some(atOrBefore));
    return { available: true, value: externalFlowAfter(rows, deploy) };
  } catch {
    return { available: false };
  }
}

// ------------------------------------------------------------------------------------------------ fetchers

/** GET a Phoenix REST route, keeping integer tokens beyond 2^53 as their source text (as Grid's historyPage). */
export async function apiGet(client: PhoenixClient, path: string, params: Record<string, string | number>): Promise<Row> {
  const res = await client.api.fetch('GET', path, { params });
  if (!res.ok) throw new Error('history unavailable');
  const raw: unknown = JSON.parse(await res.text(), (_k: string, value: unknown, context?: { source?: string }) =>
    typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value) ? str(context?.source) : value);
  return row(raw);
}

export function jsonPage(r: Row): JsonPage {
  if (!Array.isArray(r.data) || typeof r.hasMore !== 'boolean') throw new RangeError('invalid page');
  return {
    data: r.data.map((v: unknown) => row(v)),
    hasMore: r.hasMore,
    nextCursor: r.nextCursor === null || r.nextCursor === undefined ? null : str(r.nextCursor),
  };
}

/** The positions API of one owner and market, over the Rise client's HTTP transport. */
export function phoenixPositionApi(client: PhoenixClient, owner: string, market: string): PositionApi {
  const base = '/v1/users/' + encodeURIComponent(owner) + '/positions';
  return {
    async list(cursor) {
      return jsonPage(await apiGet(client, base, { traderPdaIndex: 0, marketSymbol: market, limit: 50, ...(cursor ? { cursor } : {}) }));
    },
    async get(positionId) {
      return apiGet(client, base + '/' + encodeURIComponent(positionId), { traderPdaIndex: 0 });
    },
    async trades(positionId, cursor) {
      return jsonPage(await apiGet(client, base + '/' + encodeURIComponent(positionId) + '/trades', { traderPdaIndex: 0, limit: 1000, ...(cursor ? { cursor } : {}) }));
    },
  };
}

/** One page of trader collateral history v2 (newest first). */
export function phoenixCollateralPage(client: PhoenixClient, trader: string): (cursor: string | null) => Promise<JsonPage> {
  return async (cursor) => jsonPage(await apiGet(client, '/v1/traders/' + encodeURIComponent(trader) + '/collateral-history-v2',
    { limit: 1000, ...(cursor ? { nextCursor: cursor } : {}) }));
}
