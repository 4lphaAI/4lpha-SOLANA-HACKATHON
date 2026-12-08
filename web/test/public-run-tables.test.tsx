import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { PublicActivity, PublicOrders, orderLabel, runActivity } from '../components/PublicRunTables';
import type { AgentView } from '../lib/agent/types';

// Shapes copied from a live BTC Futures DCA run on 2026-12-07 (public plane view, public Phoenix snapshot and trades).
const open = '5KYGtEpj8qe2YbbbJ74sgFpuMVHD6hgsoy9eaA8gca445NK3qqXDvquPD1MYQLwYLXwvYfYpqbKhvY9MaLyxDT4e';
const add1 = '4xdpyiZkcZk8KReBcW8AXgane2P1d4cbfssL8S1r2S75PeeNjw95w4A1WY6skKjB7kzdR4BDLFhxRhNi3yQTw6kn';
const run = {
  strategyId: 'futures-dca', market: 'BTC', startedAt: '2026-12-07T18:08:57.300Z', stoppedAt: null, range: null, regime: null,
  dca: { roundNo: 1, roundPhase: 'active', phase: 'running', heldReason: null, stopReason: null, side: 'short', addsTotal: 4, addsFilled: 1,
    adds: [{ k: 1, price: '48173', filled: true }, { k: 2, price: '48650', filled: false }, { k: 3, price: '49127', filled: false }, { k: 4, price: '49604', filled: false }],
    basisPrice: '47857.666667', takeProfitPrice: '47283', stopLossPrice: '53600', roundsSettled: 0, settledNetMicro: '0', capitalMicro: '20000000',
    rounds: [{ roundNo: 1, result: 'open', netMicro: null, openedAt: '2026-12-07T18:09:31.209Z', closedAt: null, openSignature: open }] },
} as unknown as Pick<AgentView, 'strategyId' | 'market' | 'startedAt' | 'stoppedAt' | 'dca' | 'range' | 'regime'>;
const orders = [
  { symbol: 'BTC', side: 'sell', price: '48650', size: '0.0002', filled: '0', reduceOnly: false },
  { symbol: 'BTC', side: 'sell', price: '49604', size: '0.0002', filled: '0', reduceOnly: false },
  { symbol: 'BTC', side: 'sell', price: '49127', size: '0.0002', filled: '0', reduceOnly: false },
];
const fills = [
  { symbol: 'BTC', text: '', time: '2026-12-07T18:19:16Z', signature: add1,
    fields: { side: 'sell', size: '0.0002', price: '48173', fee: '0.000482', realizedPnl: '0', liquidity: 'maker', type: 'limit' } },
  { symbol: 'BTC', text: '', time: '2026-12-07T18:09:09Z', signature: open,
    fields: { side: 'sell', size: '0.0004', price: '47699.99999999999', fee: '0.006678', realizedPnl: '0', liquidity: 'taker', type: 'market' } },
  { symbol: 'SOL', text: '', time: '2026-12-07T18:30:00Z', signature: 'other-market', fields: { side: 'buy', size: '1', price: '140' } },
  { symbol: 'BTC', text: '', time: '2026-12-07T17:00:00Z', signature: 'before-run', fields: { side: 'buy', size: '0.001', price: '47000' } },
];
const deployed = { t: '2026-12-08T00:00:00Z', kind: 'deployed', text: 'Deployed: deposited 20 USDC.', signature: '43nTxncP' };

describe('public run tables', () => {
  it('labels and sorts the open orders by the agent plan, with value and distance from mark', () => {
    expect(orderLabel(run, { price: '49127' })).toBe('DCA add 3');
    expect(orderLabel(run, { price: '47283' })).toBe('Take profit');
    expect(orderLabel(run, { price: '51000', reduceOnly: true })).toBe('Reduce only');
    const html = renderToStaticMarkup(<PublicOrders a={run} orders={orders} mark={47868} empty="none" />);
    expect(html.indexOf('49,604')).toBeLessThan(html.indexOf('49,127'));
    expect(html.indexOf('49,127')).toBeLessThan(html.indexOf('48,650'));
    for (const text of ['DCA add 2', 'DCA add 4', '>Sell<', '+1.63%', '$9.73', 'From mark', '0.0002 BTC']) expect(html).toContain(text);
    expect(renderToStaticMarkup(<PublicOrders a={run} orders={orders} mark={null} empty="none" />)).toContain('>--<');
    expect(renderToStaticMarkup(<PublicOrders a={run} orders={[]} mark={null} empty="No open limit orders" />)).toContain('No open limit orders');
  });
  it('merges plane events with the run fills of this market, newest first, with what each fill was for', () => {
    const rows = runActivity(run, [deployed], fills);
    expect(rows.map(r => r.label)).toEqual(['Deployed', 'DCA add 1', 'Round 1 open']);
    const html = renderToStaticMarkup(<PublicActivity a={run} rows={rows} empty="none" />);
    for (const text of ['0.0002 BTC at 48,173', '0.0004 BTC at 47,700', 'Maker', 'Taker', 'Fee $0.000482', 'solscan.io/tx/' + add1]) expect(html).toContain(text);
    expect(html).not.toContain('other-market');
    expect(html).not.toContain('before-run');
  });
  it('shows a fill once when the plane already logged its transaction, and collapses a repeated hold', () => {
    const held = (t: string) => ({ t, kind: 'held', text: 'Waiting for usable venue data or verified fills.', signature: null });
    const hedge = { t: '2026-12-07T18:09:10Z', kind: 'rebalanced', text: 'Verified short fill.', signature: open };
    const rows = runActivity(run, [held('2026-12-08T00:03:00Z'), held('2026-12-08T00:02:00Z'), held('2026-12-08T00:01:00Z'), hedge], fills);
    expect(rows.map(r => r.label)).toEqual(['Held', 'DCA add 1', 'Rebalance']);
    expect(rows[0]).toMatchObject({ type: 'event', repeats: 3, t: '2026-12-08T00:03:00Z' });
    expect(renderToStaticMarkup(<PublicActivity a={run} rows={rows} empty="none" />)).toContain('3 times');
  });
  it('keeps fills after a stopped run out of its activity', () => {
    const stopped = { ...run, stoppedAt: '2026-12-07T18:10:00Z' };
    expect(runActivity(stopped, [], fills).map(r => r.label)).toEqual(['Round 1 open']);
  });
});
