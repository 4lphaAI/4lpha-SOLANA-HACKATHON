import { usePart } from './usePart';
import { useEffect, useState } from 'react';
import { PositionsTable } from '../manual/AccountTables';
import { History } from '../manual/History';
import { MarketTokenMark } from '../market/MarketPicker';
import { createAgentClient } from '../../lib/agent/client';
import '../manual/manual.css';
import type { Snapshot } from '../../lib/account/phoenix';
import { AgentsTable } from '../../lib/agent/AgentsTable';
import { agentActions, useAccountAgentRows, type AccountAgentRows } from '../../lib/agent/GridAgent';
import type { ActivityItem, AgentView } from '../../lib/agent/types';
import { shortAddress, useWallet } from '../../lib/wallet/WalletProvider';
import { strategyRoutes } from '../../lib/strategyRoutes';

function strategyHref(agent: AgentView) {
  const id = agent.strategyId === 'regime-switch' ? 'regime' : agent.strategyId;
  if (!Object.hasOwn(strategyRoutes, id)) return undefined;
  return strategyRoutes[id as keyof typeof strategyRoutes] + '?market=' + encodeURIComponent(agent.market);
}
const shortDate = (t: string) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const accountTabs = [
  ['all', 'All'], ['positions', 'Positions'], ['trades', 'Trades'], ['funding', 'Funding'], ['orders', 'Orders'],
  ['running', 'Running agents'], ['history', 'Past agents'],
] as const;
export type AccountTab = (typeof accountTabs)[number][0];

