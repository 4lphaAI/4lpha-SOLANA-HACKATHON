'use client';
// The popup before the owner signs a Grid start, withdrawal or revoke, in the Trade ticket's review popup
// (components/manual/OrderReview.tsx classes). Every figure here is the plane's; nothing builds a transaction.
import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import '../../components/manual/manual.css';
import '../../components/design/grid-ticket.css';
import { shortAddress } from '../wallet/WalletProvider';
import { pctText, usdcText } from './draft';
import { createAgentClient } from './client';
import { atomsText, isSwapMarket, SWAP_ASSETS, USDC_DECIMALS } from './swap';
import type { AgentView, CarryBacktest, CarryValidation, DcaValidation, GridValidation, Permission, PreparedOperation } from './types';
import type { RegimeValidation } from './types';
import type { SwitchHistory } from './regime-history';
import { ARBITRAGE_LEG_ACTIVE, modeNowLabel, signedPct, SWITCH_HONEST, SWITCH_STAGE_NOTE } from './regime';

const reviewClient = createAgentClient();

/** The popup shell: title, close, body (loading, error or children), the sign button and a foot line. */
export function ReviewModal({ title, busy, loading, error, onRetry, onClose, action, foot, children }: {
  title: string; busy: boolean; loading: boolean; error: string | null;
  onRetry?: () => void; onClose: () => void;
  action: ReactNode; foot: ReactNode; children?: ReactNode;
}) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [busy, onClose]);
  if (typeof document === 'undefined') return null;
  return createPortal(
    <div className="order-modal-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="order-modal agent-review-modal" role="dialog" aria-modal="true" aria-labelledby="agent-review-title" aria-busy={loading} data-testid="grid-review">
        <header className="order-modal-head">
          <h2 id="agent-review-title">{title}</h2>
          <button type="button" className="order-modal-close" aria-label="Close" disabled={busy} onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </header>
        {error ? (
          <div className="order-modal-state" role="alert">
            <p>{error}</p>
            {onRetry ? <button type="button" className="fl-btn fl-btn--secondary fl-btn--sm" onClick={onRetry}>Try again</button> : null}
          </div>
        ) : loading ? (
          <div className="order-modal-state" role="status">
            <div className="order-modal-skeleton" aria-hidden="true">{[0, 1, 2, 3, 4].map((i) => <span key={i} />)}</div>
            <p>Preparing the transaction…</p>
          </div>
        ) : children}
        {action}
        <p className="order-modal-foot">{foot}</p>
      </div>
    </div>,
    document.body,
  );
}

function Row({ label, tone, children }: { label: string; tone?: 'loss' | 'warn'; children: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd className={tone ? 'agent-review-' + tone : undefined}>{children}</dd>
    </div>
  );
}

const MARK: Record<Permission['kind'], string> = { allow: '✓', deny: '✕', info: '•' };
function Permissions({ items }: { items: readonly Permission[] }) {
  return (
    <ul className="agent-review-perms" aria-label="What the agent key can do">
      {items.map((p) => (
        <li key={p.text} className={'agent-review-perm ' + p.kind}>
          <span aria-hidden="true">{MARK[p.kind]}</span>
          <span>{(p.kind === 'allow' ? 'Can: ' : p.kind === 'deny' ? 'Cannot: ' : '') + p.text}</span>
        </li>
      ))}
    </ul>
  );
}

function TransactionDetails({ prepared }: { prepared: PreparedOperation }) {
  return (
    <details className="agent-review-details">
      <summary>Transaction details</summary>
      <ul>
        {prepared.transactions.flatMap((t) => t.summary).map((s) => <li key={s}>{s}</li>)}
        <li>Agent key {prepared.agentKey}</li>
      </ul>
    </details>
  );
}

/** Plane warnings the review shows as notes: the loss and backtest lines are rows and cells already. */
export function reviewNotes(warnings: readonly string[]): string[] {
  return warnings.filter((w) => !w.startsWith('If the price runs through the range to a stop') && !w.startsWith("In the backtest"));
}

