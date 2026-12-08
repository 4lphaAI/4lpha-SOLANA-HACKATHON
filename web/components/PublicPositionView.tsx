'use client';
import { useMemo } from 'react';
import { MarketplaceHeader } from './MarketplaceHeader';
import { PriceTicker } from './PriceTicker';
import { MarketBar, PublicMarketChart, Facts } from './PublicMarketChart';
import { usePart } from './account/usePart';
import { Holdings } from './account/AccountAgents';
import { fillMarks } from './design/GridChart';
import { price } from './manual/AccountTables';
import { money, tone } from '../lib/account/format';
import type { Snapshot, publicHistory } from '../lib/account/phoenix';
import './account/account.css';
import './public-run-view.css';

export function PublicPositionView({owner,market}: {owner: string; market: string}) {
  const snapshot = usePart<Snapshot>(owner,'snapshot',15000);
  const trades = usePart<Awaited<ReturnType<typeof publicHistory>>>(owner,'trades',20000);
  const marks = useMemo(() => fillMarks(trades?.data?.items ?? [],market),[trades,market]);
  const account = snapshot?.data;
  const positions = account?.positions.filter(p => p.symbol.replace(/-PERP$/i,'').toUpperCase() === market.toUpperCase());
  const p = positions?.[0];
  const pnl = p?.unrealizedPnlMicro == null ? null : Number(p.unrealizedPnlMicro) / 1e6;
  const accountHref = '/agent?ghost=' + encodeURIComponent(owner);
  const empty = snapshot?.failed ? 'Position unavailable' : !account ? 'Loading position...' : 'No open position';
  return <div className="run-view"><MarketplaceHeader owner={owner} section="Trade" />
    <MarketBar market={market} subtitle="Position" back={{href:accountHref,label:'Back to public account'}} />
    <main className="run-view-layout">
      <div className="run-view-main"><PublicMarketChart symbol={market} positions={positions} marks={marks} showLiquidation />
        <section className="run-view-tables"><h3>{market} position</h3>
          <Holdings snapshot={account ? {...account,positions:positions ?? [],collateral:[]} : null} linkToManual={false} empty={empty} />
        </section>
      </div>
      <aside className="run-view-side"><section><h2>Position details</h2>
        {p ? <><small>Unrealized PnL</small><div className="run-view-profit" style={{color:tone(pnl)}}>{money(pnl,true)}</div>
          <Facts rows={[[ 'Side', p.side ],['Size',p.size + ' ' + market],['Entry price',price(p.entryPrice)],['Mark price',price(p.markPrice)],
            ['Liquidation price',price(p.liquidationPrice)],['Take profit',price(p.tp)],['Stop loss',price(p.sl)]]} /></> : <p role="status">{empty}</p>}
        </section>
        <a className="fl-btn fl-btn--secondary fl-btn--sm" href={accountHref}>View public account</a>
      </aside>
    </main><PriceTicker /></div>;
}
