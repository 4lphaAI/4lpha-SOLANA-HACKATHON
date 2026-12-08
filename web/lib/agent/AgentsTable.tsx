'use client';
// The Grid screen's agents table, in the Trade activity tables' layout (components/manual acct-table classes).
// Display only: every figure is the plane's agent view; PnL is equity minus the amount, as the plane reports both.
// The estimated liquidation price comes from the owner's main Phoenix account, where the one agent trades (ruling 7),
// so it belongs to the active agent of that market. The same account read feeds the Open orders tab.
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { amount, money } from '../account/format';
import '../../components/manual/manual.css';
import '../../components/design/grid-ticket.css';
import { shortAddress } from '../wallet/WalletProvider';
import { usdcText } from './draft';
import { strategyName } from './strategyName';
import { MarketTokenMark } from '../../components/market/MarketPicker';
import { PnlShare } from '../../components/share/PnlShare';
import { shareStrategy } from '../../components/share/pnlCard';
import { price } from '../../components/manual/AccountTables';
import { subscribeTradeMarkets } from '../market/live';
import type { TradeMarket } from '../market/types';
import { createAgentClient } from './client';
import { dcaRoundLines, dcaStatusLine, type DcaRoundLine } from './dca';
import { modeLabel, regimeGridMode } from './regime';
import type { ActivityItem, AgentView, OwnerAccount } from './types';

const client = createAgentClient();

export type RowAction = 'pause' | 'resume' | 'stop' | 'withdraw' | 'revoke' | 'swap_in' | 'swap_out';
const LABEL: Record<RowAction, string> = {
  pause: 'Pause', resume: 'Resume', stop: 'Stop', withdraw: 'Withdraw', revoke: 'Revoke', swap_in: 'Sign the swap', swap_out: 'Sign the swap back',
};
const BUTTON: Record<RowAction, string> = {
  pause: 'fl-btn fl-btn--secondary fl-btn--sm', resume: 'fl-btn fl-btn--secondary fl-btn--sm', withdraw: 'fl-btn fl-btn--primary fl-btn--sm',
  stop: 'fl-btn fl-btn--danger fl-btn--sm', revoke: 'fl-btn fl-btn--ghost fl-btn--sm agent-revoke',
  swap_in: 'fl-btn fl-btn--primary fl-btn--sm', swap_out: 'fl-btn fl-btn--primary fl-btn--sm',
};

/** Arbitrage: what the owner-signed swap phase means for the owner, in one line (docs/API.md v0.5 `swap`). */
export function swapPhaseText(a: Pick<AgentView, 'strategyId' | 'swap' | 'regime'>, now: number): string | null {
  // Smart Switch shows its Arbitrage leg's swap phases while that leg runs.
  const s = a.strategyId === 'neutral-carry' || (a.strategyId === 'regime' && a.regime?.mode === 'carry') ? a.swap : null;
  if (!s) return null;
  if (s.phase === 'awaiting_swap_in') {
    const left = s.swapInDeadline ? Date.parse(s.swapInDeadline) - now : NaN;
    return 'Sign the swap' + (Number.isFinite(left) ? (left > 0 ? ' · ' + span(left) + ' left' : ' · time is up') : '');
  }
  if (s.phase === 'hedging') return s.hedgeIncompleteSince ? 'Short incomplete since ' + shortTime(s.hedgeIncompleteSince) + ' · retrying' : 'Swap landed · opening the short';
  if (s.phase === 'hedged') return 'Hedged · ' + s.remaining + ' spot';
  if (s.phase === 'awaiting_swap_out') return 'Sign the swap back';
  if (s.phase === 'closing') return 'Closing the short';
  return null;
}
/** The held reasons Arbitrage adds, in plain words (docs/API.md v0.5). */
const HELD: Record<string, string> = {
  swap_in_pending: 'waiting for your swap',
  swap_out_pending: 'waiting for your swap back',
  exit_needs_owner: 'funding negative: press Stop',
  hedge_lost: 'hedge lost: press Stop',
  foreign_spot: 'extra spot: sell on phoenix.trade',
  spot_residual: 'spot left after swap back',
  swap_receipt_mismatch: 'swap receipt differs',
  phoenix_session_lost: 'sign in to Phoenix again',
  // Futures DCA (docs/specs/futures-dca.md sections 3.7 and 5.6).
  round_net_loss: 'a round closed at a loss after a late add: review',
  allocation_changed: 'a deposit or withdrawal while it ran: review',
  foreign_positions: 'a position the agent did not open',
  foreign_orders: 'an order the agent did not place',
  open_unresolved: 'an open is not confirmed yet: check the account',
  exit_unresolved: 'a close is not confirmed yet',
};
const STATE: Record<string, [string, string]> = {
  preparing: ['Starting', 'Waiting for the start to confirm'],
  running: ['Running', 'The agent is trading'],
  paused: ['Paused', 'Grid orders cancelled; the position and its stop stay'],
  held: ['Held', 'The agent holds and places nothing new'],
  stopping: ['Stopping', 'Cancelling orders and closing to USDC'],
  stopped: ['Stopped', 'This run has ended'],
  error: ['Error', 'The agent stopped on an error'],
};

