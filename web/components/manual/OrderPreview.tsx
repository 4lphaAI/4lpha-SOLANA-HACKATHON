import { useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  ApiError,
  accountUsdc,
  usdc,
  type Account,
  type Draft,
  type OrderEstimate,
  type Quote,
} from '../../lib/manual/client';
import { feePercent } from '../../lib/manual/rates';

type Scope = 'account' | 'budget';
type Side = 'buy' | 'sell';
type View = { estimate?: OrderEstimate; scope: Scope; error?: string };
type Pair = [View, View];
type Request = { draft: Draft | null; key: string };
type Reply = { sides?: Pair; validForMs: number };
const empty: [null, null] = [null, null];

function useEstimates(form: Draft, account: Account | null, reviewed: Quote | null, allowed: boolean) {
  const owner = account?.owner ?? '';
  const personal = !!(account?.registered && account.depositEnabled && !account.manualLocked && BigInt(account.availableMicro) > 0n);
  const path = personal ? 'owners/' + owner + '/order-preview' : 'markets/order-preview';
  const scope = [owner, path, form.symbol].join('/');
  const enabled = allowed && !reviewed;
  const generation = useMemo(() => ({scope,enabled}), [scope, enabled]);
  const { symbol, type, margin, leverage, slippageBps, limitPrice, postOnly } = form;
  const request = useMemo<Request>(() => {
    if (!(Number(margin) > 0) || !slippageBps || !Number.isSafeInteger(leverage) || leverage < 1 ||
        (type === 'limit' && !(Number(limitPrice) > 0))) return {draft:null, key:''};
    const draft: Draft = {action:'order',symbol,type,margin,leverage,slippageBps,limitPrice,postOnly,side:'buy',stopLoss:null,takeProfit:null,id:null};
    return {draft,key:JSON.stringify(draft)};
  }, [symbol, type, margin, leverage, slippageBps, limitPrice, postOnly]);
  const [view, setView] = useState<{generation:typeof generation; request:Request; pair:Pair} | null>(null);
  const update = useRef<((request: Request) => void) | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let latest: Request = {draft:null,key:''}, running = false, lastStart = 0;
    let wake: ReturnType<typeof setTimeout>, expire: ReturnType<typeof setTimeout>;
    function schedule(delay: number) {
      clearTimeout(wake);
      if (!controller.signal.aborted) wake = setTimeout(() => void run(), delay);
    }
    async function run() {
      if (running || controller.signal.aborted || document.visibilityState === 'hidden') return;
      running = true;
      lastStart = Date.now();
      const current = latest, body = current.draft ?? {symbol};
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
      try {
        let reply: Reply;
        try { reply = await api<Reply>(path, body, signal); }
        catch (e) {
          if (!personal || controller.signal.aborted || !current.draft || !(e instanceof ApiError) || e.code !== 'unauthorized') throw e;
          reply = await api<Reply>('markets/order-preview', body, AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]));
        }
        if (controller.signal.aborted) return;
        if (current.draft && reply.sides && reply.validForMs > 0) {
          setView({generation,request:current,pair:reply.sides});
          clearTimeout(expire);
          expire = setTimeout(() => setView(v => v?.generation === generation && v.request === current ? null : v), reply.validForMs);
        }
      } catch {
        // A transient read failure retries silently. The last valid result expires independently.
      } finally {
        running = false;
        if (current.key !== latest.key) schedule(Math.max(0, 40 - (Date.now() - lastStart)));
        else if (latest.draft) schedule(3000);
      }
    }
    update.current = r => { latest = r; if (!running) schedule(Math.max(0,40-(Date.now()-lastStart))); };
    const visible = () => { if (document.visibilityState === 'visible') schedule(0); };
    document.addEventListener('visibilitychange',visible);
    schedule(0);
    return () => {
      controller.abort(); clearTimeout(wake); clearTimeout(expire); update.current = null;
      document.removeEventListener('visibilitychange',visible);
    };
  }, [enabled, path, personal, scope, symbol, generation]);
  useEffect(() => { if (enabled) update.current?.(request); }, [request,enabled,scope]);

  return enabled && request.draft && view?.generation === generation && view.request.key === request.key ? view.pair : empty;
}
const price = (v: string | null | undefined) =>
  v == null ? '--' : Number(v).toLocaleString('en-US', { maximumFractionDigits: 8 });
