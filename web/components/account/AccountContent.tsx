'use client';
import { useState } from 'react';
import { usePart } from './usePart';
import type { Point, Range, Snapshot } from '../../lib/account/phoenix';
import { GridAgentsPanel } from '../../lib/agent/GridAgent';
import { AccountAgents, PublicAgentPanel, type AccountTab } from './AccountAgents';
import { amount, money, tone } from '../../lib/account/format';
import './account.css';

const DAY = 86_400_000;
export function chartWindow(points: Point[], range: Range, now: number) {
  if (range === 'all') return points;
  const from = Math.floor(now / DAY) * DAY - (range === '7d' ? 7 : 30) * DAY;
  return points.filter(p => p.time >= from);
}
export function todayPnl(points: readonly Point[], midnight: number, firstEvent?: number | null) {
  const latest = points.at(-1);
  if (!latest || latest.time < midnight) return null;
  const priorClose = points.findLast(p => p.time <= midnight);
  // Daily buckets can stamp the closing second or the following midnight.
  if (priorClose) return midnight - priorClose.time <= 1000 ? latest.pnl - priorClose.pnl : null;
  // The complete collateral history starts today, so prior trading PnL was zero.
  if (firstEvent != null && firstEvent >= midnight && firstEvent <= latest.time) return latest.pnl;
  return null;
}

const utcDate = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const utcMinute = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
const utcSecond = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'UTC' });
export function pnlAxisLabels(series: readonly Point[]) {
  if (series.length < 2) return [];
  const start = series[0]!.time, end = series[series.length - 1]!.time;
  const intraday = Math.floor(start / DAY) === Math.floor(end / DAY);
  const count = Math.min(4, series.length);
  const format = intraday ? (end - start < (count - 1) * 60000 ? utcSecond : utcMinute) : utcDate;
  return Array.from({ length: count }, (_, i) => {
    const time = start + (end - start) * i / (count - 1);
    return { time, text: format.format(time) };
  });
}
function PnlChart({ series, range, setRange, status }: { series: Point[]; range: Range; setRange(r: Range): void; status: string }) {
  const first = series[0], last = series.at(-1);
  const delta = first && last && (series.length > 1 || range === 'all') ? last.pnl - (range === 'all' ? 0 : first.pnl) : null;
  const values = series.map(p => p.pnl - (range === 'all' ? 0 : first!.pnl));
  const hi = Math.max(0, ...values), lo = Math.min(0, ...values), pad = (hi - lo) * 0.12 || 0.01;
  const top = hi + pad, span = hi - lo + 2 * pad;
  const y = (value: number) => 100 * (top - value) / span;
  const line = series.map((p, i) => (1000 * (p.time - first!.time) / Math.max(1, last!.time - first!.time)).toFixed(2) + ',' + y(values[i]!).toFixed(2)).join(' ');
  const color = tone(delta) ?? 'var(--ink-2)';
  return <div className="account-chart">
    <div className="account-chart-head"><b>PnL</b>{(['7d', '30d', 'all'] as const).map(r =>
      <button key={r} className={'sol-pill' + (r === range ? ' sol-pill--on' : '')} aria-pressed={r === range} onClick={() => setRange(r)}>{r === 'all' ? 'All' : r.toUpperCase()}</button>)}</div>
    <div className="account-delta"><strong style={{ color }}>{money(delta, true)}</strong> {range === 'all' ? 'all time' : range === '7d' ? 'last 7 days' : 'last 30 days'}</div>
    <div className="account-plot">{series.length > 1 ? <>
      {[0, 1, 2, 3].map(i => <div className="account-gridline" key={i} style={{ top: (i / 3 * 100) + '%' }}><span>{amount(top - span * i / 3, true)}</span></div>)}
      <svg viewBox="0 0 1000 100" preserveAspectRatio="none" role="img" aria-label={'PnL ' + money(delta, true)}>
        <polygon points={'0,' + y(0) + ' ' + line + ' 1000,' + y(0)} fill={color} opacity="0.09"/>
        <polyline points={line} fill="none" stroke={color} strokeWidth="2" vectorEffect="non-scaling-stroke"/>
      </svg>
      <div className="account-dates">{pnlAxisLabels(series).map(tick =>
        <span key={tick.time} title={new Date(tick.time).toUTCString()}>{tick.text}</span>)}</div>
    </> : <span className="account-empty" role="status">{status}</span>}</div>
  </div>;
}

export function AccountContent({ owner, readOnly = false }: { owner: string | null; readOnly?: boolean }) {
  const [range, setRange] = useState<Range>('30d');
  const [tab, setTab] = useState<AccountTab>(() => {
    const view = typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('view');
    return view === 'running' || view === 'history' || view === 'positions' ? view : 'all';
  });
  const view = usePart<Snapshot>(owner, 'snapshot', 15000);
  const flows = usePart<{ deposited: number | null; withdrawn: number | null; oldest: number | null }>(owner, 'flows', 60000);
  const history = usePart<Point[]>(owner, 'history', 60000);
  const now = history?.at ?? 0, midnight = Math.floor(now / DAY) * DAY;
  const needsAll = range === 'all' && (flows?.data?.oldest == null || flows.data.oldest < midnight - 30 * DAY);
  const all = usePart<Point[]>(needsAll ? owner : null, 'all', 60000);
  const chart = needsAll ? all : history;
  const firstEvent = flows?.data?.oldest;
  const points = range === 'all' && firstEvent != null
    ? chart?.data?.filter(p => p.time >= Math.floor(firstEvent / DAY) * DAY)
    : chart?.data;
  const latest = history?.data?.at(-1);
  const today = todayPnl(history?.data ?? [], midnight, firstEvent);
  const deposited = flows?.data?.deposited;
  const stats = [
    { label: "Today's PnL", n: today, signed: true, title: 'Since 00:00 UTC' },
    { label: 'Funding earned', n: latest?.funding, signed: true },
    { label: 'Deposited', n: deposited }, { label: 'Withdrawn', n: flows?.data?.withdrawn },
  ];
  return <>
    <section className="ac-card ac-top account-top" aria-label="Portfolio">
      <div className="account-summary">
        <span className="sol-dotted" title={view?.failed ? 'Phoenix account unavailable' : 'Main Phoenix account equity'}>Total equity</span>
        <strong>{amount(view?.data?.equity)} <small>USDC</small></strong>
        <div className="account-alltime" title="Perpetual PnL including funding and fees">All-time PnL <b style={{ color: tone(latest?.pnl) }}>{money(latest?.pnl, true)}
          {latest && deposited != null && deposited > 0 ? ' (' + amount(100 * latest.pnl / deposited, true) + '%)' : ''}</b></div>
        <div className="account-stats">{stats.map(s => <div key={s.label} title={s.title}><small>{s.label}</small><b style={{ color: s.signed ? tone(s.n) : undefined }}>{money(s.n, s.signed)}</b></div>)}</div>
      </div>
      <PnlChart range={range} setRange={setRange} series={chartWindow(points ?? [], range, now)}
        status={!owner ? 'Connect your wallet' : chart?.failed ? 'PnL unavailable' : !chart ? 'Loading…' : 'No PnL history'}/>
    </section>
    {readOnly && owner ? <PublicAgentPanel owner={owner} snapshot={view?.data ?? null} snapshotFailed={view?.failed} tab={tab} setTab={setTab}/>
      : !readOnly && <GridAgentsPanel tab={tab === 'history' ? 'history' : 'running'}><AccountAgents owner={owner} snapshot={view?.data ?? null} snapshotFailed={view?.failed} tab={tab} setTab={setTab} /></GridAgentsPanel>}
  </>;
}
