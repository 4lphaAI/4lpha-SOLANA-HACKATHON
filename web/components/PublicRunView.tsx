'use client';
import { useEffect, useMemo, useState } from 'react';
import { MarketplaceHeader } from './MarketplaceHeader';
import { PriceTicker } from './PriceTicker';
import { MarketBar, PublicMarketChart, Facts } from './PublicMarketChart';
import { fillMarks } from './design/GridChart';
import { HistoryActivity, Holdings } from './account/AccountAgents';
import { PublicActivity, PublicOrders, runActivity } from './PublicRunTables';
import { usePart } from './account/usePart';
import { RunFundingTab } from './RunFundingTab';
import { usePublicRun } from './usePublicRun';
import { AgentsTable, pnlOf, span } from '../lib/agent/AgentsTable';
import { createAgentClient } from '../lib/agent/client';
import { strategyName } from '../lib/agent/strategyName';
import { dcaLevels } from '../lib/agent/dca';
import { copyRun } from '../lib/agent/copyRun';
import { QuickGuideButton, guideFor } from './guide/QuickGuide';
import { usdcText } from '../lib/agent/draft';
import { carryActive, spotLeg, useSpotEntry } from '../lib/agent/carrySpot';
import { SWAP_ASSETS, isSwapMarket } from '../lib/agent/swap';
import type { ActivityItem, AgentView } from '../lib/agent/types';
import type { Snapshot, publicHistory } from '../lib/account/phoenix';
import './account/account.css';
import './public-run-view.css';

const client = createAgentClient((url, init) => fetch(url, { ...init, method: 'GET', credentials: 'omit' }));
const percent = (bps: unknown) => typeof bps === 'number' ? bps / 100 + '%' : undefined;
const sameMarket = (s: string, market: string) => s.replace(/-PERP$/i, '').toUpperCase() === market;
type Pair = readonly [string, string | number | null | undefined];

function RunSettings({a}: {a: AgentView}) {
  const p = a.params, dca = a.strategyId === 'futures-dca';
  const side = a.side ?? a.dca?.side;
  const grid = a.range ?? a.regime?.grid;
  const pnl = pnlOf(a);
  const guide = guideFor(a.strategyId);
  const settings: Pair[] = [
    ['Side', side], ['Leverage', typeof p.leverage === 'number' ? p.leverage + 'x' : undefined],
    ['Investment', usdcText(a.depositedMicro) + ' USDC'],
  ];
  if (dca) settings.push(['Price step', percent(p.stepBps)], ['Take profit', percent(p.takeProfitBps)],
    ['Add orders', typeof p.adds === 'number' ? p.adds : undefined], ['Stop loss', percent(p.stopLossBps)],
    ['Step scale', typeof p.stepScalePct === 'number' ? p.stepScalePct / 100 + 'x' : undefined],
    ['Base / add weight', typeof p.baseWeight === 'number' && typeof p.addWeight === 'number' ? p.baseWeight + ' / ' + p.addWeight : undefined]);
  if (grid) settings.push(['Range', grid.lowerPrice + ' to ' + grid.upperPrice], ['Grid levels', grid.gridCount]);
  const stopLow = a.stops?.lowerPrice ?? a.regime?.grid?.stopLowerPrice, stopHigh = a.stops?.upperPrice ?? a.regime?.grid?.stopUpperPrice;
  if (stopLow && stopHigh) settings.push(['Stops', stopLow + ' / ' + stopHigh]);
  settings.push(['USDC buffer', percent(p.bufferBps)], ['Safety level', typeof p.bufferBps === 'number' ? a.preset : null],
    ['Current mode', a.regime?.mode]);
  return <aside className="run-view-side">
    <section><h2>{strategyName(a.strategyId)}</h2><small>Run PnL</small>
      <div className="run-view-profit" data-tone={pnl?.tone}>{pnl?.text ?? 'Unavailable'} <small>{pnl?.pct}</small></div>
      <Facts rows={[[ 'Status', a.state ], ['Run time', a.startedAt ? span(Date.parse(a.stoppedAt ?? a.asOf) - Date.parse(a.startedAt)) : null],
        ['Equity', a.equityMicro == null ? null : usdcText(a.equityMicro) + ' USDC']]} />
    </section>
    <section><h2>Agent settings</h2><Facts rows={settings} />
      {copyRun(a) ? <a className="fl-btn fl-btn--primary run-view-copy" href={'/marketplace/runs/' + encodeURIComponent(a.agentId) + '/copy'}>Copy strategy</a>
        : <button className="fl-btn fl-btn--secondary run-view-copy" disabled title="Complete settings are unavailable for this run">Copy strategy</button>}
    </section>
    <div className="run-view-links">
      <a className="fl-btn fl-btn--secondary fl-btn--sm" href={'/agent?ghost=' + encodeURIComponent(a.owner)}>View public account</a>
      {guide ? <QuickGuideButton strategy={guide} className="fl-btn fl-btn--secondary fl-btn--sm qg-trigger--btn" /> : null}
    </div>
  </aside>;
}

