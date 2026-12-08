import { describe, expect, it } from 'vitest';
import { chartPosition } from '../components/market/positionLabel';
import type { Snapshot } from '../lib/account/phoenix';

const eth: Snapshot['positions'][number] = { symbol: 'ETH', side: 'short', size: '0.006', entryPrice: '1469.70',
  markPrice: '1467.30', unrealizedPnlMicro: '14400', liquidationPrice: '7139', leverage: '0.8', tp: null, sl: null };
describe('open position annotation', () => {
  it('shows the short entry and signed unrealized PnL for the displayed market', () => {
    expect(chartPosition([eth], 'eth-perp')).toMatchObject({ side: 'Short', entry: 1469.7,
      label: 'Short 0.006 ETH @ $1,469.70', pnlText: 'PnL +$0.01' });
  });
  it('keeps a losing long and a sub-cent loss visible', () => {
    expect(chartPosition([{ ...eth, side: 'long', unrealizedPnlMicro: '-1640' }], 'ETH'))
      .toMatchObject({ side: 'Long', pnlText: 'PnL -$0.00164' });
  });
  it('omits closed positions, invalid entries and other markets', () => {
    expect(chartPosition([eth], 'SOL')).toBeNull();
    for (const changes of [{ size: '0' }, { entryPrice: '' }, { side: 'unknown' }])
      expect(chartPosition([{ ...eth, ...changes }], 'ETH')).toBeNull();
  });
});
