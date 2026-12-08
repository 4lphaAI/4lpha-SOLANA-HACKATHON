'use client';
// The strategy screens' Funding tab: for each running agent of the screen's strategy in the connected wallet,
// the funding payments of its market since it started. Public reads only (the agent list and Phoenix's
// funding history), so no sign-in is needed and the numbers match the agent's public page.
import { usePart } from './account/usePart';
import { RunFundingTab } from './RunFundingTab';
import { useWallet } from '../lib/wallet/WalletProvider';
import { strategyName } from '../lib/agent/strategyName';
import type { AgentView } from '../lib/agent/types';
import './run-funding.css';

const started = (t?: string | null) => t ? 'since ' + new Date(t).toLocaleString(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';

export function OwnerFundingTab({ strategyId, market = null }: { strategyId: string; market?: string | null }) {
  const { address, openModal } = useWallet();
  const list = usePart<AgentView[]>(address ?? null, 'agents', 15000);
  if (!address) return <div className="owner-funding"><div className="owner-funding-empty">
    <button type="button" className="fl-btn fl-btn--secondary fl-btn--sm" onClick={openModal}>Connect wallet</button></div></div>;
  if (!list) return <div className="owner-funding"><p className="owner-funding-empty">Loading funding...</p></div>;
  if (list.failed || !list.data) return <div className="owner-funding"><p className="owner-funding-empty">Agents unavailable</p></div>;
  const rows = list.data.filter(a => a.strategyId === strategyId && a.state !== 'stopped' && (!market || a.market === market));
  return <div className="owner-funding">
    {rows.length ? rows.map(a => <section className="owner-funding-agent" key={a.agentId} aria-label={a.market + ' funding'}>
      <h4>{a.market}-PERP · {strategyName(a.strategyId)}<small>{started(a.startedAt)}</small></h4>
      <RunFundingTab a={a} />
    </section>) : <p className="owner-funding-empty">No running agents{market ? ' on ' + market : ''}</p>}
  </div>;
}