function RunWorkspace({a}: {a: AgentView}) {

  const [tab,setTab] = useState('Overview');
  // The newest activity page (re-read on every poll), plus older pages the viewer asked for.
  const [page,setPage] = useState<{ items: readonly ActivityItem[]; nextCursor: string | null } | null>();
  const [older,setOlder] = useState<{ items: readonly ActivityItem[]; nextCursor: string | null }>();
  const activity = page === undefined ? undefined : page === null ? null : page.items;
  const olderCursor = older ? older.nextCursor : page?.nextCursor ?? null;
  const loadOlder = () => {
    if (!olderCursor) return;
    client.activity(a.agentId,olderCursor).then(next => setOlder(o => ({ items: [...(o?.items ?? []),...next.items], nextCursor: next.nextCursor })))
      .catch(() => {});
  };
  const ended = a.state === 'stopped' || !!a.stoppedAt;
  const snapshot = usePart<Snapshot>(ended ? null : a.owner, 'snapshot', 15000);
  const trades = usePart<Awaited<ReturnType<typeof publicHistory>>>(a.owner, 'trades', 20000);
  const account = snapshot?.data;
  const selected = useMemo(() => account ? { ...account,
    positions: account.positions.filter(p => sameMarket(p.symbol,a.market)),
    collateral: account.collateral.filter(c => c.symbol.replace(/^cbBTC$/i,'BTC').replace(/^w(ETH|HYPE)$/i,'$1').toUpperCase() === a.market),
  } : null, [account,a.market]);
  const orders = account?.orders?.filter(o => sameMarket(o.symbol,a.market));
  const marks = useMemo(() => fillMarks(trades?.data?.items ?? [],a.market).filter(m =>
    a.startedAt && m.time >= Date.parse(a.startedAt)/1000 && (!a.stoppedAt || m.time <= Date.parse(a.stoppedAt)/1000)),
    [trades,a.market,a.startedAt,a.stoppedAt]);
  const mark = Number(selected?.positions[0]?.markPrice) || null;
  const activityRows = useMemo(() => {
    const seen = new Set<string>();
    const events = [...(activity ?? []),...(older?.items ?? [])].filter(e => {
      const key = e.t + e.kind + e.text;
      return !seen.has(key) && !!seen.add(key);
    });
    return runActivity(a,events,trades?.data?.items ?? []);
  },[a,activity,older,trades]);
  const levels = useMemo(() => {
    const d = a.dca;
    if (!ended && d && d.roundPhase !== 'idle') return dcaLevels({ entry: d.basisPrice, entryTitle:'Avg', adds:d.adds,
      takeProfit:d.takeProfitPrice, stopLoss:d.stopLossPrice },d.side);
    const range = a.range ?? a.regime?.grid;
    return !ended && range ? [range.lowerPrice,range.upperPrice].map((p,i) => ({ price:Number(p),title:i ? 'Upper' : 'Lower',color:'#8394a1' })) : [];
  },[a,ended]);
  // Arbitrage: the spot leg (the run's swap record and the price its swap paid) for the spot chart.
  const spotEntry = useSpotEntry(carryActive(a) ? a.agentId : null, client.activity);
  const spot = spotLeg(a, spotEntry);
  useEffect(() => {
    const ctl = new AbortController();
    client.activity(a.agentId,undefined,ctl.signal).then(next => { if (!ctl.signal.aborted) setPage(next); })
      .catch(() => { if (!ctl.signal.aborted) setPage(p => p ?? null); });
    return () => ctl.abort();
  },[a.agentId,a.asOf]);
  return <>
    <MarketBar market={a.market} subtitle={strategyName(a.strategyId)} back={{href:"/?family=running",label:"Back to running agents"}} />
    <main className="run-view-layout">
      <div className="run-view-main">
        <PublicMarketChart symbol={a.market} positions={selected?.positions} levels={levels} marks={marks}
          spot={carryActive(a) && isSwapMarket(a.market) ? { title: SWAP_ASSETS[a.market].symbol + ' spot', position: spot } : undefined} />
        <section className="run-view-tables" aria-label="Public agent and positions">
          <div className="run-view-tabs" role="group" aria-label="Agent views">{['Overview',...(!ended ? ['Positions','Open orders'] : []),'Funding','Activity'].map(v =>
            <button key={v} type="button" className={'sol-tab' + (tab === v ? ' sol-tab--on' : '')}
              aria-pressed={tab === v} onClick={() => setTab(v)}>{v}</button>)}</div>
          {(tab === 'Overview' || (ended && tab !== 'Activity' && tab !== 'Funding')) && <>
            <h3>Agent</h3><AgentsTable owner={null} rows={[a]} activity={{[a.agentId]:activity ?? null}} actionsFor={() => []} disabled
              book={account ? { positions:account.positions,orders:account.orders ?? [],equityMicro:account.orders ? String(Math.round(account.equity*1e6)) : null } : null}
              renderDetails={() => <HistoryActivity id={a.agentId} readOnly />} /></>}
          {!ended && (tab === 'Overview' || tab === 'Positions') && <><h3>{a.market} positions</h3>
            <Holdings snapshot={selected} linkToManual={false} empty={snapshot?.failed ? 'Positions unavailable' : 'Loading positions...'} /></>}
          {!ended && tab === 'Open orders' && <><h3>{a.market} open limit orders</h3>
            <PublicOrders a={a} orders={orders ?? []} mark={mark}
              empty={orders ? 'No open limit orders' : snapshot?.failed || (snapshot && !orders) ? 'Orders unavailable' : 'Loading orders...'} /></>}
          {tab === 'Funding' && <><h3>{a.market} funding</h3><RunFundingTab a={a} /></>}
          {tab === 'Activity' && <><h3>Activity</h3>
            <PublicActivity a={a} rows={activityRows} empty={activity === undefined ? 'Loading activity...' : activity === null ? 'Activity unavailable' : 'No activity yet'} />
            {olderCursor && <p><button type="button" className="fl-btn fl-btn--secondary fl-btn--sm" onClick={loadOlder}>Older activity</button></p>}</>}
        </section>
      </div>
      <RunSettings a={a} />
    </main>
  </>;
}

export function PublicRunView({ id }: { id:string }) {
  const agent = usePublicRun(id);
  return <div className="run-view"><MarketplaceHeader owner={agent?.owner ?? null} />
    {agent ? <RunWorkspace key={id} a={agent} /> : <main className="run-view-message"><a href="/?family=running">Running agents</a>
      <p role="status">{agent === undefined ? 'Loading agent...' : 'Agent data is unavailable.'}</p></main>}
    <PriceTicker /></div>;
}
