import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { OrdersTable, PositionsTable, price, usd } from '../components/manual/AccountTables';
import type { Account } from '../lib/manual/client';

const account: Account = {
  owner: 'acmKWssXsrrnWFvGeUZ6xEK4GCx4QBmBTNipEoRPTrV', registered: true, manualLocked: false,
  equityMicro: '4980000', availableMicro: '4700000',
  positions: [{ symbol: 'SOL', side: 'long', size: '0.1', entryPrice: '59.73', markPrice: '59.79',
    liquidationPrice: '9.94', unrealizedPnlMicro: '6000', leverage: '1.2' }],
  orders: [{ symbol: 'BTC', side: 'buy', orderId: '42', price: '44000', size: '0.0001', filled: '0', reduceOnly: false }],
  triggers: [{ symbol: 'SOL', kind: 'stop_loss', triggerPrice: '55', triggerId: '1', size: null }],
};

describe('account tables', () => {
  it('uses the public position route for a shared account and the manual route for its owner', () => {
    const viewer = renderToStaticMarkup(<PositionsTable account={account} publicOwner={account.owner} linkToManual />);
    expect(viewer).toContain('/trade/positions/' + account.owner + '/SOL');
    expect(viewer).not.toContain('/manual');
    expect(renderToStaticMarkup(<PositionsTable account={account} linkToManual />)).toContain('/trade/sol/manual');
  });
  it('shows a position with value, prices, PnL, leverage and its stop', () => {
    const html = renderToStaticMarkup(<PositionsTable account={account} blocked={false} onClose={() => {}} />);
    for (const text of ['SOL', 'Long', '1.2x', '0.1 SOL', '$5.98', '59.73', '59.79', '9.94', '+$0.006', 'SL 55.00', 'TP --', 'Close'])
      expect(html).toContain(text);
    expect(html).toContain('aria-label="Share SOL Long position PnL"');
  });
  it('offers the share card only for a position with a known percentage, including zero', () => {
    const positions = [ { ...account.positions[0], symbol: 'BTC', unrealizedPnlMicro: null },
      { ...account.positions[0], symbol: 'ETH', side: 'short', unrealizedPnlMicro: '0' } ];
    const html = renderToStaticMarkup(<PositionsTable account={{ positions, triggers: [] }} />);
    expect(html).not.toContain('Share BTC');
    expect(html).toContain('Share ETH Short position PnL');
  });
  it('shows open orders and triggers, and an empty state', () => {
    const html = renderToStaticMarkup(
      <OrdersTable account={account} conditions={[]} blocked={false} onCancel={() => {}} onCancelGroup={() => {}} />,
    );
    for (const text of ['BTC', 'Buy', '44,000', 'Stop loss', 'Cancel']) expect(html).toContain(text);
    const empty = renderToStaticMarkup(
      <PositionsTable account={{ ...account, positions: [] }} blocked={false} onClose={() => {}} />,
    );
    expect(empty).toContain('No open positions.');
  });
  it('formats prices and signed dollars for display', () => {
    expect(price('45058')).toBe('45,058');
    expect(usd(-0.25, true)).toBe('-$0.25');
    expect(usd(Number.NaN)).toBe('--');
  });
});