export function Holdings({ snapshot, linkToManual = true, publicOwner, empty }: { snapshot: Snapshot | null; linkToManual?: boolean; publicOwner?: string; empty?: string }) {
  const positions = snapshot?.positions ?? [];
  const triggers = positions.flatMap(p => (['tp', 'sl'] as const).flatMap(k => p[k] ? [{
    symbol: p.symbol, kind: k === 'tp' ? 'take_profit' : 'stop_loss', triggerPrice: p[k], triggerId: k,
  }] : []));
  return <div className="account-holdings">
    <PositionsTable account={{ positions, triggers }} linkToManual={linkToManual} publicOwner={publicOwner} empty={snapshot ? 'No positions' : empty ?? 'Loading…'}/>
    {snapshot?.collateral.map(c => <div className="account-spot" key={c.symbol}><MarketTokenMark symbol={c.symbol}/><span>{c.symbol} collateral</span><b>{c.size} {c.symbol}</b></div>)}
  </div>;
}
const client = createAgentClient();
const viewerClient = createAgentClient((path, init) => fetch(path, { ...init, method: 'GET', credentials: 'omit' }));
export function HistoryActivity({ id, readOnly }: { id: string; readOnly: boolean }) {
  const [cursor, setCursor] = useState<string>();
  const [page, setPage] = useState<{ items: ActivityItem[]; nextCursor: string | null }>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const ctl = new AbortController();
    (readOnly ? viewerClient : client).activity(id, cursor, ctl.signal).then(data => {
      if (!ctl.signal.aborted) { setPage(data); setError(false); }
    }).catch(() => { if (!ctl.signal.aborted) setError(true); });
    return () => ctl.abort();
  }, [id, cursor, readOnly]);
  return <><Events items={error ? null : page?.items}/>
    {page?.nextCursor && <button className="fl-btn fl-btn--secondary fl-btn--sm" onClick={() => { setCursor(page.nextCursor!); setPage(undefined); }}>Older activity</button>}
    {cursor && <button className="fl-btn fl-btn--secondary fl-btn--sm" onClick={() => { setCursor(undefined); setPage(undefined); }}>Latest</button>}
  </>;
}
function Events({ items }: { items?: readonly ActivityItem[] | null }) {
  return items?.length ? items.map((e, i) => <div className="account-event" key={e.t + i}><span>{e.text}</span>
    <small><time title={new Date(e.t).toLocaleString()}>{shortDate(e.t)}</time> {e.signature && <a href={'https://solscan.io/tx/' + encodeURIComponent(e.signature)} target="_blank" rel="noreferrer">{shortAddress(e.signature)}</a>}</small></div>)
    : <small>{items === undefined ? 'Loading…' : items === null ? 'Activity unavailable' : 'No recent activity'}</small>;
}
function AgentDetail({ agent, activity, readOnly }: { agent: AgentView; readOnly: boolean; activity?: readonly ActivityItem[] | null }) {
  return <div className="account-detail"><div className="account-run-events">
    <header>{agent.state === 'stopped' ? 'Run history' : 'Recent activity'}</header>
    {agent.state === 'stopped' ? <HistoryActivity id={agent.agentId} readOnly={readOnly}/> : <Events items={activity}/>}</div></div>;
}
interface ActivityProps {
  owner: string | null; snapshot: Snapshot | null; snapshotFailed?: boolean; tab: AccountTab; setTab(t: AccountTab): void;
}
export function AccountAgents(props: ActivityProps) {
  const controls = useAccountAgentRows();
  return <AccountActivity {...props} panel={controls} controls={controls}/>;
}
export function PublicAgentPanel(props: ActivityProps & { owner: string }) {
  const list = usePart<AgentView[]>(props.owner, 'agents', 15000);
  const [activity, setActivity] = useState<AccountAgentRows['activity']>({});
  useEffect(() => {
    const ctl = new AbortController();
    const visible = props.tab === 'all' || props.tab === 'running' || props.tab === 'history';
    const rows = visible ? list?.data?.filter(a => (a.state === 'stopped') === (props.tab === 'history')).slice(0, 5) ?? [] : [];
    void Promise.all(rows.map(async a => [a.agentId, await viewerClient.activity(a.agentId, undefined, ctl.signal)
      .then(v => v.items.slice(0, 3)).catch(() => null)] as const)).then(pairs => {
      if (!ctl.signal.aborted) setActivity(Object.fromEntries(pairs));
    });
    return () => ctl.abort();
  }, [list, props.tab]);
  return <AccountActivity {...props} panel={{ agents: list?.data ?? null, activity, issue: list?.failed ? 'Agents unavailable' : null }}/>;
}
function AccountActivity({ owner, snapshot, snapshotFailed, tab, setTab, panel, controls }: ActivityProps & {
  panel: Pick<AccountAgentRows, 'agents' | 'activity' | 'issue'>; controls?: AccountAgentRows;
}) {
  const wallet = useWallet();
  const running = panel.agents?.filter(a => a.state !== 'stopped'), history = panel.agents?.filter(a => a.state === 'stopped');
  const rows = tab === 'history' ? history : running;
  const showAgents = tab === 'all' || tab === 'running' || tab === 'history';
  const current = panel.agents?.[0];
  const active = running?.[0];
  const empty = !owner ? <button className="fl-btn fl-btn--secondary fl-btn--sm" onClick={wallet.openModal}>Connect wallet</button>
    : controls?.needLogin ? <button className="fl-btn fl-btn--secondary fl-btn--sm" disabled={controls?.disabled ?? true} onClick={controls.login}>Sign in to view agents</button>
    : panel.issue ? 'Agents unavailable' : !rows ? 'Loading…' : tab === 'history' ? 'No past agents' : 'No agents';
  return <>
    <section id="account-activity" className="ac-card" aria-label="Account activity"><div className="account-tabs">
      <div className="account-tab-list" role="group" aria-label="Account views">
        {accountTabs.map(([id, label]) => {
          const count = id === 'positions' ? snapshot?.positions.length : id === 'running' ? running?.length : id === 'history' ? history?.length : undefined;
          return <button type="button" key={id} className={'sol-tab' + (id === tab ? ' sol-tab--on' : '')} aria-pressed={id === tab} onClick={() => setTab(id)}>
            {label}{count !== undefined && <small>{count}</small>}</button>;
        })}
      </div>
      <a href="/" className="fl-btn fl-btn--secondary fl-btn--sm">Hire an agent</a></div>
      {!owner && <div className="account-agent-empty">{empty}</div>}
      {owner && (tab === 'all' || tab === 'positions') && <>
        {tab === 'all' && <h3 className="account-group-title">Positions</h3>}
        <Holdings snapshot={snapshot} publicOwner={controls ? undefined : owner} empty={snapshotFailed ? 'Positions unavailable' : undefined}/>
        {tab === 'positions' && running?.length === 0 && <div className="account-agent-empty">No agents</div>}
      </>}
      {owner && (tab === 'orders' || tab === 'trades' || tab === 'funding') && <div className="account-holdings account-holdings-history">
        <History key={owner + tab} owner={owner} tab={tab === 'orders' ? 'history' : tab} readOnly={!controls}/>
      </div>}
      {owner && tab === 'all' && <h3 className="account-group-title">Running agents</h3>}
      {owner && showAgents && (rows?.length ? <div className="account-agent-table" data-public={!controls || undefined}>
        <AgentsTable key={owner + tab} showStatus={false} owner={controls ? owner : null} book={controls ? undefined : snapshot ? {
            positions: snapshot.positions, orders: snapshot.orders ?? [], equityMicro: snapshot.orders ? String(Math.round(snapshot.equity * 1e6)) : null,
          } : null} rows={rows} activity={panel.activity} disabled={controls?.disabled ?? true}
          marketHref={controls ? strategyHref : a => '/marketplace/runs/' + encodeURIComponent(a.agentId)}
          actionsFor={a => agentActions(a, a.agentId === current?.agentId).filter(k => !(k === 'revoke' && a === active))}
          onAct={controls?.act} onLogin={controls?.needLogin ? controls.login : undefined}
          renderDetails={a => <AgentDetail agent={a} readOnly={!controls} activity={panel.activity[a.agentId]}/>}/>
      </div> : <div className="account-agent-empty">{empty}</div>)}
    </section>
    {active && <section className="account-permissions" aria-label="Permissions">
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><path d="M12 3.5 5 6.3v5.2c0 4.3 2.9 7.6 7 9 4.1-1.4 7-4.7 7-9V6.3zM9.2 12.2l2 2 3.8-4.1"/></svg>
      <span>Agent key <b>{shortAddress(active.agentKey)}</b>. {controls ? 'Only your wallet can withdraw.' : 'Only the owner can withdraw.'}</span>
      {controls && agentActions(active, active === current).includes('revoke') && <button className="fl-btn fl-btn--danger fl-btn--sm" disabled={controls.disabled}
        onClick={() => controls.needLogin ? controls.login() : controls.act(active, 'revoke')}>{controls.needLogin ? 'Sign in' : 'Revoke access'}</button>}
    </section>}
  </>;
}