const two = (n: number) => String(n).padStart(2, '0');
/** "06/12 20:15" in local time. */
export function shortTime(iso: string | null): string {
  if (!iso) return '--';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '--' : two(d.getDate()) + '/' + two(d.getMonth() + 1) + ' ' + two(d.getHours()) + ':' + two(d.getMinutes());
}
/** A Futures DCA agent's rounds, newest first, under its row (operator, 2026-12-07). Display only, from the plane. */
export function DcaRounds({ rows }: { rows: readonly DcaRoundLine[] }) {
  return (
    <div className="dca-rounds">
      <table className="dca-rounds-table" aria-label="Rounds">
        <thead><tr><th>Round</th><th>Result</th><th>Net</th><th>Opened</th><th>Closed</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.roundNo}>
              <td>Round {r.roundNo}</td>
              <td>{r.result}</td>
              <td className={r.tone === 'profit' ? 'dca-round-profit' : r.tone === 'loss' ? 'dca-round-loss' : undefined}>{r.net}</td>
              <td>
                {shortTime(r.openedAt)}
                {r.openSignature ? <a href={'https://solscan.io/tx/' + r.openSignature} target="_blank" rel="noreferrer" aria-label="Open the round's open transaction on Solscan" title="Open on Solscan">↗</a> : null}
              </td>
              <td>{shortTime(r.closedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** "3d 4h", "2h 15m", "12m", "40s". */
export function span(ms: number): string {
  if (!(ms >= 0)) return '--';
  const s = Math.floor(ms / 1000), m = Math.floor(s / 60), h = Math.floor(m / 60), d = Math.floor(h / 24);
  if (d > 0) return d + 'd ' + (h % 24) + 'h';
  if (h > 0) return h + 'h ' + (m % 60) + 'm';
  if (m > 0) return m + 'm';
  return s + 's';
}
/** Equity minus amount, signed, with its share; null when equity is not reported. */
export function pnlOf(a: Pick<AgentView, 'depositedMicro' | 'equityMicro' | 'pnlMicro'>): { text: string; pct: string; tone: 'up' | 'down' | 'flat' } | null {
  if (a.pnlMicro !== undefined) {
    if (a.pnlMicro === null || !/^-?\d+$/.test(a.pnlMicro)) return null;
    const diff = Number(a.pnlMicro), base = Number(a.depositedMicro);
    return { text: money(diff / 1e6, true), pct: base > 0 ? amount(diff / base * 100, true) + '%' : '--',
      tone: diff < 0 ? 'down' : diff > 0 ? 'up' : 'flat' };
  }
  if (a.equityMicro === null || !/^-?\d+$/.test(a.equityMicro) || !/^\d+$/.test(a.depositedMicro)) return null;
  const diff = BigInt(a.equityMicro) - BigInt(a.depositedMicro);
  const base = Number(a.depositedMicro);
  // Under half a cent shows as flat 0.00, so a dust difference is not coloured as a loss.
  const cents = (diff < 0n ? -diff + 5_000n : diff + 5_000n) / 10_000n;
  if (cents === 0n) return { text: '0.00 USDC', pct: '0.00%', tone: 'flat' };
  const tone = diff > 0n ? 'up' : 'down';
  const pct = base > 0 ? ((Number(diff) / base) * 100).toFixed(2) + '%' : '--';
  return { text: (diff > 0n ? '+' : '') + usdcText(diff.toString()) + ' USDC', pct: (diff > 0n ? '+' : '') + pct, tone };
}

export interface AccountBook {
  readonly equityMicro?: string | null;
  readonly positions: readonly { readonly symbol: string; readonly side: string; readonly size: string; readonly liquidationPrice: string | null; readonly markPrice?: string | null; readonly entryPrice?: string | null }[];
  readonly orders: readonly {
    readonly symbol: string; readonly side: string; readonly price?: string | null; readonly size?: string | null; readonly filled?: string | null;
    readonly orderId?: string | null; readonly reduceOnly?: boolean;
  }[];
  readonly triggers?: readonly { readonly symbol: string; readonly kind: string; readonly triggerPrice: string | null; readonly size: string | null; readonly triggerId: string | null }[];
}
const str = (v: unknown) => (typeof v === 'string' ? v : null);
const rec = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
/** The positions and resting orders of the owner's main account, read defensively. */
export function accountBook(a: Pick<OwnerAccount, 'positions' | 'orders'> & { equityMicro?: string | null; triggers?: readonly unknown[] }): AccountBook {
  return {
    equityMicro: str(a.equityMicro),
    positions: a.positions.flatMap((p) => {
      const r = rec(p), symbol = str(r.symbol), size = str(r.size);
      return symbol && size ? [{ symbol, side: str(r.side) ?? '', size, liquidationPrice: str(r.liquidationPrice), markPrice: str(r.markPrice), entryPrice: str(r.entryPrice) }] : [];
    }),
    orders: a.orders.flatMap((o) => {
      const r = rec(o), symbol = str(r.symbol);
      return symbol ? [{ symbol, side: str(r.side) ?? '', price: str(r.price), size: str(r.size), filled: str(r.filled),
        orderId: str(r.orderId), reduceOnly: r.reduceOnly === true }] : [];
    }),
    triggers: (a.triggers ?? []).flatMap((t) => {
      const r = rec(t), symbol = str(r.symbol);
      return symbol ? [{ symbol, kind: str(r.kind) ?? '', triggerPrice: str(r.triggerPrice), size: str(r.size), triggerId: str(r.triggerId) }] : [];
    }),
  };
}
const bare = (s: string) => s.replace(/-PERP$/i, '').toUpperCase();
export const sameMarket = (symbol: string, market: string) => bare(symbol) === bare(market);

export function agentCardPrices(a: AgentView, account: AccountBook | null, marketMark?: number) {
  const live = a.state !== 'stopped' && a.state !== 'preparing';
  const dca = a.strategyId === 'futures-dca' ? a.dca : null;
  const carry = a.strategyId === 'neutral-carry' || a.regime?.mode === 'carry';
  const side = dca?.side ?? (carry ? 'short' : a.side);
  const matches = (p: { symbol: string; size: string; side: string }) =>
    sameMarket(p.symbol, a.market) && Math.abs(Number(p.size)) > 0 && (!side || p.side.toLowerCase() === side);
  const attributable = a.heldReason !== 'foreign_positions' && dca?.roundPhase !== 'idle' && a.regime?.mode !== 'flat';
  const own = attributable ? a.positions?.find(matches) : undefined;
  const current = live && attributable ? account?.positions.find(matches) : undefined;
  const positive = (v: unknown) => Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null;
  const basis = live && attributable && dca?.roundPhase === 'active' ? positive(dca.basisPrice) : null;
  const entry = positive(own?.entryPrice) ?? basis ?? positive(current?.entryPrice);
  const mark = positive(own?.markPrice) ?? (live ? positive(current?.markPrice) ?? positive(marketMark) : null);
  const positionSide = (side ?? own?.side ?? current?.side)?.toLowerCase();
  return {
    side: positionSide === 'long' ? 'Long' : positionSide === 'short' ? 'Short' : undefined,
    entry: entry === null ? '--' : '$' + price(entry), mark: mark === null ? '--' : '$' + price(mark),
  };
}
/** No position, resting order or trigger left in this market. */
export function flatIn(book: AccountBook, market: string): boolean {
  return !book.positions.some((p) => sameMarket(p.symbol, market) && Number(p.size) !== 0) && !book.orders.some((o) => sameMarket(o.symbol, market)) &&
    !(book.triggers ?? []).some((t) => sameMarket(t.symbol, market));
}
/** One market's open orders and position, for an active agent's row. */
export function bookFor(book: AccountBook, market: string) {
  const orders = book.orders.filter((o) => sameMarket(o.symbol, market));
  const buys = orders.filter((o) => o.side === 'buy').length;
  return { orders: orders.length, buys, sells: orders.length - buys, position: book.positions.find((p) => sameMarket(p.symbol, market)) ?? null };
}

// Phoenix max leverage (live registry, 2026-12-03), used until /api/market/markets answers.
const MAX_LEVERAGE: Record<string, number> = { BTC: 40, SOL: 25, ETH: 25, HYPE: 10 };

/**
 * Display estimate, not the plane's: where the account would be liquidated if the price ran through every resting
 * buy of this market (long side) or every resting sell (short side) and the stop did not fire. Equity is the
 * account's now; maintenance margin is half the initial margin (riskFactors.maintenance), the initial margin
 * 1 / max leverage; fees, funding, grid profits and leverage tiers are left out. null: no liquidation on that side.
 */
export function liquidationBySide(book: AccountBook, market: string, maxLeverage: number): { long: number | null; short: number | null } | null {
  const equity = Number(book.equityMicro) / 1e6;
  if (!(equity > 0) || !(maxLeverage > 0)) return null;
  const mmr = 0.5 / maxLeverage;
  const pos = book.positions.find((p) => sameMarket(p.symbol, market));
  const q0 = pos ? (pos.side === 'short' ? -1 : 1) * Number(pos.size) : 0;
  const mark = pos ? Number(pos.markPrice) : 0;
  if (!Number.isFinite(q0) || (q0 !== 0 && !(mark > 0))) return null;
  let buyQty = 0, buyValue = 0, sellQty = 0, sellValue = 0;
  for (const o of book.orders) {
    if (!sameMarket(o.symbol, market)) continue;
    const px = Number(o.price), left = Number(o.size) - (Number(o.filled) || 0);
    if (!(px > 0) || !(left > 0)) continue;
    if (o.side === 'buy') { buyQty += left; buyValue += left * px; } else { sellQty += left; sellValue += left * px; }
  }
  const atMark = q0 * mark;
  const down = q0 + buyQty, up = q0 - sellQty;
  const longAt = down > 0 ? (buyValue + atMark - equity) / (down * (1 - mmr)) : 0;
  const shortAt = up < 0 ? (equity - atMark + sellValue) / (-up * (1 + mmr)) : 0;
  return { long: longAt > 0 ? longAt : null, short: shortAt > 0 ? shortAt : null };
}
const liqText = (v: number | null) => (v === null ? 'None' : v >= 1000 ? Math.round(v).toLocaleString('en-US') : v.toFixed(2));

/** Share the Phoenix market snapshot between liquidation estimates and card mark prices. */
function useAgentMarkets(enabled: boolean) {
  const [live, setLive] = useState<readonly TradeMarket[]>([]);
  useEffect(() => {
    if (!enabled) return;
    return subscribeTradeMarkets(markets => setLive(markets ?? []));
  }, [enabled]);
  return live;
}

/** The book an agent trades in: its own account in Demo Mode, else the owner's main account. */
export function agentBook(a: AgentView, owner: AccountBook | null): AccountBook | null {
  return a.demoBook ? accountBook(a.demoBook) : owner;
}

/** Demo Mode: every agent's own account in one book (the agent screens' Open orders), or null outside it. */
export function demoAgentsBook(agents: readonly AgentView[]): AccountBook | null {
  const own = agents.filter((a) => a.demoBook);
  if (!own.length) return null;
  const books = own.map((a) => accountBook(a.demoBook!));
  return { equityMicro: null, positions: books.flatMap((b) => b.positions), orders: books.flatMap((b) => b.orders), triggers: books.flatMap((b) => b.triggers ?? []) };
}

// One read of the owner's main account every 15 s, shared by every table on the page that needs it.
type BookEntry = { book: AccountBook | null; subs: Set<() => void>; gen: number; timer?: ReturnType<typeof setTimeout> };
const books = new Map<string, BookEntry>();
async function readBook(owner: string, e: BookEntry, gen: number) {
  if (e.gen !== gen) return;
  if (typeof document === 'undefined' || document.visibilityState === 'visible') {
    try {
      const a = await client.account(owner);
      if (e.gen === gen && a.owner === owner) {
        e.book = accountBook(a);
        for (const f of e.subs) f();
      }
    } catch {
      // A failed read keeps the last book; the next read retries.
    }
  }
  if (e.gen === gen) e.timer = setTimeout(() => void readBook(owner, e, gen), 15_000);
}
function subscribeBook(owner: string, onChange: () => void) {
  let e = books.get(owner);
  if (!e) books.set(owner, (e = { book: null, subs: new Set(), gen: 0 }));
  const entry = e;
  entry.subs.add(onChange);
  if (entry.subs.size === 1) void readBook(owner, entry, ++entry.gen);
  return () => {
    entry.subs.delete(onChange);
    if (!entry.subs.size) {
      entry.gen++;
      clearTimeout(entry.timer);
    }
  };
}
/** The owner's main account (positions, open orders, triggers), read every 15 s while the page is visible. */
export function useAccountBook(owner: string | null, enabled = true): AccountBook | null {
  const [, setVersion] = useState(0);
  useEffect(() => {
    if (!owner || !enabled) return;
    return subscribeBook(owner, () => setVersion((v) => v + 1));
  }, [owner, enabled]);
  return owner && enabled ? books.get(owner)?.book ?? null : null;
}

export function AgentsTable({ owner, rows, activity, actionsFor, disabled, onAct, onPickMarket, onLogin, renderDetails, marketHref, showStatus = true, now: fixedNow, book: given }: {
  /** The connected wallet: its main account gives the active agent's liquidation estimate. */
  owner: string | null;
  rows: readonly AgentView[];
  /** The newest activity per agent: a list (newest first) or one item. */
  activity: Readonly<Record<string, readonly ActivityItem[] | ActivityItem | null>>;
  actionsFor(a: AgentView): readonly RowAction[];
  disabled: boolean;
  onAct?(a: AgentView, action: RowAction): void;
  /** Shows the agent's market on the page (the Grid screen's chart and form). */
  onPickMarket?: (market: string) => void;
  onLogin?: () => void;
  renderDetails?: (agent: AgentView) => ReactNode;
  marketHref?: (agent: AgentView) => string | undefined;
  showStatus?: boolean;
  now?: number;
  /** A fixed account book (tests and previews); read from the plane otherwise. */
  book?: AccountBook | null;
}) {
  // Run times and "ago" labels tick every 30 s.
  const [expanded, setExpanded] = useState<string | null>(null);
  // Futures DCA: the agents whose Rounds list is open under their row.
  const [roundsOpen, setRoundsOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    if (fixedNow !== undefined) return;
    const t = setInterval(() => setClock(Date.now()), 30_000);
    return () => clearInterval(t);
  }, [fixedNow]);
  const now = fixedNow ?? clock;
  const active = rows.some((a) => a.state !== 'stopped' && a.state !== 'preparing');
  const read = useAccountBook(owner, given === undefined && active);
  const ownerBook = given === undefined ? read : given;
  const markets = useAgentMarkets(active);
  return (
    <div className="acct-wrap grid-agents-wrap">
      <table className="acct-table grid-agents-table">
        <thead>
          <tr>
            <th className="acct-l">Agent</th>
            <th>Started</th>
            <th>Investment</th>
            <th>Equity / PnL</th>
            <th title="If the price runs through every buy (long) or every sell (short) and the stop does not fire. An estimate: fees, funding and grid profits are left out.">Est. liq.</th>
            {showStatus && <th className="acct-l">Status</th>}
            <th className="acct-l grid-col-activity">Last activity</th>
            <th>{onAct ? 'Action' : 'Details'}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((a) => {
            // Demo Mode: the agent's own account; live: the owner's main account, where the one agent trades.
            const book = agentBook(a, ownerBook);
            const entry = activity[a.agentId] ?? null;
            const last = Array.isArray(entry) ? (entry as readonly ActivityItem[])[0] ?? null : (entry as ActivityItem | null);
            const pnl = pnlOf(a);
            const strategy = shareStrategy(a.strategyId);
            const dated = a.valuationAt && !a.finalEquity && (a.state === 'stopped' || Date.parse(a.asOf) - Date.parse(a.valuationAt) > 60000);
            const carry = a.strategyId === 'neutral-carry' || (a.strategyId === 'regime' && a.regime?.mode === 'carry');
            const dca = a.strategyId === 'futures-dca';
            // Smart Switch leaves its Arbitrage leg through the Stop path: say "Switching", not "Stopping".
            const switching = a.strategyId === 'regime' && a.state === 'stopping' && a.regime?.legPhase === 'exiting';
            const [state, stateNote0] = switching ? ['Switching', 'Leaving Arbitrage: sign the swap back, then it goes on.'] : STATE[a.state] ?? [a.state, ''];
            const stateNote = carry && a.state === 'paused'
              ? 'No new entries. The hedge and its stop stay. If the stop fires, you keep the spot.'
              : dca && a.state === 'paused' ? 'Add orders cancelled; the position keeps its take profit and stop'
              : stateNote0;
            const dcaLine = dca ? dcaStatusLine(a.dca) : null;
            const rounds = dca ? dcaRoundLines(a.dca) : [];
            const showRounds = rounds.length > 0 && roundsOpen.has(a.agentId);
            // Smart Switch: the mode block from the hosted worker (docs/specs/regime-switch-worker.md section 8).
            const rg = a.strategyId === 'regime' && a.state !== 'stopped' ? a.regime ?? null : null;
            // Futures DCA: the open position's liquidation price as the plane reads it from the account; -- between rounds.
            const dcaPos = book && dca && a.state !== 'stopped' && a.state !== 'preparing'
              ? book.positions.find((p) => sameMarket(p.symbol, a.market) && Number(p.size) !== 0) ?? null : null;
            const held = a.heldReason ? HELD[a.heldReason] ?? a.heldReason.replace(/_/g, ' ') : null;
            const phase = swapPhaseText(a, now);
            const actions = onAct ? actionsFor(a) : [];
            const open = expanded === a.agentId;
            const href = marketHref?.(a);
            const ended = a.state === 'stopped' ? Date.parse(a.stoppedAt ?? '') : now;
            const started = a.startedAt ? Date.parse(a.startedAt) : NaN;
            const runTime = ended >= started ? span(ended - started) : null;
            const market = markets.find(m => sameMarket(m.symbol, a.market));
            const sharedMarket = rows.some(other => other.agentId !== a.agentId && other.owner === a.owner &&
              other.state !== 'stopped' && other.state !== 'preparing' && sameMarket(other.market, a.market));
            const leverage = market && market.maxLeverage > 0 ? market.maxLeverage : MAX_LEVERAGE[bare(a.market)] ?? 0;
            const liq = book && (a.strategyId === 'grid' || regimeGridMode(a)) && a.state !== 'stopped' && a.state !== 'preparing' ? liquidationBySide(book, a.market, leverage) : null;
            // Arbitrage: the short's liquidation price as the plane reads it from the account (not an estimate here).
            const carryShort = book && carry && a.state !== 'stopped' ? book.positions.find((p) => sameMarket(p.symbol, a.market) && p.side === 'short') ?? null : null;
            return (
              <Fragment key={a.agentId}><tr className="agent-summary-row">
                <td className="acct-l">
                  <span className="grid-agent-cell">
                    <MarketTokenMark symbol={a.market} size={24}/>
                    <span>
                      <span className="grid-agent-name">
                        {href ? <a className="acct-symbol account-agent-link" href={href}>{a.market}-PERP</a>
                          : onPickMarket ? (
                          <button type="button" className="acct-symbol grid-agent-market" title={'Show ' + a.market + '-PERP'} onClick={() => onPickMarket(a.market)}>{a.market}-PERP</button>
                        ) : <span className="acct-symbol">{a.market}-PERP</span>}
                        <span className="acct-badge acct-long">{strategyName(a.strategyId)}</span>
                        {(a.strategyId === 'grid' || dca) && <span className="acct-badge">{String(a.params.leverage ?? 1)}x</span>}
                        {dca && a.dca ? <span className={'acct-badge ' + (a.dca.side === 'short' ? 'acct-short' : 'acct-long')}>{a.dca.side === 'short' ? 'Short' : 'Long'}</span> : null}
                        {rg ? <span className="acct-badge" data-testid="regime-mode" title="The mode it runs now">{modeLabel(rg.mode)}</span> : null}
                        {rg?.testMode ? <span className="acct-badge" title="Forced targets for a live test">Test mode</span> : null}
                      </span>
                      <small title={a.agentKey}>Key {shortAddress(a.agentKey)}</small>
                    </span>
                  </span>
                </td>
                <td className="acct-time" data-label="Started" title={a.stoppedAt ? 'Ended ' + shortTime(a.stoppedAt) : undefined}>
                  {a.state === 'stopped' && !a.startedAt ? 'Did not start' : shortTime(a.startedAt)}
                  {runTime && <small className="grid-agent-sub">{runTime}</small>}
                </td>
                <td data-label="Investment">{usdcText(a.depositedMicro)} USDC</td>
                <td data-label="Equity / PnL" title={a.equityMicro === null ? 'Live equity is not reported yet.' : (Number(a.equityMicro) / 1e6).toFixed(6) + ' USDC'}>
                  {a.equityMicro === null ? '--' : usdcText(a.equityMicro) + ' USDC'}
                  {pnl && <small className={'grid-agent-pnl ' + pnl.tone}>
                    <span>{pnl.text} · {pnl.pct}</span>
                    {strategy && pnl.pct.endsWith('%') && <PnlShare data={{ kind: 'agent', strategy, symbol: a.market, percent: pnl.pct, tone: pnl.tone,
                      ...agentCardPrices(a, sharedMarket && !a.demoBook ? null : book, market?.price), runTime,
                      valuation: dated && a.valuationAt ? shortTime(a.valuationAt) : undefined }}/>}
                  </small>}
                  {dated && a.valuationAt
                    && <small className="grid-agent-sub">As of {shortTime(a.valuationAt)}</small>}
                </td>
                <td data-label="Est. liq.">
                  {liq ? (
                    <span className="grid-agent-liq">
                      <span><small>L</small>{liqText(liq.long)}</span>
                      <span><small>S</small>{liqText(liq.short)}</span>
                    </span>
                  ) : carryShort ? (
                    <span className="grid-agent-liq" title="The short's liquidation price, from your Phoenix account.">
                      <span><small>S</small>{carryShort.liquidationPrice === null || !(Number(carryShort.liquidationPrice) > 0) ? 'None' : liqText(Number(carryShort.liquidationPrice))}</span>
                    </span>
                  ) : dcaPos ? (
                    <span className="grid-agent-liq" title="The open position's liquidation price, from your Phoenix account.">
                      <span><small>{dcaPos.side === 'short' ? 'S' : 'L'}</small>{dcaPos.liquidationPrice === null || !(Number(dcaPos.liquidationPrice) > 0) ? 'None' : liqText(Number(dcaPos.liquidationPrice))}</span>
                    </span>
                  ) : '--'}
                </td>
                {showStatus && <td className="acct-l">
                  <span className={'grid-agent-state ' + a.state} title={held ? state + ': ' + held : stateNote}>
                    <i aria-hidden="true" />{state}
                  </span>
                  {held && !(phase && a.heldReason?.startsWith('swap_')) ? <small className="grid-agent-sub">{held}</small> : null}
                  {phase ? <small className="grid-agent-sub">{phase}</small> : null}
                  {dcaLine || rounds.length ? (
                    // the status line, with the expand button of the Rounds list at its end (operator, 2026-12-07)
                    <small className="grid-agent-sub dca-status-sub" data-testid="dca-status-line">
                      {dcaLine}
                      {rounds.length ? (
                        <button type="button" className="dca-rounds-toggle" aria-expanded={showRounds} data-testid="dca-rounds-toggle"
                          aria-label={(showRounds ? 'Hide' : 'Show') + ' the ' + rounds.length + ' rounds'} title={(showRounds ? 'Hide' : 'Show') + ' rounds'}
                          onClick={() => setRoundsOpen((cur) => { const next = new Set(cur); if (next.has(a.agentId)) next.delete(a.agentId); else next.add(a.agentId); return next; })}>
                          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ transform: showRounds ? 'rotate(180deg)' : undefined }}><path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.5" /></svg>
                        </button>
                      ) : null}
                    </small>
                  ) : null}
                  {rg?.reason && !held ? <small className="grid-agent-sub" data-testid="regime-reason">{rg.reason}</small> : null}
                  {!held && !carry && a.state === 'stopping' && book && flatIn(book, a.market) ? (
                    <small className="grid-agent-sub" title="The worker watches one order lifetime (about 20 minutes) after closing, so a late order or fill is seen, then marks the agent stopped.">
                      Closed · final check, up to 20 min
                    </small>
                  ) : null}
                </td>}
                <td className="acct-l" data-label="Last activity">
                  {last ? (
                    <span className="grid-agent-activity">
                      <span title={last.text}>{renderDetails && last.kind ? last.kind.replaceAll('_', ' ').replace(/^./, s => s.toUpperCase()) : last.text}</span>
                      <small>
                        {span(now - Date.parse(last.t))} ago
                        {last.signature ? (
                        <a href={'https://solscan.io/tx/' + last.signature} target="_blank" rel="noreferrer" aria-label="Open on Solscan" title="Open on Solscan">
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M13.6 4.6h5.8v5.8M19.4 4.6 11 13" />
                            <path d="M18 13.6v4.4a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5V7.5A1.5 1.5 0 0 1 6 6h4.4" />
                          </svg>
                        </a>
                        ) : null}
                      </small>
                    </span>
                  ) : (
                    <span className="grid-agent-quiet">{!renderDetails && a.state === 'running' && a.strategyId !== 'neutral-carry' && (a.strategyId !== 'regime' || regimeGridMode(a)) ? 'Waiting for the first orders' : '--'}</span>
                  )}
                </td>
                <td>
                  <span className="grid-agent-actions">
                    {onLogin && actions.length ? <button type="button" className="fl-btn fl-btn--secondary fl-btn--sm" disabled={disabled} onClick={onLogin}>Sign in</button> : actions.map((k) => (
                      <button key={k} type="button" className={BUTTON[k]} disabled={disabled || !onAct} onClick={() => onAct?.(a, k)}>{LABEL[k]}</button>
                    ))}
                    {renderDetails && <button type="button" className="fl-iconbtn fl-iconbtn--sm" aria-label="Agent details" aria-expanded={open}
                      onClick={() => setExpanded(open ? null : a.agentId)}><svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{transform: open ? 'rotate(180deg)' : undefined}}><path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.5"/></svg></button>}
                  </span>
                </td>
              </tr>{showRounds && <tr className="agent-details-row dca-rounds-row"><td colSpan={showStatus ? 8 : 7}><DcaRounds rows={rounds} /></td></tr>}
              {renderDetails && open && <tr className="agent-details-row"><td colSpan={showStatus ? 8 : 7}>{renderDetails(a)}</td></tr>}</Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
