import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { OrderReview, reviewTitle } from '../components/manual/OrderReview';
import type { Draft, Quote } from '../lib/manual/client';

const quote = {
  ticket: { action: 'order', symbol: 'SOL', side: 'buy', type: 'market', size: '0.02', price: '60.3', stopLoss: null,
    takeProfit: null, slippageBps: 50, postOnly: false, id: null },
  fillPrice: '60.02', notionalMicro: '1200400', feeMicro: '423', marginMicro: '1291969', liquidationPrice: '18.5',
  feeRateBps: 3.5, enabled: true, expires: 0, proof: '', trigger: null, walletAssertions: true,
} as Quote;
const draft = { leverage: 1 } as Draft;

export const sample = { quote, draft };
describe('order review card', () => {
  it('summarises a market long like a confirmation, with the plane figures', () => {
    const html = renderToStaticMarkup(<OrderReview quote={quote} draft={draft} />);
    for (const text of ['Long', '0.02 SOL', '$60.02', 'Market', 'Worst price', '$60.30', '$1.20', '$1.29', '1x',
      '$18.50', '0.50%', '0.000423 USDC', 'max 0.035%', 'Paid in SOL by your wallet', 'up to +0.000002 SOL'])
      expect(html).toContain(text);
  });
  it('labels a close and a trigger-group cancel without order-only rows', () => {
    const close = renderToStaticMarkup(<OrderReview quote={{ ...quote, ticket: { ...quote.ticket, action: 'close', side: 'sell' } }} draft={draft} />);
    expect(close).toContain('Close');
    expect(close).toContain('Reduce only');
    expect(close).not.toContain('Margin required');
    const group = renderToStaticMarkup(<OrderReview quote={{ ...quote, trigger: { above: '65', below: '55' },
      ticket: { ...quote.ticket, action: 'cancelTrigger', id: '2', size: '0', type: 'limit' } }} draft={draft} />);
    expect(group).toContain('Trigger group 2');
    expect(group).toContain('$65.00');
    expect(group).toContain('Both triggers in this group will be cancelled.');
  });
  it('titles the popup by action', () => {
    expect(reviewTitle('order')).toBe('Confirm order');
    expect(reviewTitle('close')).toBe('Close position');
    expect(reviewTitle('cancelTrigger')).toBe('Cancel trigger group');
  });
});
