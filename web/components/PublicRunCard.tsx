'use client';
import { MarketTokenMark } from './market/MarketPicker';
import { MarketplaceStrategyIcon } from './MarketplaceStrategyIcon';
import { usePublicRun } from './usePublicRun';
import { pnlOf, span } from '../lib/agent/AgentsTable';
import { strategyName } from '../lib/agent/strategyName';
import { usdcText } from '../lib/agent/draft';
import { copyRun } from '../lib/agent/copyRun';
import type { AgentView } from '../lib/agent/types';

function settingTags(a: AgentView) {
  const p = a.params;
  const tags: string[] = [];
  if (a.strategyId === 'futures-dca') {
    if (typeof p.stepBps === 'number' && typeof p.takeProfitBps === 'number')
      tags.push(p.stepBps / 100 + '%/' + p.takeProfitBps / 100 + '%');
    const side = a.side ?? a.dca?.side;
    if (side) tags.push(side === 'short' ? 'Short' : 'Long');
  } else if (a.range) {
    tags.push(a.range.lowerPrice + ' - ' + a.range.upperPrice, a.range.gridCount + ' grids');
  } else if (typeof p.bufferBps === 'number') {
    tags.push(p.bufferBps / 100 + '% buffer');
  }
  if (typeof p.leverage === 'number') tags.push(p.leverage + 'x');
  return tags;
}

export function PublicRunCard({ id }: { id: string }) {
  const a = usePublicRun(id);
  if (!a) return <p role="status">{a === null ? 'Agent data is unavailable.' : 'Loading agent...'}</p>;
  if (a.state !== 'running' && a.state !== 'held') return null;
  const pnl = pnlOf(a);
  const strategy = strategyName(a.strategyId);
  const name = a.market + ' ' + strategy;
  const href = '/marketplace/runs/' + encodeURIComponent(id);
  const elapsed = a.startedAt ? span(Date.parse(a.stoppedAt ?? a.asOf) - Date.parse(a.startedAt)) : '--';
  return (
    <article className="sol-mcard run-card" data-run-id={id}>
      <a className="run-open" aria-label={'View ' + name + ' agent'} href={href} />
      <header><div><div className="run-card-title"><MarketplaceStrategyIcon strategy={a.strategyId} />
        <strong><span className="market-card-symbol">{a.market}</span> {strategy}</strong></div>
        <div className="run-tags"><span className="sol-tag market-strategy-tag">{strategy}</span>
          {settingTags(a).map(tag => <span key={tag} className="sol-tag" data-side={tag}>{tag}</span>)}</div>
      </div><MarketTokenMark symbol={a.market} size={32} /></header>
      <div className="run-pnl"><small>PnL</small><strong data-tone={pnl?.tone}>{pnl?.pct ?? 'N/A'}</strong>
        {pnl && <span>{pnl.text}</span>}</div>
      <dl className="run-stats"><div><dt>Investment</dt><dd>{usdcText(a.depositedMicro)} USDC</dd></div>
        <div><dt>Run time</dt><dd>{elapsed}</dd></div>
        <div><dt>Status</dt><dd className="run-state">{a.state}</dd></div></dl>
      {copyRun(a) ? <a className="fl-btn fl-btn--primary fl-btn--lg run-copy" href={href + '/copy'}>Copy</a>
        : <button className="fl-btn fl-btn--secondary fl-btn--lg" disabled>Settings unavailable</button>}
    </article>
  );
}
