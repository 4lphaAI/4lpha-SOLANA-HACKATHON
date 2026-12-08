import { describe, expect, it } from 'vitest';
import { spotBadge, spotLeg, swapInPrice } from '../lib/agent/carrySpot';
import type { ActivityItem, AgentView } from '../lib/agent/types';

const item = (text: string, t = '2026-12-08T03:00:00Z', kind = 'swapped'): ActivityItem => ({ t, kind, text, signature: 'sig' });
const agent = (over: Partial<AgentView> = {}): AgentView => ({
  agentId: 'a1', owner: 'o1', strategyId: 'neutral-carry', market: 'ETH', state: 'active', stoppedAt: null,
  swap: { phase: 'hedged', owned: '0.01087709', remaining: '0.01087709', unattributed: '0', receiptMismatch: false, hedgeIncompleteSince: null, swapInDeadline: null },
  ...over,
} as unknown as AgentView);

describe('Arbitrage spot leg', () => {
  it('reads the price the swap in paid from the plane text (full precision)', () => {
    const p = swapInPrice([item('Swapped 15.7 USDC for 0.01087709 wETH of spot collateral. The agent now opens the short.')]);
    expect(p).toBeCloseTo(15.7 / 0.01087709, 6);
  });

  it('reads the Demo Mode text too', () => {
    expect(swapInPrice([item('Swapped 7.23 USDC for 0.005 wETH of spot collateral. The agent now opens the short.')])).toBeCloseTo(1446, 6);
  });

  it('ignores a swap back to USDC and other kinds, and takes the newest swap in', () => {
    expect(swapInPrice([item('Swapped 0.01 wETH back to USDC. The agent now closes the short.')])).toBeNull();
    expect(swapInPrice([item('Swapped 10 USDC for 0.01 wETH of spot collateral.', undefined, 'opened')])).toBeNull();
    expect(swapInPrice([
      item('Swapped 10 USDC for 0.01 wETH of spot collateral.', '2026-12-07T00:00:00Z'),
      item('Swapped 12 USDC for 0.01 wETH of spot collateral.', '2026-12-08T00:00:00Z'),
    ])).toBeCloseTo(1200, 6);
  });

  it('sizes the leg from the swap record and needs an entry', () => {
    expect(spotLeg(agent(), 1443.37)).toEqual({ symbol: 'wETH', size: 0.01087709, entry: 1443.37 });
    expect(spotLeg(agent(), null)).toBeNull();
    expect(spotLeg(agent({ swap: null }), 1443)).toBeNull();
    expect(spotLeg(agent({ swap: { ...agent().swap!, remaining: '0' } }), 1443)).toBeNull();
    expect(spotLeg(agent({ state: 'stopped' } as Partial<AgentView>), 1443)).toBeNull();
    expect(spotLeg(agent({ strategyId: 'grid' }), 1443)).toBeNull();
    expect(spotLeg(agent({ strategyId: 'regime', regime: { mode: 'carry' } } as Partial<AgentView>), 1443)).not.toBeNull();
  });

  it('labels the leg and its PnL at the chart price', () => {
    const b = spotBadge({ symbol: 'wETH', size: 0.01, entry: 1440 }, 1450);
    expect(b.label).toBe('Spot 0.01 wETH @ $1,440.00');
    expect(b.pnl).toBeCloseTo(0.1, 9);
    expect(b.pnlText).toBe('PnL +$0.10');
    expect(spotBadge({ symbol: 'wETH', size: 0.01, entry: 1440 }, 1430).pnlText).toBe('PnL -$0.10');
    expect(spotBadge({ symbol: 'wETH', size: 0.01, entry: 1440 }, null).pnlText).toBe('PnL --');
  });
});
