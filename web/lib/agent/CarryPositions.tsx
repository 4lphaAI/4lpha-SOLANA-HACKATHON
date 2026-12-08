'use client';
// The Arbitrage screen's Positions tab: the perp short from the owner's main Phoenix account (the shared account read)
// and the spot collateral the owner's swap bought (the agent's verified swap record). Display only; the agent manages
// its own position, so there is no close button here.
import { useEffect, useState } from 'react';
import { useWallet } from '../wallet/WalletProvider';
import { createAgentClient } from './client';
import { agentBook, sameMarket, useAccountBook, type AccountBook } from './AgentsTable';
import { SWAP_ASSETS, isSwapMarket } from './swap';
import type { ActivityItem, AgentView } from './types';

const client = createAgentClient();

export interface CarryPositionRow {
  readonly key: string;
  readonly market: string;
  readonly leg: 'Short' | 'Spot';
  readonly size: string;
  readonly mark: string;
  readonly liquidation: string;
  readonly note: string;
  /** The transaction behind the leg (Solscan link): the swap that bought the spot, the order that opened the short. */
  readonly tx: string | null;
  /** Where the market name links: the owner's Phoenix portfolio for the short, the swap on Solscan for the spot. */
  readonly href: string | null;
}

/** The owner's portfolio on Phoenix (the same view as the account's Open on Phoenix button). */
export const phoenixPortfolio = (owner: string) => 'https://www.phoenix.trade/portfolio/value/1w?ghost=' + encodeURIComponent(owner);

/** The newest signed activity item that matches. */
function newestTx(items: readonly ActivityItem[] | undefined, match: (i: ActivityItem) => boolean): string | null {
  const hits = (items ?? []).filter((i) => i.signature && match(i)).sort((x, y) => Date.parse(y.t) - Date.parse(x.t));
  return hits[0]?.signature ?? null;
}
/** The short's transaction: the agent's confirmed short entry or increase, or its verified fill. */
export const shortTx = (items?: readonly ActivityItem[]) =>
  newestTx(items, (i) => (i.kind === 'rebalanced' || i.kind === 'opened') && /short (entry|increase)|short fill/i.test(i.text));
/** The spot's transaction: the owner's swap that landed. */
export const spotTx = (items?: readonly ActivityItem[]) => newestTx(items, (i) => i.kind === 'swapped');

/** Rows for the active Arbitrage agents: each one's short (from the account) and its verified spot (from its swap record). */
export function carryPositionRows(agents: readonly AgentView[], book: AccountBook | null, market: string | null,
  activity: Readonly<Record<string, readonly ActivityItem[]>> = {}): CarryPositionRow[] {
  const out: CarryPositionRow[] = [];
  for (const a of agents) {
    // Smart Switch in its Arbitrage leg shows the same two legs.
    const carryLeg = a.strategyId === 'neutral-carry' || (a.strategyId === 'regime' && a.regime?.mode === 'carry');
    if (!carryLeg || a.state === 'stopped' || (market && a.market !== market)) continue;
    const short = agentBook(a, book)?.positions.find((p) => sameMarket(p.symbol, a.market) && p.side === 'short') ?? null;
    if (short) {
      out.push({ key: a.agentId + ':short', market: a.market + '-PERP', leg: 'Short', size: '-' + short.size + ' ' + a.market, mark: short.markPrice ?? '--',
        liquidation: short.liquidationPrice && Number(short.liquidationPrice) > 0 ? short.liquidationPrice : 'None', note: 'Perp short', tx: shortTx(activity[a.agentId]), href: phoenixPortfolio(a.owner) });
    }
    const spot = a.swap && Number(a.swap.remaining) > 0 ? a.swap.remaining : null;
    if (spot && isSwapMarket(a.market)) {
      const tx = spotTx(activity[a.agentId]);
      out.push({ key: a.agentId + ':spot', market: SWAP_ASSETS[a.market].symbol, leg: 'Spot', size: spot + ' ' + SWAP_ASSETS[a.market].symbol, mark: short?.markPrice ?? '--',
        liquidation: '--', note: 'Bought by your swap' + (a.swap?.unattributed && Number(a.swap.unattributed) > 0 ? ' · ' + a.swap.unattributed + ' unattributed' : ''),
        tx, href: tx ? 'https://solscan.io/tx/' + tx : null });
    }
  }
  return out;
}

export function CarryPositionsTable({ rows }: { rows: readonly CarryPositionRow[] }) {
  if (!rows.length) return <p className="grid-agent-quiet" style={{ padding: '16px', textAlign: 'center' }}>{'No open positions'}</p>;
  return (
    <div className="acct-wrap grid-agents-wrap">
      <table className="acct-table grid-agents-table">
        <thead>
          <tr><th className="acct-l">Market</th><th>Leg</th><th>Size</th><th>Mark</th><th title="From your Phoenix account">Liq. price</th><th className="acct-l">Note</th><th className="acct-l">Tx</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <td className="acct-l"><span className="acct-symbol">{r.href ? (
                <a href={r.href} target="_blank" rel="noreferrer" title={r.leg === 'Short' ? 'Open your positions on Phoenix' : 'Open the swap on Solscan'}>{r.market}</a>
              ) : r.market}</span></td>
              <td><span className={'acct-badge ' + (r.leg === 'Short' ? 'acct-short' : 'acct-long')}>{r.leg}</span></td>
              <td>{r.size}</td>
              <td>{r.mark}</td>
              <td>{r.liquidation}</td>
              <td className="acct-l"><small className="grid-agent-sub">{r.note}</small></td>
              <td className="acct-l">{r.tx ? (
                <a href={'https://solscan.io/tx/' + r.tx} target="_blank" rel="noreferrer" title="Open on Solscan">{r.tx.slice(0, 4) + '...' + r.tx.slice(-4)}</a>
              ) : <small className="grid-agent-sub">{'--'}</small>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The owner's Arbitrage agents (read every 15 s) with the shared account read. */
export function CarryPositions({ market = null }: { market?: string | null }) {
  const owner = useWallet().address;
  const book = useAccountBook(owner);
  const [agents, setAgents] = useState<AgentView[]>([]);
  const [activity, setActivity] = useState<Record<string, readonly ActivityItem[]>>({});
  useEffect(() => {
    if (!owner) return;
    let live = true;
    const read = () => client.agents(owner).then(async (list) => {
      const mine = list.filter((a) => a.owner === owner);
      if (live) setAgents(mine);
      // Each active Arbitrage agent's latest activity page: the swap and short transactions for the Tx column.
      const active = mine.filter((a) => (a.strategyId === 'neutral-carry' || (a.strategyId === 'regime' && a.regime?.mode === 'carry')) && a.state !== 'stopped');
      const pages = await Promise.all(active.map((a) => client.activity(a.agentId).then((p) => [a.agentId, p.items] as const).catch(() => null)));
      if (live) setActivity(Object.fromEntries(pages.filter((p) => p !== null)));
    }).catch(() => undefined);
    void read();
    const t = setInterval(read, 15_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [owner]);
  if (!owner) return <p className="grid-agent-quiet" style={{ padding: '16px', textAlign: 'center' }}>{'Connect a wallet to see positions'}</p>;
  return <CarryPositionsTable rows={carryPositionRows(agents, book, market, activity)} />;
}