/** The start of a Grid agent: the plane's plan, its outcome distribution (history) and the agent key's permissions. */
export function GridHireReview({ v, prepared }: { v: Extract<GridValidation, { ok: true }>; prepared: PreparedOperation }) {
  const e = v.estimate, d = e.distribution, n = v.normalized;
  const deposit = prepared.expected.depositMicro ?? '0';
  const stoppedHigh = Number(d.stoppedShare) >= 0.75;
  const cells: [string, string, boolean?][] = [
    ['Made money', pctText(d.positiveShare)],
    ['Median 30d', pctText(d.median, true)],
    ['Worst 10%', pctText(d.p10, true)],
    ['Worst', pctText(d.worst, true)],
    ['Stopped out', pctText(d.stoppedShare), stoppedHigh],
    ['Fast-move worst', pctText(d.stress.worst, true)],
  ];
  return (
    <section className="order-review" aria-label="Review the start">
      <header className="order-review-head">
        <span className="order-side long">Grid</span>
        <span className="num">{n.market}-PERP</span>
        <span className="order-review-at">·</span>
        <span className="num">{usdcText(n.amountMicro)} USDC</span>
      </header>
      <dl className="order-review-rows">
        <Row label="Price range">{e.lowerPrice} - {e.upperPrice}</Row>
        <Row label="Grids">{n.range.gridCount}<span className="order-review-dim"> · {e.buyOrders} buys / {e.sellOrders} sells</span></Row>
        <Row label="Qty per order">{e.qtyPerOrder} {n.market}</Row>
        <Row label="Leverage">1x</Row>
        <Row label="Stop loss">{e.stopLowerPrice} / {e.stopUpperPrice}</Row>
        <Row label="Loss at stop" tone="loss">{usdcText(e.worstLossAtStopMicro)} USDC<span className="order-review-dim"> · {pctText(e.worstLossAtStopShare)}, ex. funding</span></Row>
        <Row label="From your wallet">{deposit === '0' ? 'Nothing, uses your Phoenix USDC' : usdcText(deposit) + ' USDC'}</Row>
      </dl>
      <div className="agent-review-history">
        <div className="agent-review-history-head">
          <span>Backtest, 30-day windows</span>
          <span title={'Stops filled at the end of the hourly move that crossed them in the fast-move case.'}>{d.windows} windows</span>
        </div>
        <div className="agent-review-cells">
          {cells.map(([label, value, warn]) => (
            <span key={label}>
              <small>{label}</small>
              <strong className={warn ? 'agent-review-warn' : value.startsWith('-') ? 'agent-review-loss' : undefined}>{value}</strong>
            </span>
          ))}
        </div>
        <p className="agent-review-caption">History, not an expected return. {d.period.from} to {d.period.to}.</p>
      </div>
      {reviewNotes(v.warnings).map((w) => <p key={w} className="order-review-note">{w}</p>)}
      <Permissions items={prepared.permissions} />
      <dl className="order-review-rows order-review-fees">
        <Row label="Agent key">{shortAddress(prepared.agentKey)}</Row>
        <Row label="Maker fee">0.005%</Row>
        <Row label="Network fee">Paid in SOL by your wallet</Row>
      </dl>
      <TransactionDetails prepared={prepared} />
    </section>
  );
}

