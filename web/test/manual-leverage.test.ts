import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { OrderFields } from '../components/manual/OrderFields';
import type { Draft } from '../lib/manual/client';

it('shows the leveraged position target for the entered margin even with zero available balance', () => {
  const form: Draft = { symbol: 'BTC', action: 'order', side: 'buy', type: 'market', margin: '100',
    leverage: 1, slippageBps: 50, takeProfit: null, stopLoss: null, limitPrice: null, id: null, postOnly: false };
  for (const leverage of [1, 5, 40]) {
    const markup = renderToStaticMarkup(createElement(OrderFields, {
      form: { ...form, leverage }, edit: () => {}, disabled: false, maxLeverage: 40, available: '0.00',
      availableMicro: '0', feeRate: 3.5, mark: 43912,
    }));
    expect(markup).toContain('Position target ' + (100 * leverage) + '.00 USDC');
    expect(markup).toContain('value="100"');
  }
});