function slip(e: OrderEstimate | undefined) {
  const mark = Number(e?.markPrice),
    fill = Number(e?.fillPrice);
  return e && fill > 0 && mark > 0
    ? ((fill / mark - 1) * (e.ticket.side === 'buy' ? 100 : -100)).toFixed(3) + '%'
    : '--';
}
export function OrderPreview({
  form,
  account,
  reviewed,
  allowed,
  disabled,
  canReview,
  onReview,
  takerFeeBps,
  entryAction,
}: {
  form: Draft;
  account: Account | null;
  reviewed: Quote | null;
  allowed: boolean;
  disabled: boolean;
  canReview: boolean;
  onReview: (side: Side) => void;
  takerFeeBps: number | null;
  entryAction: React.ReactNode;
}) {
  const pair = useEstimates(form, account, reviewed, allowed);
  if (reviewed) return null;
  const estimates = pair.map((v) => v?.estimate);
  const liq = (e: OrderEstimate | undefined) =>
    e?.liquidationPrice === null ? 'N/A' : price(e?.liquidationPrice);
  const rows: [string, string[]][] = [
    ...(entryAction ? [['Order value (USDC)', estimates.map(e => e?.notionalMicro != null ? accountUsdc(e.notionalMicro) : '--')] as [string,string[]]] : []),
    ['Position size', estimates.map((e) => (e ? e.ticket.size + ' ' + form.symbol : '--'))],
    [form.type === 'market' ? 'Est. fill (USD)' : 'Limit (USD)', estimates.map((e) => price(e?.fillPrice))],
    ...(form.type === 'market' ? [['Slippage vs. mark', estimates.map(slip)] as [string, string[]]] : []),
    ['Est. liq. (USD)', estimates.map(liq)],
    ['Est. fee (USDC)', estimates.map((e) => (e ? usdc(e.feeMicro) : '--'))],
  ];
  const budget = pair.some((v) => v?.estimate && v.scope === 'budget'),
    cross = pair.some((v) => v?.estimate && v.scope === 'account');
  const rate = estimates.find((e) => e?.feeRateBps != null)?.feeRateBps ?? takerFeeBps;
  return (
    <section className="ticket-pricing" aria-label="Order estimate">
      {!entryAction && <div className="ticket-directions">
        {(['buy', 'sell'] as const).map((side, i) => {
          const value = estimates[i]?.notionalMicro;
          return (
            <button
              type="button"
              key={side}
              className={'ticket-direction ' + side}
              aria-label={'Review ' + (side === 'buy' ? 'long ' : 'short ') + form.symbol}
              disabled={
                !canReview ||
                disabled ||
                !form.margin ||
                !form.slippageBps ||
                (form.type === 'limit' && !form.limitPrice)
              }
              onClick={() => onReview(side)}
            >
              <strong>{side === 'buy' ? 'Buy / Long' : 'Sell / Short'}</strong>
              {value != null && <small>≈ {accountUsdc(value)} USDC</small>}
            </button>
          );
        })}
      </div>}
      {entryAction}
      <table aria-label="Long and short order estimates" className="ticket-metrics">
        <thead>
          <tr>
            <th scope="col">Estimate</th>
            <th scope="col" className="buy-ink">
              Long
            </th>
            <th scope="col" className="sell-ink">
              Short
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, values]) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              {values.map((v, i) => (
                <td key={i}>{v}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="ticket-rate">
        <span>{estimates.some(Boolean) ? 'Fee rate (max.)' : 'Taker fee rate'}</span>
        <strong>{rate != null ? feePercent(rate) : '--'}</strong>
      </div>
      {budget && (
        <p className="ticket-caption">
          {cross
            ? 'Margin-only liquidation for ' + (pair[0]?.scope === 'budget' ? 'long.' : 'short.')
            : 'Liquidation assumes only the entered margin.'}
        </p>
      )}
      {pair.map((v, i) =>
        v?.error && (i === 0 || pair[0]?.error !== v.error) ? (
          <p className="ticket-estimate-error" key={i} role="status">
            {pair[0]?.error === pair[1]?.error ? '' : i === 0 ? 'Long: ' : 'Short: '}
            {v.error}
          </p>
        ) : null,
      )}
    </section>
  );
}
