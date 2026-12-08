'use client';
// The review card shown before Sign. Every figure is the plane's quote; nothing here is computed for a transaction.
import { useEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Draft, Quote } from '../../lib/manual/client';
import { usdc } from '../../lib/manual/client';
import { price, qty, usd } from './AccountTables';

const micro = (v: string | null | undefined) => (v == null ? NaN : Number(v) / 1e6);
const dollars = (v: string | null | undefined) => (v == null ? '--' : '$' + price(v));

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function OrderReview({ quote, draft }: { quote: Quote; draft: Draft | undefined }) {
  const t = quote.ticket;
  const order = t.action === 'order';
  const sideLabel = t.action === 'close' ? 'Close' : t.action === 'order' ? (t.side === 'buy' ? 'Long' : 'Short') : 'Cancel';
  const tone = t.action === 'order' ? (t.side === 'buy' ? 'long' : 'short') : 'neutral';
  const at = quote.fillPrice ?? t.price;
  let head: ReactNode;
  if (t.action === 'cancelTrigger') head = <span>Trigger group {t.id}</span>;
  else if (t.action === 'cancel') head = <span>{t.symbol} order {t.id}</span>;
  else
    head = (
      <>
        <span className="num">{qty(t.size)} {t.symbol}</span>
        <span className="order-review-at">at</span>
        <span className="num">{dollars(at)}</span>
      </>
    );
  const fee = quote.feeMicro && quote.feeMicro !== '0';
  return (
    <section className="order-review" aria-label="Review order">
      <header className="order-review-head">
        <span className={'order-side ' + tone}>{sideLabel}</span>
        {head}
      </header>
      <dl className="order-review-rows">
        {t.action === 'cancelTrigger' ? (
          <>
            <Row label="Above">{dollars(quote.trigger?.above)}</Row>
            <Row label="Below">{dollars(quote.trigger?.below)}</Row>
          </>
        ) : t.action === 'cancel' ? (
          <>
            <Row label="Price">{dollars(t.price)}</Row>
            <Row label="Size">{qty(t.size)} {t.symbol}</Row>
          </>
        ) : (
          <>
            <Row label="Order type">
              {t.type === 'market' ? 'Market' : 'Limit'}
              {t.action === 'close' ? ' · Reduce only' : ''}
              {t.postOnly ? ' · Post only' : ''}
            </Row>
            <Row label={t.type === 'market' ? 'Expected price' : 'Limit price'}>{dollars(t.type === 'market' ? at : t.price)}</Row>
            {t.type === 'market' && <Row label="Worst price">{dollars(t.price)}</Row>}
            <Row label="Order value">{usd(micro(quote.notionalMicro))}</Row>
            {order && (
              <Row label="Margin required">
                {usd(micro(quote.marginMicro))}
                {draft ? <span className="order-review-dim"> · {draft.leverage}x</span> : null}
              </Row>
            )}
            {order && <Row label="Est. liquidation price">{quote.liquidationPrice ? dollars(quote.liquidationPrice) : '--'}</Row>}
            {t.type === 'market' && <Row label="Max slippage">{(t.slippageBps / 100).toFixed(2)}%</Row>}
            {(t.takeProfit || t.stopLoss) && (
              <Row label="Take profit / stop loss">
                {dollars(t.takeProfit)} / {dollars(t.stopLoss)}
                <span className="order-review-dim"> · mark</span>
              </Row>
            )}
          </>
        )}
      </dl>
      <dl className="order-review-rows order-review-fees">
        {fee && (
          <Row label="Est. trading fee">
            {usdc(quote.feeMicro)} USDC
            {quote.feeRateBps != null ? <span className="order-review-dim"> · max {(quote.feeRateBps / 100).toFixed(3)}%</span> : null}
          </Row>
        )}
        <Row label="Network fee">Paid in SOL by your wallet</Row>
        {quote.walletAssertions === true && <Row label="Wallet safety check">up to +0.000002 SOL</Row>}
      </dl>
      {t.action === 'cancelTrigger' && <p className="order-review-note">Both triggers in this group will be cancelled.</p>}
      {!quote.enabled && <p className="order-review-note warn">Order placement is disabled.</p>}
    </section>
  );
}

export function reviewTitle(action: Quote['ticket']['action']) {
  return action === 'close' ? 'Close position' : action === 'cancel' ? 'Cancel order'
    : action === 'cancelTrigger' ? 'Cancel trigger group' : 'Confirm order';
}

/**
 * Centred confirmation over a scrim (a bottom sheet on narrow screens). It opens on click with a loading state; the
 * plane's quote fills it in. Escape or the scrim closes it unless signing is in progress.
 */
export function OrderReviewModal({ quote, draft, busy, canSign, error, onRetry, onSign, onClose }: {
  quote: Quote | null; draft: Draft | undefined; busy: boolean; canSign: boolean; error: string;
  onRetry: () => void; onSign: () => void; onClose: () => void;
}) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [busy, onClose]);
  if (typeof document === 'undefined') return null;
  const action = quote?.ticket.action ?? draft?.action ?? 'order';
  return createPortal(
    <div className="order-modal-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="order-modal" role="dialog" aria-modal="true" aria-labelledby="order-modal-title" aria-busy={!quote && !error}>
        <header className="order-modal-head">
          <h2 id="order-modal-title">{reviewTitle(action)}</h2>
          <button type="button" className="order-modal-close" aria-label="Back to order" disabled={busy} onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </header>
        {quote ? (
          <OrderReview quote={quote} draft={draft} />
        ) : error ? (
          <div className="order-modal-state" role="alert">
            <p>{error}</p>
            <button type="button" className="fl-btn fl-btn--secondary fl-btn--sm" onClick={onRetry}>Try again</button>
          </div>
        ) : (
          <div className="order-modal-state" role="status">
            <div className="order-modal-skeleton" aria-hidden="true">{[0, 1, 2, 3, 4].map((i) => <span key={i} />)}</div>
            <p>Getting a fresh quote from Phoenix…</p>
          </div>
        )}
        <button type="button" className="fl-btn fl-btn--primary fl-btn--block order-modal-sign" disabled={!quote || !canSign || busy}
          onClick={onSign} autoFocus>
          {busy ? 'Working…' : 'Sign with wallet'}
        </button>
        <p className="order-modal-foot">
          {busy ? 'Your wallet opens in a few seconds. Approve there to place the order.' : 'Nothing is placed until you sign in your wallet.'}
        </p>
      </div>
    </div>,
    document.body,
  );
}