/** A withdrawal (which also revokes) or a revoke of one agent. */
export function OwnerOpReview({ agent, prepared }: { agent: AgentView; prepared: PreparedOperation }) {
  const withdraw = prepared.kind === 'withdraw';
  return (
    <section className="order-review" aria-label={withdraw ? 'Review the withdrawal' : 'Review the revoke'}>
      <header className="order-review-head">
        <span className="order-side">{withdraw ? 'Withdraw' : 'Revoke'}</span>
        <span className="num">{agent.market}-PERP</span>
        {withdraw && prepared.expected.withdrawMicro ? (
          <>
            <span className="order-review-at">·</span>
            <span className="num">{usdcText(prepared.expected.withdrawMicro)} USDC</span>
          </>
        ) : null}
      </header>
      <dl className="order-review-rows">
        {withdraw ? <Row label="To your wallet">{usdcText(prepared.expected.withdrawMicro ?? '0')} USDC</Row> : null}
        <Row label="Trading permission">Back to your wallet</Row>
        <Row label="Agent key">{shortAddress(agent.agentKey)}</Row>
        <Row label="Network fee">Paid in SOL by your wallet</Row>
      </dl>
      <TransactionDetails prepared={prepared} />
    </section>
  );
}

/** "+25%" from the plane's bufferCoversRise ("0.25"). */
const coverPct = (rise: string) => (Number.isFinite(Number(rise)) ? '+' + Math.round(Number(rise) * 100) + '%' : '--');

const LEVEL_LABEL: Record<string, string> = {
  conservative: 'Conservative', standard: 'Standard', efficient: 'Efficient', 'conservative-hype': 'Conservative', 'standard-hype': 'Standard',
};

/** The carry backtest for this market and safety level, read from the plane (rules mode only). */
function useCarryHistory(market: string, preset: string) {
  const [data, setData] = useState<CarryBacktest | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const ctl = new AbortController();
    reviewClient.carryBacktest(ctl.signal).then(setData).catch(() => { if (!ctl.signal.aborted) setFailed(true); });
    return () => ctl.abort();
  }, []);
  const level = data?.markets.find((m) => m.symbol === market)?.levels?.find((l) => l.preset === preset) ?? null;
  return { level, loading: !data && !failed };
}

