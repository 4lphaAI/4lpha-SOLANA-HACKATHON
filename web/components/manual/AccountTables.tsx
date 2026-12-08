'use client';
// Display tables for the owner's Phoenix main account. Display only: no figure here reaches a transaction.
import type { ReactNode } from 'react';
import type { Account, Conditional } from '../../lib/manual/client';
import { MarketTokenMark } from '../market/MarketPicker';
import { PnlShare } from '../share/PnlShare';

const n = (v: string | number | null | undefined) => (v == null || v === '' ? NaN : Number(v));
export function price(v: string | number | null | undefined) {
  const x = n(v);
  if (!Number.isFinite(x)) return '--';
  return x.toLocaleString('en-US', x >= 1000 ? { maximumFractionDigits: 2 } : { minimumFractionDigits: 2, maximumFractionDigits: 4 });
}
export function usd(v: number, signed = false) {
  if (!Number.isFinite(v)) return '--';
  const sign = v < 0 ? '-' : signed && v > 0 ? '+' : '';
  const a = Math.abs(v);
  return sign + '$' + a.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: a !== 0 && a < 0.01 ? 6 : 2 });
}
export function qty(v: string | number | null | undefined) {
  const x = n(v);
  return Number.isFinite(x) ? x.toLocaleString('en-US', { maximumFractionDigits: 8 }) : '--';
}
const tone = (v: number) => (v > 0 ? 'acct-up' : v < 0 ? 'acct-down' : '');

