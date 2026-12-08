'use client';
import { useState, useEffect, useRef, type ReactNode } from 'react';
import { api, ApiError, walletLogin } from '../../lib/manual/client';
import { useWallet } from '../../lib/wallet/WalletProvider';
import { price, qty, Side, Table, usd } from './AccountTables';
import { MarketTokenMark } from '../market/MarketPicker';

export const historyTabs = [['trades', 'Account Trade History'], ['funding', 'Funding History'], ['history', 'Order History']] as const;

type Fields = Record<string, string | number | boolean | null | undefined>;
interface Row {
  symbol: string;
  text: string;
  time: string | number | null;
  signature: string | null;
  /** Structured display fields from the plane; older planes send only `text`. */
  fields?: Fields;
}
interface Page {
  items: Row[];
  nextCursor: string | null;
}
function timeLabel(value: Row['time']) {
  if (value == null) return '--';
  const d = new Date(typeof value === 'number' && value < 1e12 ? value * 1000 : value);
  if (Number.isNaN(+d)) return '--';
  return d.toLocaleString(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
const num = (v: Fields[string]) => (v == null || v === '' ? NaN : Number(v));
const str = (v: Fields[string]) => (v == null ? '' : String(v));
const tone = (v: number) => (v > 0 ? 'acct-up' : v < 0 ? 'acct-down' : '');
const cap = (v: string) => (v ? v.charAt(0).toUpperCase() + v.slice(1).replaceAll('_', ' ') : '--');
function Tx({ signature }: { signature: string | null }) {
  return signature ? (
    <a href={'https://solscan.io/tx/' + signature} target="_blank" rel="noreferrer">Solscan</a>
  ) : null;
}
function Time({ r }: { r: Row }) {
  return <td className="acct-l acct-time">{timeLabel(r.time)}</td>;
}
function Market({ r, side }: { r: Row; side?: string }) {
  return (
    <td className="acct-l">
      <span className="acct-market-mark"><MarketTokenMark symbol={r.symbol}/></span>
      <span className="acct-symbol">{r.symbol}</span> {side ? <Side side={side.toLowerCase()} /> : null}
    </td>
  );
}

function rows(tab: string, items: Row[]): { head: (string | [string, 'l' | 'r'])[]; body: ReactNode[] } {
  if (tab === 'trades')
    return {
      head: [['Time', 'l'], ['Market', 'l'], 'Size', 'Price', 'Value', 'Fee', 'Realized PnL', ['Type', 'l'], ''],
      body: items.map((r, i) => {
        const f = r.fields ?? {};
        const pnl = num(f.realizedPnl);
        return (
          <tr key={i}>
            <Time r={r} />
            <Market r={r} side={str(f.side) || undefined} />
            <td>{qty(str(f.size))}</td>
            <td>{price(str(f.price))}</td>
            <td>{usd(num(f.size) * num(f.price))}</td>
            <td>{usd(num(f.fee))}</td>
            <td className={tone(pnl)}>{usd(pnl, true)}</td>
            <td className="acct-l">{f.type ? cap(str(f.type)) + ' · ' + cap(str(f.liquidity)) : r.text}</td>
            <td><Tx signature={r.signature} /></td>
          </tr>
        );
      }),
    };
  if (tab === 'funding')
    return {
      head: [['Time', 'l'], ['Market', 'l'], 'Position size', 'Payment', 'Rate'],
      body: items.map((r, i) => {
        const f = r.fields ?? {};
        const pay = num(f.payment);
        return (
          <tr key={i}>
            <Time r={r} />
            <Market r={r} side={str(f.side) || undefined} />
            <td>{qty(str(f.size))}</td>
            <td className={tone(pay)}>{f.payment == null ? r.text : usd(pay, true)}</td>
            <td>{Number.isFinite(num(f.ratePct)) ? num(f.ratePct).toFixed(4) + '%' : '--'}</td>
          </tr>
        );
      }),
    };
  return {
    head: [['Time', 'l'], ['Market', 'l'], ['Type', 'l'], 'Price', 'Size', 'Filled', ['Status', 'l']],
    body: items.map((r, i) => {
      const f = r.fields ?? {};
      const kind = f.trigger === 'stop_loss' ? 'Stop loss' : f.trigger === 'take_profit' ? 'Take profit' : cap(str(f.type));
      return (
        <tr key={i}>
          <Time r={r} />
          <Market r={r} side={str(f.side) || undefined} />
          <td className="acct-l">{f.type ? kind + (f.reduceOnly ? ' · Reduce only' : '') : r.text}</td>
          <td>{f.price == null ? 'Market' : price(str(f.price))}</td>
          <td>{qty(str(f.size))}</td>
          <td>{qty(str(f.filled))}</td>
          <td className="acct-l">{cap(str(f.status))}</td>
        </tr>
      );
    }),
  };
}

/** The Funding History table for rows already read (the agent page's Funding tab). */
export function FundingTable({ items, empty }: { items: Row[]; empty: string }) {
  const { head, body } = rows('funding', items);
  return <Table head={head} empty={empty}>{body}</Table>;
}

export function History({ tab, owner, readOnly = false }: { tab: string; owner: string; readOnly?: boolean }) {
  const { account } = useWallet();
  const mounted = useRef(false);
  const [needsLogin, setNeedsLogin] = useState(false), [signing, setSigning] = useState(false), [version, setVersion] = useState(0);
  const [cursor, setCursor] = useState<string | null>(null),
    [page, setPage] = useState<Page | null>(null),
    [error, setError] = useState('');
  useEffect(() => {
    const ctl = new AbortController();
    let retryTimer: ReturnType<typeof setTimeout>;
    mounted.current = true;
    async function load(): Promise<Page> {
      if (readOnly) {
        const params = new URLSearchParams({ owner, part: tab === 'history' ? 'orders' : tab });
        if (cursor) params.set('cursor', cursor);
        const getPage = () => fetch('/api/account?' + params, { signal: ctl.signal, credentials: 'omit', cache: 'no-store' });
        let res = await getPage();
        const retry = Number(res.headers.get('Retry-After'));
        if (res.status === 503 && retry > 0 && retry <= 60) {
          await new Promise<void>((resolve, reject) => {
            ctl.signal.throwIfAborted();
            retryTimer = setTimeout(resolve, retry * 1000);
            ctl.signal.addEventListener('abort', () => reject(ctl.signal.reason), { once: true });
          });
          res = await getPage();
        }
        if (!res.ok) throw Error('Public history unavailable');
        return (await res.json()).data;
      }
      const base = 'owners/' + owner + '/';
      const path = tab === 'trades' ? 'fills' : tab === 'funding' ? 'funding' : 'orders/history';
      return api<Page>(base + path + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''), undefined, ctl.signal);
    }
    load()
      .then((p) => {
        if (!ctl.signal.aborted) {
          setNeedsLogin(false);
          setPage(p);
          setError('');
        }
      })
      .catch((e: unknown) => {
        if (ctl.signal.aborted) return;
        const login = !readOnly && e instanceof ApiError && e.code === 'unauthorized';
        setNeedsLogin(login);
        setError(login ? '' : 'Account history is unavailable.');
      });
    return () => {
      mounted.current = false;
      clearTimeout(retryTimer);
      ctl.abort();
    };
  }, [owner, tab, cursor, version, readOnly]);
  async function signIn() {
    if (!account || account.address !== owner || signing) return;
    setSigning(true);
    setError('');
    try {
      await walletLogin(account, () => mounted.current);
      if (mounted.current) { setNeedsLogin(false); setVersion(v => v + 1); }
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : 'Sign-in failed.');
    } finally {
      if (mounted.current) setSigning(false);
    }
  }
  if (needsLogin) return <><button className="fl-btn fl-btn--secondary fl-btn--sm" disabled={signing} onClick={() => void signIn()}>
    {signing ? 'Signing in…' : 'Sign in to view history'}</button>{error && <p role="alert" className="acct-note">{error}</p>}</>;
  if (error) return <p className="acct-note">{error} <button className="fl-btn fl-btn--ghost fl-btn--sm" onClick={() => {
    setError(''); setVersion(v => v + 1);
  }}>Retry</button></p>;
  if (!page) return <p className="acct-note">Loading history…</p>;
  const { head, body } = rows(tab, page.items);
  return (
    <>
      <Table head={head} empty="No entries yet.">{body}</Table>
      {page.nextCursor && (
        <button
          type="button"
          className="acct-more"
          onClick={() => {
            setPage(null);
            setCursor(page.nextCursor);
          }}
        >
          Older entries
        </button>
      )}
    </>
  );
}
