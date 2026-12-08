import { describe, expect, it } from 'vitest';
import { priceStep, snapPrice, snapTriggers } from '../lib/manual/tick';

// Phoenix market records on 2026-12-08: BTC tickSize 100 / 4 lot decimals ($1), SOL 100 / 2 ($0.01),
// ETH 100 / 3 ($0.1), HYPE 10 / 2 ($0.001).
const BTC = priceStep(100, 4)!, SOL = priceStep(100, 2)!, ETH = priceStep(100, 3)!, HYPE = priceStep(10, 2)!;

describe('trigger prices on the Phoenix price step', () => {
  it('derives the step the plane checks (tickSize x 10^decimals x 1e6, in 1e-12 USD)', () => {
    expect(BTC).toBe(1_000_000_000_000n);
    expect(SOL).toBe(10_000_000_000n);
    expect(ETH).toBe(100_000_000_000n);
    expect(HYPE).toBe(1_000_000_000n);
    expect(priceStep(null, 4)).toBeNull();
    expect(priceStep(100, null)).toBeNull();
    expect(priceStep(0, 4)).toBeNull();
    expect(priceStep(1.5, 4)).toBeNull();
  });

  it('rounds up or down onto the step and keeps values already on it', () => {
    expect(snapPrice('42827.40', BTC, 'up')).toBe('42828');
    expect(snapPrice('42827.40', BTC, 'down')).toBe('42827');
    expect(snapPrice('42827', BTC, 'up')).toBe('42827');
    expect(snapPrice('59.123', SOL, 'down')).toBe('59.12');
    expect(snapPrice('1444.75', ETH, 'up')).toBe('1444.8');
    expect(snapPrice('53.12345', HYPE, 'down')).toBe('53.123');
    expect(snapPrice('59.10', SOL, 'up')).toBe('59.10');
  });

  it('passes unreadable values through for the plane to refuse', () => {
    expect(snapPrice('abc', BTC, 'up')).toBe('abc');
    expect(snapPrice('-5', BTC, 'up')).toBe('-5');
    expect(snapPrice('0.4', BTC, 'down')).toBe('0.4');
  });

  it('moves stop and take profit toward the entry for both sides', () => {
    const long = snapTriggers({ side: 'buy' as const, stopLoss: '42827.40', takeProfit: '52345.6' }, BTC);
    expect(long).toEqual({ side: 'buy', stopLoss: '42828', takeProfit: '52345' });
    const short = snapTriggers({ side: 'sell' as const, stopLoss: '52345.6', takeProfit: '42827.40' }, BTC);
    expect(short).toEqual({ side: 'sell', stopLoss: '52345', takeProfit: '42828' });
  });

  it('leaves the draft alone without a step, without triggers, or when already on the step', () => {
    const d = { side: 'buy' as const, stopLoss: '42827.40', takeProfit: null };
    expect(snapTriggers(d, null)).toBe(d);
    const none = { side: 'buy' as const, stopLoss: null, takeProfit: null };
    expect(snapTriggers(none, BTC)).toBe(none);
    const on = { side: 'sell' as const, stopLoss: '50000', takeProfit: '45000' };
    expect(snapTriggers(on, BTC)).toBe(on);
  });
});