/** The carry history for one safety level, as read from the plane (kept for callers and tests). */
export type CarryLevelHistory = NonNullable<ReturnType<typeof useCarryHistory>['level']>;
const LEG_ROW = { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', color: 'var(--ink-1)' } as const;
const LEG_MARK = { width: '12px', fontSize: '10px', fontWeight: 600 } as const;
const LEG_TAG = { height: '17px', padding: '0 5px', fontSize: '10px', color: '#FFFFFF', backgroundColor: '#3A3F43' } as const;

/**
 * The start of an Arbitrage (Neutral Carry) agent: the two legs (S the perp short, B the spot the swap buys), the
 * plane's plan, the signatures that follow and the fees. Every figure is the plane's.
 */
export function CarryHireReview({ v, prepared }: {
  v: Extract<CarryValidation, { ok: true }>; prepared: PreparedOperation;
  /** Kept for callers; the start popup no longer shows funding or the backtest (operator, 2026-12-07). */
  fundingNow?: string | null;
  history?: CarryLevelHistory | null;
}) {
  const e = v.estimate, n = v.normalized;
  const deposit = prepared.expected.depositMicro ?? '0';
  const bufferPct = +(n.params.bufferBps / 100).toFixed(2) + '%';
  return (
    <section className="order-review" aria-label="Review the start">
      <header className="order-review-head">
        <span className="order-side long">Arbitrage</span>
        <span className="num">{n.market}-PERP</span>
        <span className="order-review-at">·</span>
        <span className="num">{usdcText(n.amountMicro)} USDC</span>
      </header>
      {/* The two legs, as the Portfolio box shows them (operator, 2026-12-07): S the perp short, B the spot. */}
      <div aria-label="The two legs" style={{ display: 'flex', flexDirection: 'column', gap: '8px', margin: '0 0 10px' }}>
        <div style={LEG_ROW}>
          <span style={{ ...LEG_MARK, color: 'var(--loss)' }}>S</span>
          <span style={{ fontWeight: 600 }}>{n.market}-PERP</span>
          <span className="sol-tag" style={LEG_TAG}>Perp</span>
          <span style={{ flex: '1' }} />
          <span className="num">{e.baseQty} {n.market}</span>
          <span className="order-review-dim">after the swap</span>
        </div>
        <div style={LEG_ROW}>
          <span style={{ ...LEG_MARK, color: 'var(--profit)' }}>B</span>
          <span style={{ fontWeight: 600 }}>{e.collateralSymbol}</span>
          <span style={{ fontSize: '11px', color: 'var(--ink-3)' }}>spot</span>
          <span style={{ flex: '1' }} />
          <span className="num">{usdcText(e.spotNotionalMicro)} USDC</span>
          <span className="order-review-dim">your swap, next</span>
        </div>
      </div>
      <dl className="order-review-rows">
        <Row label="Safety level">{LEVEL_LABEL[n.preset] ?? n.preset} · {bufferPct}<span className="order-review-dim"> · covers {coverPct(e.bufferCoversRise)}</span></Row>
        <Row label="Buffer">{usdcText(e.bufferMicro)} USDC</Row>
        <Row label="Leverage">1x</Row>
        <Row label="Swap limit">2% below mark</Row>
        <Row label="From your wallet">{deposit === '0' ? 'Nothing, uses your Phoenix USDC' : usdcText(deposit) + ' USDC'}</Row>
        <Row label="Signatures" tone="warn">Start, swap · Stop: swap back, withdraw</Row>
      </dl>
      {reviewNotes(v.warnings).map((w) => <p key={w} className="order-review-note">{w}</p>)}
      {/* Operator, 2026-12-07: no backtest, unhedged note or permission lines in the start popup. */}
      <dl className="order-review-rows order-review-fees">
        <Row label="Agent key">{shortAddress(prepared.agentKey)}</Row>
        <Row label="Taker fee">0.035%</Row>
        <Row label="Network fee">SOL, from your wallet</Row>
      </dl>
      <TransactionDetails prepared={prepared} />
    </section>
  );
}

const DCA_SHAPE_LABEL: Record<string, string> = {
  steady: 'Steady', balanced: 'Balanced', active: 'Active', 'ladder-1-3': '1% steps / 3% TP', 'ladder-1-25': '1% steps / 2.5% TP',
  'ladder-2-15': '2% steps / 1.5% TP', 'ladder-3-15': '3% steps / 1.5% TP', custom: 'Custom',
};
const bpsText = (bps: number) => +(bps / 100).toFixed(2) + '%';

/**
 * The start of a Futures DCA agent: the plane's round-1 plan in short rows and the fees. Operator, 2026-12-07: no
 * backtest card, warnings, disclosures or permission lines in the start popup (as Arbitrage), and no add ladder,
 * all-filled or worst-loss rows. Every figure is the plane's.
 */
export function DcaHireReview({ v, prepared }: { v: Extract<DcaValidation, { ok: true }>; prepared: PreparedOperation }) {
  const e = v.estimate, n = v.normalized, p = n.params;
  const deposit = prepared.expected.depositMicro ?? '0';
  const long = n.side === 'long';
  return (
    <section className="order-review" aria-label="Review the start">
      <header className="order-review-head">
        <span className={'order-side ' + (long ? 'long' : 'short')}>Futures DCA · {long ? 'Long' : 'Short'}</span>
        <span className="num">{n.market}-PERP</span>
        <span className="order-review-at">·</span>
        <span className="num">{usdcText(n.amountMicro)} USDC</span>
      </header>
      <dl className="order-review-rows">
        <Row label="Side">{long ? 'Long: adds buy below the price' : 'Short: adds sell above the price'}</Row>
        <Row label="Leverage">{p.leverage}x</Row>
        <Row label="Shape">{DCA_SHAPE_LABEL[n.shape] ?? n.shape}<span className="order-review-dim"> · {bpsText(p.stepBps)} steps{p.stepScalePct > 100 ? ' x' + (p.stepScalePct / 100).toFixed(2) : ''}, {p.adds} adds, base {p.baseWeight} : add {p.addWeight}</span></Row>
        {/* one line: size and margin (the market order's price limit is the code's slippage guard, in the details) */}
        <Row label="Base order"><span style={{ whiteSpace: 'nowrap' }}>{e.base.qty} {n.market}{e.baseMarginMicro ? <span className="order-review-dim"> · {usdcText(e.baseMarginMicro)} USDC margin</span> : null}</span></Row>
        <Row label="Take profit">{bpsText(p.takeProfitBps)} from the average entry<span className="order-review-dim"> · now {e.provisionalBracket.takeProfitPrice}</span></Row>
        <Row label="Stop loss" tone="loss">{bpsText(p.stopLossBps)} from the average entry<span className="order-review-dim"> · ends the agent</span></Row>
        <Row label="From your wallet">{deposit === '0' ? 'Nothing, uses your Phoenix USDC' : usdcText(deposit) + ' USDC'}</Row>
      </dl>
      <dl className="order-review-rows order-review-fees">
        <Row label="Agent key">{shortAddress(prepared.agentKey)}</Row>
        <Row label="Fees"><span style={{ whiteSpace: 'nowrap' }}>Taker 0.035% · maker 0.005%</span></Row>
        <Row label="Network fee">Paid in SOL by your wallet</Row>
      </dl>
      <TransactionDetails prepared={prepared} />
    </section>
  );
}

/**
 * The start of a Smart Switch agent (docs/specs/regime-switch-worker.md sections 1 and 3): the mode the rules pick now,
 * the grid and Arbitrage previews at today's price, the safety level, the replay by year with the honest line, and the
 * key's permissions from the plane. The start is Grid's transaction (swaps off): the owner signs each Arbitrage swap.
 */
export function SwitchHireReview({ v, prepared, history }: {
  v: Extract<RegimeValidation, { ok: true }>; prepared: PreparedOperation;
  /** The regime replay by year for this market and level (regime-history.ts), or null. */
  history: SwitchHistory | null;
}) {
  const e = v.estimate, n = v.normalized, g = e.grid, c = e.carry;
  const deposit = prepared.expected.depositMicro ?? '0';
  const bufferPct = +(n.params.bufferBps / 100).toFixed(2) + '%';
  return (
    <section className="order-review" aria-label="Review the start">
      <header className="order-review-head">
        <span className="order-side long">Smart Switch</span>
        <span className="num">{n.market}-PERP</span>
        <span className="order-review-at">·</span>
        <span className="num">{usdcText(n.amountMicro)} USDC</span>
      </header>
      <dl className="order-review-rows">
        <Row label="Mode now">{modeNowLabel(e.now.mode)}{e.now.reason ? <span className="order-review-dim"> · {e.now.reason}</span> : null}</Row>
        <Row label="Grid preview">{g ? g.lowerPrice + ' - ' + g.upperPrice : '--'}{g ? <span className="order-review-dim"> · {g.gridCount} grids, {g.qtyPerOrder} {n.market} each</span> : null}</Row>
        {g ? <Row label="Grid stops">{g.stopLowerPrice} / {g.stopUpperPrice}</Row> : null}
        {g ? <Row label="Loss at stop" tone="loss">{usdcText(g.worstLossMicro)} USDC<span className="order-review-dim"> · ex. funding</span></Row> : null}
        <Row label="Arbitrage preview">{c ? usdcText(c.spotNotionalMicro) + ' USDC of ' + c.collateralSymbol : '--'}{c ? <span className="order-review-dim"> · short {c.baseQty} {n.market}</span> : null}</Row>
        <Row label="Safety level">{LEVEL_LABEL[n.preset] ?? n.preset} · {bufferPct}{c ? <span className="order-review-dim"> · covers {coverPct(c.bufferCoversRise)}</span> : null}</Row>
        <Row label="Leverage">1x</Row>
        <Row label="From your wallet">{deposit === '0' ? 'Nothing, uses your Phoenix USDC' : usdcText(deposit) + ' USDC'}</Row>
      </dl>
      <div className="agent-review-history">
        <div className="agent-review-history-head">
          <span>Backtest by year · {bufferPct} buffer</span>
          <span>Replay</span>
        </div>
        {history ? (
          <div className="agent-review-years">
            <small>Smart Switch</small>
            <span>
              {history.years.map((y) => (
                <span key={y.year} title={y.days + ' days of data'}>
                  {y.year} <strong className={y.ret < 0 ? 'agent-review-loss' : undefined}>{signedPct(y.ret)}</strong>
                  {y.days < 300 ? <small> ({y.days}d)</small> : null}
                </span>
              ))}
            </span>
          </div>
        ) : <p className="agent-review-caption">No history for this setting.</p>}
        <p className="agent-review-caption">{SWITCH_HONEST}</p>
        {SWITCH_STAGE_NOTE ? <p className="agent-review-caption">{SWITCH_STAGE_NOTE}</p> : null}
        <p className="agent-review-caption">History, not an expected return.{history ? ' ' + history.from + ' to ' + history.to + '.' : ''}</p>
      </div>
      <p className="order-review-note">{ARBITRAGE_LEG_ACTIVE ? 'Arbitrage mode: you sign each swap. Until you do, the agent waits in USDC.' : 'Arbitrage mode is not active yet. When the rules pick it, the agent waits in USDC.'}</p>
      {reviewNotes(v.warnings).map((w) => <p key={w} className="order-review-note">{w}</p>)}
      <Permissions items={prepared.permissions} />
      <dl className="order-review-rows order-review-fees">
        <Row label="Agent key">{shortAddress(prepared.agentKey)}</Row>
        <Row label="Fees">Maker 0.005% on grid orders, taker 0.035% on exits</Row>
        <Row label="Network fee">Paid in SOL by your wallet</Row>
      </dl>
      <TransactionDetails prepared={prepared} />
    </section>
  );
}

/** An owner-signed swap of an Arbitrage agent: the swap in after the start, or the swap back during Stop. */
export function SwapReview({ agent, prepared }: { agent: AgentView; prepared: PreparedOperation }) {
  const s = prepared.expected.swap;
  const market = isSwapMarket(agent.market) ? agent.market : null;
  const asset = market ? SWAP_ASSETS[market] : null;
  const buy = prepared.kind === 'swap_in';
  const fmt = (atoms: string | undefined, isUsdc: boolean) => {
    if (!atoms || !/^\d+$/.test(atoms) || !asset) return '--';
    return atomsText(atoms, isUsdc ? USDC_DECIMALS : asset.decimals) + ' ' + (isUsdc ? 'USDC' : asset.symbol);
  };
  return (
    <section className="order-review" aria-label={buy ? 'Review the swap' : 'Review the swap back'}>
      <header className="order-review-head">
        <span className={'order-side ' + (buy ? 'long' : 'short')}>{buy ? 'Swap in' : 'Swap back'}</span>
        <span className="num">{agent.market}-PERP</span>
      </header>
      <dl className="order-review-rows">
        <Row label="You give">{fmt(s?.amountInAtoms, buy)}</Row>
        <Row label="You get at least">{fmt(s?.minOutAtoms, !buy)}</Row>
        <Row label="At mark">{fmt(s?.fairOutAtoms, !buy)}<span className="order-review-dim"> · limit 2% below</span></Row>
        <Row label="Then">{buy ? 'The agent shorts the same size' : 'The agent closes the short'}</Row>
        <Row label="Network fee">SOL, from your wallet</Row>
      </dl>
      {buy ? <p className="order-review-note">Unhedged until the short fills. Stays inside your Phoenix account.</p> : <p className="order-review-note">Stays inside your Phoenix account. Then withdraw.</p>}
      <TransactionDetails prepared={prepared} />
    </section>
  );
}
