import { describe, expect, it, vi } from 'vitest';
import { collateralFlows, pnlPoints, snapshot } from '../lib/account/phoenix';
import { GET } from '../app/api/account/route';
import { pnlAxisLabels, todayPnl } from '../components/account/AccountContent';

const main = { authority: 'owner', traderKey: 'trader', traderPdaIndex: 0, traderSubaccountIndex: 0, state: 'active',
  riskState: 'healthy', portfolioValue: { value: 3000000, decimals: 6, ui: '3.000000' }, collateralBalance: '2',
  positions: [{ symbol: 'SOL', positionSize: '-2', entryPrice: '71', positionValue: '-140', unrealizedPnl: '2' }] };
const flow = (category: string, amount: number) => ({ category, amount, symbol: 'USDC', timestamp: '2026-12-03T10:00:00Z',
  traderPdaIndex: 0, traderSubaccountIndex: 0 });

describe('Phoenix main account dashboard', () => {
  const day = Date.UTC(2026, 11, 6);
  const point = (time: number, pnl: number) => ({ time, pnl, funding: 0 });
  it("counts the whole first day's PnL even with no midnight sample", () => {
    const series = [point(day + 3600000, -0.02), point(day + 7200000, -0.05)];
    expect(todayPnl(series, day, day + 1800000)).toBe(-0.05);
    expect(todayPnl(series, day, day - 3600000)).toBeNull();
  });
  it('uses the UTC close for existing accounts and ignores stale data', () => {
    const latest = point(day + 60000, 1);
    expect(todayPnl([point(day, 3), latest], day)).toBe(-2);
    expect(todayPnl([point(day - 1000, 1), latest], day)).toBe(0);
    expect(todayPnl([point(day - 3600000, 3), latest], day)).toBeNull();
    expect(todayPnl([point(day - 1000, 1)], day)).toBeNull();
  });
  it('uses UTC times within one day, seconds within a minute and dates across days', () => {
    const labels = (a: number, b: number) => pnlAxisLabels([point(a, 0), point(b, 1)]).map(t => t.text);
    expect(labels(day + 3600000, day + 7200000)).toEqual(['01:00', '02:00']);
    expect(labels(day + 1000, day + 4000)).toEqual(['00:00:01', '00:00:04']);
    expect(labels(day - 60000, day)).toEqual(['Dec 5', 'Dec 6']);
  });
  it('uses display units for equity, and signed size for a short', () => {
    const a = snapshot(main, 'owner', 'trader');
    expect(a.equity).toBe(3);
    expect(a.positions[0]).toMatchObject({ symbol: 'SOL', side: 'short', size: '2', entryPrice: '71', markPrice: '70', unrealizedPnlMicro: '2000000', tp: null, sl: null });
  });
  it('refuses mismatched owners, isolated accounts and missing financial values', () => {
    for (const changes of [{ authority: 'other' }, { traderSubaccountIndex: 1 }, { portfolioValue: null }])
      expect(() => snapshot({ ...main, ...changes }, 'owner', 'trader')).toThrow();
  });
  it('skips closed positions with blank display sizes while preserving equity and open positions', () => {
    const closed = { symbol: 'BTC', positionSize: { value: 0, decimals: 0, ui: '' } };
    const read = (positions: unknown[]) => snapshot({ ...main, positions }, 'owner', 'trader');
    expect(read([closed])).toMatchObject({ positions: [], equity: 3 });
    expect(read([closed, ...main.positions]).positions).toEqual(read(main.positions).positions);
    expect(() => read([{ ...closed, positionSize: { value: 1, decimals: 0, ui: '' } }])).toThrow();
  });
  it('combines realized and open PnL with signed funding and fees, sorted by observation time', () => {
    const point = { timestamp: 1700000000, cumulativePnl: 1, unrealizedPnl: -2, cumulativeFundingPayment: 0.5,
      cumulativeMakerFee: -0.25, cumulativeTakerFee: 0.5 };
    const points = pnlPoints([{ ...point, timestamp: point.timestamp + 60 }, point, point]);
    expect(points).toHaveLength(2);
    expect(points[0]).toEqual({ time: 1700000000000, pnl: -0.75, funding: 0.5 });
    expect(() => pnlPoints([{ ...point, cumulativePnl: null }])).toThrow();
  });
  it('counts deposits and withdrawals across pages and excludes swaps and transfers', async () => {
    const get = vi.fn().mockResolvedValueOnce({ data: [flow('swap', 700), flow('transfer', 900), flow('withdrawal', -1000000)], nextCursor: 'a/b', hasMore: true })
      .mockResolvedValueOnce({ data: [flow('deposit', 3000000)], hasMore: false });
    expect(await collateralFlows('trader', get)).toMatchObject({ deposited: 3, withdrawn: 1 });
    expect(get.mock.calls[1]?.[0]).toContain('nextCursor=a%2Fb');
  });
  it('withholds incomplete totals and unpriced spot deposits', async () => {
    await expect(collateralFlows('trader', async () => ({ data: [], hasMore: true, nextCursor: 'a' }))).rejects.toThrow();
    expect(await collateralFlows('trader', async () => ({ data: [{ ...flow('deposit', 2), symbol: 'SOL' }], hasMore: false })))
      .toMatchObject({ deposited: null, withdrawn: 0 });
  });
  it('rejects malformed addresses and unrelated paths before reaching Phoenix', async () => {
    for (const query of ['owner=invalid&part=history', 'owner=11111111111111111111111111111111&part=send'])
      expect((await GET(new Request('http://localhost/api/account?' + query))).status).toBe(400);
  });
});
