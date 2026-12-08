'use client';
// Read-only tables of a public agent run: its open orders and its activity. Display only: no figure here reaches a transaction.
import { Table, Side, price, qty, usd } from './manual/AccountTables';
import { shortAddress } from '../lib/wallet/WalletProvider';
import type { ActivityItem, AgentView } from '../lib/agent/types';

type Run = Pick<AgentView, 'strategyId' | 'market' | 'startedAt' | 'stoppedAt' | 'dca' | 'range' | 'regime'>;
export interface RunOrder { readonly symbol: string; readonly side: string; readonly price: string; readonly size: string; readonly filled?: string; readonly reduceOnly?: boolean }
export interface FillItem { readonly symbol?: unknown; readonly time?: unknown; readonly signature?: unknown; readonly fields?: Readonly<Record<string, unknown>> }

const num = (v: unknown) => (v == null || v === '' ? NaN : Number(v));
const sameMarket = (s: unknown, market: string) => String(s ?? '').replace(/-PERP$/i, '').toUpperCase() === market;
const samePrice = (a: unknown, b: unknown) => Math.abs(num(a) - num(b)) <= Math.max(1e-9, Math.abs(num(b)) * 1e-6);

function gridRange(a: Run) {
  const r = a.range ?? a.regime?.grid;
  return r ? [num(r.lowerPrice), num(r.upperPrice)] as const : null;
}

/** What an open order is for, from the agent's own plan (the same levels the chart draws). */
export function orderLabel(a: Run, o: Pick<RunOrder, 'price' | 'reduceOnly'>): string {
  const add = a.dca?.adds.find(x => !x.filled && samePrice(o.price, x.price));
  if (add) return 'DCA add ' + add.k;
  if (a.dca && samePrice(o.price, a.dca.takeProfitPrice)) return 'Take profit';
  const range = gridRange(a), p = num(o.price);
  if (range && p >= range[0] * 0.999 && p <= range[1] * 1.001) return 'Grid level';
  return o.reduceOnly ? 'Reduce only' : 'Limit';
}

export function PublicOrders({ a, orders, mark, empty }: { a: Run; orders: readonly RunOrder[]; mark: number | null; empty: string }) {
  const sorted = [...orders].sort((x, y) => num(y.price) - num(x.price));
  return <Table empty={empty} head={[['Order', 'l'], ['Type', 'l'], 'Price', 'From mark', 'Size', 'Value']}>
    {sorted.map((o, i) => {
      const p = num(o.price), size = num(o.size), away = mark && Number.isFinite(p) ? (p / mark - 1) * 100 : NaN;
      return <tr key={o.side + o.price + i}>
        <td className="acct-l"><span className="acct-symbol">{a.market}</span> <Side side={o.side} /></td>
        <td className="acct-l">{orderLabel(a, o)}{o.reduceOnly ? ' · Reduce only' : ''}</td>
        <td>{price(o.price)}</td>
        <td>{Number.isFinite(away) ? (away > 0 ? '+' : '') + away.toFixed(2) + '%' : '--'}</td>
        <td>{qty(o.size)} {a.market}</td>
        <td>{usd(size * p)}</td>
      </tr>;
    })}
  </Table>;
}

export type RunActivityRow =
  | { readonly t: string; readonly type: 'event'; readonly label: string; readonly text: string; readonly signature: string | null; readonly repeats: number }
  | { readonly t: string; readonly type: 'fill'; readonly label: string; readonly side: string; readonly size: string; readonly price: string;
      readonly fee: number; readonly realized: number; readonly liquidity: string; readonly signature: string | null };

const kinds: Record<string, string> = { deployed: 'Deployed', opened: 'Opened', rebalanced: 'Rebalance', funding_paid: 'Funding',
  exited: 'Exited', grid_fill: 'Grid fill', regime_switch: 'Mode switch', paused: 'Paused', resumed: 'Resumed', stopped: 'Stopped',
  withdrawn: 'Withdrawn', revoked: 'Revoked', held: 'Held', error: 'Error', swapped: 'Swap' };
const kindLabel = (k: string) => kinds[k] ?? (k ? k.charAt(0).toUpperCase() + k.slice(1).replace(/_/g, ' ') : 'Event');

