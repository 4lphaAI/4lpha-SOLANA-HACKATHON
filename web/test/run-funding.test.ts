import { describe, expect, it } from 'vitest';
import { fundingTime, pastRunStart, runFunding, type FundingRow } from '../lib/agent/runFunding';

const row = (symbol: string, time: string | number, payment: string): FundingRow =>
  ({ symbol, text: '', time, signature: null, fields: { side: 'short', size: '0.23', payment, ratePct: '0.0012' } });

describe('agent run funding', () => {
  it('reads ISO, millisecond and second timestamps', () => {
    expect(fundingTime('2026-12-08T01:00:00Z')).toBe(Date.parse('2026-12-08T01:00:00Z'));
    expect(fundingTime(1_765_000_000_000)).toBe(1_765_000_000_000);
    expect(fundingTime(1_765_000_000)).toBe(1_765_000_000_000);
    expect(fundingTime(null)).toBeNaN();
  });

  it('keeps the run market inside its window, newest first, and sums received and paid', () => {
    const page = { nextCursor: null, items: [
      row('SOL-PERP', '2026-12-08T03:00:00Z', '0.0021'),
      row('BTC-PERP', '2026-12-08T03:00:00Z', '5'),
      row('SOL', '2026-12-08T02:00:00Z', '-0.0005'),
      row('SOL-PERP', '2026-12-08T04:00:00Z', '0.0010'),
      row('SOL-PERP', '2026-12-07T09:00:00Z', '9'),
    ] };
    const out = runFunding([page, page], { market: 'SOL', startedAt: '2026-12-08T00:00:00Z', stoppedAt: null }, true);
    expect(out.rows.map(r => r.fields?.payment)).toEqual(['0.0010', '0.0021', '-0.0005']);
    expect(out.received).toBeCloseTo(0.0031, 10);
    expect(out.paid).toBeCloseTo(-0.0005, 10);
    expect(out.total).toBeCloseTo(0.0026, 10);
    expect(out.complete).toBe(true);
  });

  it('drops payments after a stopped run ends', () => {
    const page = { nextCursor: null, items: [row('HYPE-PERP', '2026-12-08T05:00:00Z', '1'), row('HYPE-PERP', '2026-12-08T02:00:00Z', '2')] };
    const out = runFunding([page], { market: 'HYPE', startedAt: '2026-12-08T00:00:00Z', stoppedAt: '2026-12-08T03:00:00Z' }, true);
    expect(out.total).toBe(2);
  });

  it('stops walking pages once a page reaches before the start', () => {
    const page = { nextCursor: 'x', items: [row('SOL-PERP', '2026-12-08T01:00:00Z', '1')] };
    expect(pastRunStart(page, '2026-12-08T00:00:00Z')).toBe(false);
    expect(pastRunStart(page, '2026-12-08T02:00:00Z')).toBe(true);
    expect(pastRunStart(page, null)).toBe(false);
  });
});