export function Table({ head, children, empty }: { head: (string | [string, 'l' | 'r'])[]; children: ReactNode[]; empty: string }) {
  return (
    <div className="acct-wrap">
      <table className="acct-table">
        <thead>
          <tr>
            {head.map((h) => {
              const [label, align] = Array.isArray(h) ? h : [h, 'r'];
              return <th key={label} className={align === 'l' ? 'acct-l' : undefined}>{label}</th>;
            })}
          </tr>
        </thead>
        <tbody>
          {children.length ? children : (
            <tr><td colSpan={head.length} className="acct-empty">{empty}</td></tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
export function Side({ side }: { side: string }) {
  const long = side === 'long' || side === 'buy' || side === 'bid';
  const label = side === 'bid' ? 'buy' : side === 'ask' ? 'sell' : side;
  return <span className={'acct-badge ' + (long ? 'acct-long' : 'acct-short')}>{label.charAt(0).toUpperCase() + label.slice(1)}</span>;
}

export function PositionsTable({ account, blocked, onClose, linkToManual, publicOwner, empty = 'No open positions.' }: {
  account: Pick<Account, 'positions' | 'triggers'>; blocked?: boolean; onClose?: (symbol: string) => void; empty?: string;
  linkToManual?: boolean; publicOwner?: string;
}) {
  return (
    <Table empty={empty} head={[['Market', 'l'], 'Size', 'Position value', 'Entry price', 'Mark price', 'Liq. price', 'uPnL', ['TP / SL', 'l'], ...(onClose ? [''] : [])]}>
      {account.positions.map((p) => {
        const size = n(p.size), entry = n(p.entryPrice), mark = n(p.markPrice ?? null);
        const pnl = p.unrealizedPnlMicro == null ? NaN : Number(p.unrealizedPnlMicro) / 1e6;
        const basis = size * entry;
        const pct = Number.isFinite(pnl) && basis > 0 ? pnl / basis * 100 : NaN;
        const tp = account.triggers.filter((t) => t.symbol === p.symbol && t.kind === 'take_profit').map((t) => price(t.triggerPrice));
        const sl = account.triggers.filter((t) => t.symbol === p.symbol && t.kind === 'stop_loss').map((t) => price(t.triggerPrice));
        const lev = n(p.leverage ?? null);
        const href = publicOwner ? '/trade/positions/' + encodeURIComponent(publicOwner) + '/' + encodeURIComponent(p.symbol.replace(/-PERP$/i,''))
          : linkToManual ? '/trade/' + encodeURIComponent(p.symbol.toLowerCase()) + '/manual' : null;
        return (
          <tr key={p.symbol} className={href ? 'account-position-row' : undefined}>
            <td className="acct-l">
              <span className="acct-market-mark"><MarketTokenMark symbol={p.symbol}/></span>
              {href ? <a className="acct-symbol account-position-link" href={href}
                aria-label={publicOwner ? 'View ' + p.symbol + ' position' : 'Trade ' + p.symbol + ' manually'}>{p.symbol}</a> : <span className="acct-symbol">{p.symbol}</span>} <Side side={p.side} />
              {Number.isFinite(lev) && <span className="acct-badge">{lev.toFixed(1)}x</span>}
            </td>
            <td className={tone(p.side === 'long' ? 1 : -1)}>{qty(p.size)} {p.symbol}</td>
            <td>{usd(size * (Number.isFinite(mark) ? mark : entry))}</td>
            <td>{price(p.entryPrice)}</td>
            <td>{price(p.markPrice ?? null)}</td>
            <td>{p.liquidationPrice ? price(p.liquidationPrice) : '--'}</td>
            <td className={tone(pnl)}>
              {usd(pnl, true)}
              {Number.isFinite(pct) && <>
                <small> ({pct.toFixed(2)}%)</small>
                <PnlShare data={{ kind: 'position', symbol: p.symbol, side: p.side.charAt(0).toUpperCase() + p.side.slice(1),
                  tone: pnl > 0 ? 'up' : pnl < 0 ? 'down' : 'flat',
                  percent: (pct > 0 ? '+' : '') + pct.toFixed(2) + '%', leverage: Number.isFinite(lev) ? lev.toFixed(1) + 'x' : null,
                  entry: entry > 0 ? '$' + price(entry) : '--', mark: mark > 0 ? '$' + price(mark) : '--' }}/>
              </>}
            </td>
            <td className="acct-l acct-tpsl">
              <span>TP {tp.length ? tp.join(', ') : '--'}</span>
              <span>SL {sl.length ? sl.join(', ') : '--'}</span>
            </td>
            {onClose && <td>
              <button type="button" disabled={blocked} onClick={() => onClose(p.symbol)}>Close</button>
            </td>}
          </tr>
        );
      })}
    </Table>
  );
}

export function OrdersTable({ account, conditions, blocked, onCancel, onCancelGroup }: {
  account: Account; conditions: Conditional[]; blocked: boolean;
  onCancel: (symbol: string, id: string) => void; onCancelGroup: (symbol: string, id: string) => void;
}) {
  const rows: ReactNode[] = [
    ...account.orders.map((o) => (
      <tr key={'o' + o.symbol + o.orderId}>
        <td className="acct-l"><span className="acct-symbol">{o.symbol}</span> <Side side={o.side} /></td>
        <td className="acct-l">Limit{o.reduceOnly ? ' · Reduce only' : ''}</td>
        <td>{price(o.price)}</td>
        <td>{qty(o.size)}</td>
        <td>{qty(o.filled)}</td>
        <td>{usd(n(o.size) * n(o.price))}</td>
        <td><button type="button" disabled={blocked} onClick={() => onCancel(o.symbol, o.orderId)}>Cancel</button></td>
      </tr>
    )),
    ...account.triggers.map((t) => (
      <tr key={'t' + [t.symbol, t.kind, t.triggerId].join('-')}>
        <td className="acct-l"><span className="acct-symbol">{t.symbol}</span></td>
        <td className="acct-l">{t.kind === 'take_profit' ? 'Take profit' : 'Stop loss'} · Mark trigger</td>
        <td>{price(t.triggerPrice)}</td>
        <td>{t.size == null ? 'Position' : qty(t.size)}</td>
        <td>--</td>
        <td>--</td>
        <td />
      </tr>
    )),
    ...conditions.map((c) => (
      <tr key={'c' + c.id}>
        <td className="acct-l"><span className="acct-symbol">{c.symbol}</span></td>
        <td className="acct-l">Trigger group {c.id}</td>
        <td>{'Above ' + price(c.above) + ' · Below ' + price(c.below)}</td>
        <td>--</td>
        <td>--</td>
        <td>--</td>
        <td><button type="button" disabled={blocked} onClick={() => onCancelGroup(c.symbol, c.id)}>Cancel group</button></td>
      </tr>
    )),
  ];
  return (
    <Table empty="No open orders or triggers." head={[['Market', 'l'], ['Type', 'l'], 'Price', 'Size', 'Filled', 'Value', '']}>
      {rows}
    </Table>
  );
}