function fillLabel(a: Run, f: FillItem): string {
  const sig = typeof f.signature === 'string' ? f.signature : null;
  const round = sig ? a.dca?.rounds?.find(r => r.openSignature === sig) : undefined;
  if (round) return 'Round ' + round.roundNo + ' open';
  const add = a.dca?.adds.find(x => x.filled && samePrice(f.fields?.price, x.price));
  if (add) return 'DCA add ' + add.k;
  if (a.dca && samePrice(f.fields?.price, a.dca.takeProfitPrice)) return 'Take profit';
  if (a.strategyId === 'grid' || a.regime?.mode === 'grid') return 'Grid fill';
  return num(f.fields?.realizedPnl) ? 'Close' : 'Fill';
}

/**
 * The run's activity, newest first: the plane's events plus the account's fills in this market during the run (the same
 * window the chart marks use). A fill whose transaction already has a plane event is shown once, as the event. Repeated
 * identical events in a row (a hold retried) collapse into one row with a count.
 */
export function runActivity(a: Run, events: readonly ActivityItem[], fills: readonly FillItem[]): RunActivityRow[] {
  const start = a.startedAt ? Date.parse(a.startedAt) : NaN, end = a.stoppedAt ? Date.parse(a.stoppedAt) : Infinity;
  const signed = new Set(events.flatMap(e => e.signature ? [e.signature] : []));
  const rows: RunActivityRow[] = events.map(e => ({ t: e.t, type: 'event', label: kindLabel(e.kind), text: e.text, signature: e.signature ?? null, repeats: 1 }));
  for (const f of fills) {
    const t = typeof f.time === 'string' ? f.time : '', at = Date.parse(t), sig = typeof f.signature === 'string' ? f.signature : null;
    if (!sameMarket(f.symbol, a.market) || !(at >= start && at <= end) || (sig && signed.has(sig))) continue;
    const side = String(f.fields?.side ?? '').toLowerCase();
    if (!/^(buy|sell)$/.test(side) || !(num(f.fields?.price) > 0) || !(num(f.fields?.size) > 0)) continue;
    rows.push({ t: new Date(at).toISOString(), type: 'fill', label: fillLabel(a, f), side, size: String(f.fields?.size), price: String(f.fields?.price),
      fee: num(f.fields?.fee), realized: num(f.fields?.realizedPnl), liquidity: String(f.fields?.liquidity ?? ''), signature: sig });
  }
  rows.sort((x, y) => Date.parse(y.t) - Date.parse(x.t));
  const out: RunActivityRow[] = [];
  for (const r of rows) {
    const last = out.at(-1);
    if (r.type === 'event' && !r.signature && last?.type === 'event' && !last.signature && last.label === r.label && last.text === r.text) {
      out[out.length - 1] = { ...last, repeats: last.repeats + 1 };
    } else out.push(r);
  }
  return out;
}

const when = (t: string) => new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export function PublicActivity({ a, rows, empty }: { a: Run; rows: readonly RunActivityRow[]; empty: string }) {
  return <Table empty={empty} head={[['Time', 'l'], ['Event', 'l'], ['Details', 'l'], 'Transaction']}>
    {rows.map((r, i) => <tr key={r.t + r.type + i}>
      <td className="acct-l"><time dateTime={r.t} title={new Date(r.t).toLocaleString()}>{when(r.t)}</time></td>
      <td className="acct-l">{r.label}</td>
      <td className="acct-l run-activity-detail">{r.type === 'event'
        ? <>{r.text}{r.repeats > 1 && <small> · {r.repeats} times</small>}</>
        : <><Side side={r.side} /> {qty(r.size)} {a.market} at {price(r.price)}
          {r.liquidity && <small> · {r.liquidity === 'maker' ? 'Maker' : r.liquidity === 'taker' ? 'Taker' : r.liquidity}</small>}
          {Number.isFinite(r.fee) && <small> · Fee {usd(r.fee)}</small>}
          {Number.isFinite(r.realized) && r.realized !== 0 && <small className={r.realized > 0 ? 'acct-up' : 'acct-down'}> · Realized {usd(r.realized, true)}</small>}</>}</td>
      <td>{r.signature ? <a href={'https://solscan.io/tx/' + encodeURIComponent(r.signature)} target="_blank" rel="noreferrer">{shortAddress(r.signature)}</a> : '--'}</td>
    </tr>)}
  </Table>;
}
