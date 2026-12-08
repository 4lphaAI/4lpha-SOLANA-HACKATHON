import { DEFAULT_PHOENIX_API_URL, getPhoenixProgramAddress } from '@ellipsis-labs/rise';
import type { Instruction } from '@solana/kit';
import type { AgentBuilders, AgentParties } from '../../src/venue/phoenix/agent-builders.ts';
import type { Market } from '../../src/domain/markets.ts';
import type { ObservedFill, PlaceOrder } from '../../src/strategies/grid/io.ts';
import { TOUCH_MARGIN_BPS, TOUCH_MARGIN_MIN_TICKS } from '../../src/strategies/grid/config.ts';

export const cleanupCommand = 'npm run gate:g9 -- --cleanup --live';
export const fillExpectation = 'A one-lot maker fill within 90 seconds is uncertain. Its probability is unmeasured and can be low in a quiet book.';

export async function recoverG9({ live, sends, pending, savedOrders }: {
  live: boolean; sends: readonly { label: string; status: string }[]; pending: boolean; savedOrders: boolean;
}, flatten: () => Promise<void>, exposure: () => Promise<string>, report: (message: string) => void) {
  const placed = sends.some(s => s.label === 'place' && s.status === 'confirmed');
  if (!live || (!placed && !pending && !savedOrders)) return;
  if (placed && !pending) {
    try { await flatten(); report('Automatic cleanup confirmed.'); return; } catch { report('Automatic cleanup failed.'); }
  }
  const details = await exposure().catch(() => 'Orders, position and stops are unknown.');
  report(details);
  report(cleanupCommand);
}

/** Ticks added beyond the signer's touch margin so a one- or two-tick move does not refuse the placement (live, 2026-12-04). */
export const GATE_SPACING_BUFFER_TICKS = 2n;

export function gateSpacing(centre: bigint) {
  // Round the sell line up far enough to pass its own 5 bps touch margin at a centred book, plus a small buffer.
  const denominator = 10_000n - TOUCH_MARGIN_BPS;
  const ticks = (centre * TOUCH_MARGIN_BPS + denominator - 1n) / denominator;
  return (ticks > TOUCH_MARGIN_MIN_TICKS ? ticks : TOUCH_MARGIN_MIN_TICKS) + GATE_SPACING_BUFFER_TICKS;
}

export function assertHistoryBaseline(complete: boolean, fills: readonly ObservedFill[], startSlot: bigint, symbol: string) {
  const priorTrades = new Set(fills.filter(f => f.symbol === symbol && f.tradeType === 'trade').map(f => f.fillId));
  if (!complete || priorTrades.size < 2 ||
      fills.some(f => f.slot <= 0n || f.slot >= startSlot)) throw new Error('expected owner fills strictly before G9 start slot');
}

export type HistoryRoute = 'trades_v2' | 'orders_v2';
type Row = Record<string, unknown>;
const isMainIndex = (value: unknown) => value === 0 || value === '0';
const record = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v);

export async function measureHistory(owner: string, trader: string, confirmOwner: (sample: Row) => Promise<string | null>, request: typeof fetch = fetch) {
  const pages = [];
  const selected: Partial<Record<HistoryRoute, string>> = {};
  for (const route of ['trades_v2', 'orders_v2'] as const) {
    for (const [path, key] of [['traderPda', trader], ['authority', owner]] as const) {
      const url = new URL('/v1/traders/' + encodeURIComponent(key) + '/' + route, DEFAULT_PHOENIX_API_URL);
      url.search = new URLSearchParams({ limit: '1000', trader_pda_index: '0', subaccount_index: '0' }).toString();
      const entry = { path, route, url: url.href, params: Object.fromEntries(url.searchParams), status: 0,
        raw: '', mainAccountRows: 0, ownerRows: 0, ownerSampleSignature: null as string | null, fields: [] as { field: string; type: string; token: string | null }[], error: '' };
      pages.push(entry);
      try {
        const response = await request(url, { redirect: 'error' });
        entry.status = response.status;
        entry.raw = await response.text();
        const page: unknown = JSON.parse(entry.raw, (field: string, value: unknown, ctx?: { source?: string }) => {
          if (/^(baseLotsDelta|baseLotsBefore|baseLotsAfter|virtualQuoteLotsDelta|price)$/i.test(field) || /order.*(id|seq)|fillId/i.test(field)) {
            entry.fields.push({ field, type: value === null ? 'null' : typeof value, token: ctx?.source ?? null });
          }
          return value;
        });
        if (!response.ok || !record(page) || !Array.isArray(page.data)) continue;
        const main = page.data.filter((r: unknown) => record(r) && isMainIndex(r.traderPdaIndex) &&
          isMainIndex(route === 'trades_v2' ? r.subaccountIndex : r.traderSubaccountIndex) &&
          (r.authority === undefined || r.authority === owner) && (r.traderAddress === undefined || r.traderAddress === trader));
        entry.mainAccountRows = main.length;
        const sample: unknown = main[0];
        if (!record(sample) || main.length !== page.data.length || sample.traderId == null ||
            !main.every((r: Row) => r.traderId === sample.traderId && r.userId === sample.userId)) continue;
        entry.ownerSampleSignature = await confirmOwner(sample);
        if (entry.ownerSampleSignature) {
          entry.ownerRows = main.length;
          selected[route] ??= key;
        }
      } catch { entry.error = 'request or response could not be read'; }
    }
  }
  return { pages, selected };
}

export function probeOutcome(ok: boolean, failedProgram: string | null, failedIndex: number | null, probeIndex: number, restingAfter?: number) {
  if (!ok) return failedProgram === getPhoenixProgramAddress() && failedIndex === probeIndex ? 'Phoenix failed transaction' : 'inconclusive';
  if (restingAfter === undefined) return 'transaction succeeded';
  return restingAfter ? 'order rested; touch may have moved' : 'transaction succeeded; order dropped';
}

/**
 * The staging buy of the reduce-only probe runs only inside an unsigned simulation, never sent: a limit 1 % above
 * the FIFO ask lets it fill against spline liquidity too (gate G9, 2026-12-04: a limit at the ask did not fill).
 */
export const setupBuyLimit = (ask: bigint): bigint => (ask * 10_100n + 9_999n) / 10_000n;

export async function probeOrders(builders: Pick<AgentBuilders, 'postOnly' | 'marketOrder'>, parties: AgentParties & { symbol: Market },
  order: PlaceOrder, ask: bigint, bid: bigint, limited: (lots: bigint, ticks: bigint) => void,
  simulate: (name: 'crossingPostOnly' | 'unfillableReduceIoc', ixs: Instruction[]) => Promise<void>) {
  if (bid <= 1n || ask <= bid) throw new Error('probe needs a two-sided book');
  limited(1n, setupBuyLimit(ask) > ask + 1n ? setupBuyLimit(ask) : ask + 1n);
  await simulate('crossingPostOnly', [await builders.postOnly({ ...parties, order: { ...order, side: 'buy', lots: 1n, priceTicks: ask } })]);
  // Stage a long in the same unsigned simulation so rejection on a flat account cannot answer the IOC question.
  // The setup buys at most 1 % above the ask. The reduce-only sell still requires a bid above the ask: unfillable.
  const setup = await builders.marketOrder({ ...parties, lots: 1n, side: 'buy', limitTicks: setupBuyLimit(ask), reduceOnly: false });
  const ioc = await builders.marketOrder({ ...parties, lots: 1n, side: 'sell', limitTicks: ask + 1n, reduceOnly: true });
  await simulate('unfillableReduceIoc', [setup, ioc]);
}

