// The Grid screen's review popup, agents table and chart fill marks (display only).
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { AgentsTable, accountBook, agentCardPrices, bookFor, liquidationBySide, pnlOf, span } from '../lib/agent/AgentsTable';
import { GridHireReview, OwnerOpReview, reviewNotes } from '../lib/agent/ReviewModal';
import { fillMarkers } from '../components/market/PerpChart';
import { fillMarks } from '../components/design/GridChart';
import type { AgentView, GridValidation, PreparedOperation } from '../lib/agent/types';

const v = {
  ok: true, errors: [],
  normalized: { strategyId: 'grid', market: 'HYPE', preset: null, range: { lowerPrice: '60.000', upperPrice: '68.220', gridCount: 15 },
    stops: { lowerPrice: '59.000', upperPrice: '69.000' }, params: { leverage: 1 }, amountMicro: '10000000' },
  summary: [], permissions: [], minimums: { amountMicro: '10000000' },
  warnings: [
    'If the price runs through the range to a stop, the loss is about 0.22 USDC (2.18% of the amount), excluding funding. A fast move can make it larger.',
    "In the backtest's fast-move case the worst 30-day window lost 3.50%.",
    'In the backtest this grid stopped out in 100.00% of 30-day windows on HYPE.',
    'The price sits high in this range: the grid starts with more buy orders, so it leans long as the price falls.',
  ],
  estimate: {
    markPrice: '62.87', lowerPrice: '60.000', upperPrice: '68.220', stepPrice: '0.548', stepBps: '87', stopLowerPrice: '59.000', stopUpperPrice: '69.000',
    buyOrders: 9, sellOrders: 6, qtyPerOrder: '0.01', maxLongQty: '0.09', maxShortQty: '0.06', worstLossAtStopMicro: '218404', worstLossAtStopShare: '0.0218',
    distribution: { market: 'HYPE', leverage: 1, period: { from: '2025-05-30', to: '2026-12-03' }, horizonDays: 30, windows: 75, positiveShare: '0.24',
      median: '-0.0078', p10: '-0.0183', worst: '-0.0225', best: '0.01', stoppedShare: '1', liquidations: 0,
      stress: { median: '-0.01', p10: '-0.02', worst: '-0.035', positiveShare: '0.2' } },
    asOf: '2026-12-06T13:00:00Z',
  },
} as unknown as Extract<GridValidation, { ok: true }>;

const prepared = {
  operationId: 'op_1', kind: 'deploy', agentId: 'ag_1', account: { portfolioIndex: 0, subaccountIndex: 0 },
  agentKey: '5rTvvzG1HrcZtaCA796pvBXrBNAf74qYFDSQUxyRn6ZT',
  permissions: [
    { kind: 'allow', text: 'Place, cancel and close orders on the HYPE perpetual on Phoenix from your main Phoenix account.' },
    { kind: 'deny', text: 'Withdraw funds from your Phoenix account. Only your wallet can.' },
    { kind: 'info', text: 'You can revoke this at any time, on-chain, from your wallet.' },
  ],
  transactions: [{ id: 'start-1', base64: '', summary: ['Uses 10 USDC already in your main Phoenix account. Nothing is deposited.'] }],
  expected: { depositMicro: '0', withdrawMicro: '10000000', programs: [], instructions: {}, feePayer: '', signers: [], messageBase64: '' },
  expiresAt: '2026-12-06T23:00:00Z',
} as unknown as PreparedOperation;

const agent = {
  agentId: 'ag_1', owner: 'owner', agentKey: '5rTvvzG1HrcZtaCA796pvBXrBNAf74qYFDSQUxyRn6ZT', state: 'running', heldReason: null,
  strategyId: 'grid', market: 'HYPE', preset: null, params: {}, startedAt: '2026-12-06T13:15:40Z', depositedMicro: '10000000',
  equityMicro: '10012345', positions: [], asOf: '',
} as unknown as AgentView;

// 9 buys from 60 up, 6 sells from 63.288 up, 0.01 HYPE each, 10 USDC equity, no position.
const book = accountBook({
  equityMicro: '10000000', positions: [],
  orders: Array.from({ length: 15 }, (_, i) => ({ symbol: 'HYPE', side: i < 9 ? 'buy' : 'sell',
    price: String(i < 9 ? 60 + i * 0.548 : 63.288 + (i - 9) * 0.548), size: '0.01', filled: '0' })),
});

describe('Grid start review', () => {
  it('shows the plane plan, its outcome distribution as history, and the key permissions', () => {
    const html = renderToStaticMarkup(<GridHireReview v={v} prepared={prepared} />);
    for (const text of ['HYPE-PERP', '10.00 USDC', '60.000 - 68.220', '9 buys / 6 sells', '0.01 HYPE', '59.000 / 69.000', '0.22 USDC',
      'Nothing, uses your Phoenix USDC', 'Backtest, 30-day windows', '24.00%', '-0.78%', '-1.83%', '100.00%', '-3.50%',
      'History, not an expected return.', 'leans long', 'Can: Place, cancel', 'Cannot: Withdraw', '5rTv…n6ZT', 'Transaction details'])
      expect(html).toContain(text);
    expect(html).not.toContain('If the price runs through the range');
  });
  it('keeps only the notes that are not already a row or a cell', () => {
    expect(reviewNotes(v.warnings)).toEqual([v.warnings[3]]);
  });
  it('summarises a withdrawal', () => {
    const html = renderToStaticMarkup(<OwnerOpReview agent={agent} prepared={{ ...prepared, kind: 'withdraw' }} />);
    for (const text of ['Withdraw', 'To your wallet', '10.00 USDC', 'Back to your wallet']) expect(html).toContain(text);
  });
});

describe('agents table', () => {
  it('shares the matching perp prices and never borrows live prices for a stopped run', () => {
    const live = accountBook({ orders: [], positions: [
      { symbol: 'BTC', size: '1', side: 'long', entryPrice: '100000', markPrice: '99000' },
      { symbol: 'HYPE-PERP', size: '3', side: 'short', entryPrice: '62.64', markPrice: '62.483' },
    ] });
    expect(agentCardPrices(agent, live)).toEqual({ entry: '$62.64', mark: '$62.483', side: 'Short' });
    expect(agentCardPrices({ ...agent, state: 'stopped' }, live, 68)).toMatchObject({ entry: '--', mark: '--' });
    expect(agentCardPrices({ ...agent, heldReason: 'foreign_positions' }, live, 62.49)).toMatchObject({ entry: '--', mark: '$62.49' });
  });
  it('keeps the details toggle and omits owner actions in a shared account', () => {
    const html = renderToStaticMarkup(<AgentsTable owner={null} book={book} rows={[agent]} activity={{}}
      actionsFor={() => ['pause', 'stop', 'revoke', 'withdraw']} disabled renderDetails={() => null}/>);
    expect(html).toContain('aria-label="Agent details"');
    expect(html).toContain('aria-label="Share HYPE Grid agent PnL"');
    expect(html.match(/<button\b/g)).toHaveLength(2);
    expect(html).toContain('<th>Details</th>');
  });
  it('shows equity with PnL and the liquidation estimate on both sides', () => {
    const html = renderToStaticMarkup(
      <AgentsTable owner={null} book={book} rows={[agent]} activity={{}} now={Date.parse('2026-12-06T14:30:00Z')}
        actionsFor={() => ['pause', 'stop', 'revoke']} disabled={false} onAct={() => {}} />);
    for (const text of ['HYPE-PERP', 'Key 5rTv…n6ZT', '10.00 USDC', '10.01 USDC', '+0.01 USDC', 'Est. liq.',
      'None', 'Running', '1h 14m', 'Waiting for the first orders', 'Pause', 'Stop', 'Revoke'])
      expect(html).toContain(text);
  });
  it('treats under half a cent as flat and signs the rest', () => {
    expect(pnlOf({ depositedMicro: '10000000', equityMicro: '9999000' })).toEqual({ text: '0.00 USDC', pct: '0.00%', tone: 'flat' });
    expect(pnlOf({ depositedMicro: '10000000', equityMicro: '9870000' })?.tone).toBe('down');
    expect(pnlOf({ depositedMicro: '10000000', equityMicro: '10012345' })?.text).toBe('+0.01 USDC');
    expect(pnlOf({ depositedMicro: '10000000', equityMicro: null })).toBeNull();
  });
  it('estimates the long side as none and the short side far above the range at 1x', () => {
    const liq = liquidationBySide(book, 'HYPE', 10)!;
    expect(liq.long).toBeNull();
    // (10 + sum of sells) / (0.06 x 1.05)
    const sells = Array.from({ length: 6 }, (_, i) => (63.288 + i * 0.548) * 0.01).reduce((a, b) => a + b, 0);
    expect(liq.short).toBeCloseTo((10 + sells) / (0.06 * 1.05), 6);
    expect(bookFor(book, 'HYPE-PERP')).toMatchObject({ orders: 15, buys: 9, sells: 6, position: null });
    expect(liquidationBySide({ ...book, equityMicro: null }, 'HYPE', 10)).toBeNull();
  });
  it('counts an existing position on its side', () => {
    const levered = accountBook({ equityMicro: '1000000', positions: [{ symbol: 'HYPE', side: 'long', size: '0.5', markPrice: '60' }], orders: [] });
    const liq = liquidationBySide(levered, 'HYPE', 10)!;
    // 1 + 0.5 (p - 60) = 0.5 p 0.05  ->  p = 29 / 0.475
    expect(liq.long).toBeCloseTo(29 / 0.475, 6);
    expect(liq.short).toBeNull();
  });
  it('formats run times', () => {
    expect(span(40_000)).toBe('40s');
    expect(span(12 * 60_000)).toBe('12m');
    expect(span((2 * 60 + 15) * 60_000)).toBe('2h 15m');
    expect(span((3 * 24 + 4) * 3_600_000)).toBe('3d 4h');
  });
});

describe('chart fill marks', () => {
  it('reads the plane fills of one market in seconds, ms or ISO time', () => {
    const marks = fillMarks([
      { symbol: 'HYPE', time: 1_796_560_000, fields: { side: 'Buy', price: '62.74' } },
      { symbol: 'HYPE', time: 1_796_560_100_000, fields: { side: 'short', price: '63.288' } },
      { symbol: 'HYPE', time: '2026-12-06T13:30:00Z', fields: { side: 'sell', price: '63.8' } },
      { symbol: 'SOL', time: 1_796_560_000, fields: { side: 'buy', price: '60' } },
      { symbol: 'HYPE', time: null, fields: { side: 'buy', price: '60' } },
    ], 'HYPE');
    expect(marks).toEqual([
      { time: 1_796_560_000, side: 'buy', price: 62.74 },
      { time: 1_796_560_100, side: 'sell', price: 63.288 },
      { time: Date.parse('2026-12-06T13:30:00Z') / 1000, side: 'sell', price: 63.8 },
    ]);
  });
  it('puts each fill on the bar that holds it, one marker per bar and side', () => {
    const bars = [0, 900, 1800].map((t) => ({ time: 1_000_000 + t, open: 1, high: 1, low: 1, close: 1, volume: 0 }));
    const markers = fillMarkers(bars, [
      { time: 999_000, side: 'buy', price: 60 },
      { time: 1_000_950, side: 'buy', price: 60 },
      { time: 1_001_000, side: 'buy', price: 62 },
      { time: 1_001_000, side: 'sell', price: 63 },
      { time: 1_005_000, side: 'sell', price: 64 },
    ], 'green', 'red');
    expect(markers).toEqual([
      { time: 1_000_900, position: 'atPriceBottom', price: 61, shape: 'arrowUp', color: 'green', text: 'B', size: 1 },
      { time: 1_000_900, position: 'atPriceTop', price: 63, shape: 'arrowDown', color: 'red', text: 'S', size: 1 },
      { time: 1_001_800, position: 'atPriceTop', price: 64, shape: 'arrowDown', color: 'red', text: 'S', size: 1 },
    ]);
  });
});

describe('open orders tab', () => {
  it('lists sells high to low, then buys, then the stop trigger, for one market', async () => {
    const { OpenOrdersTable, openOrderRows } = await import('../components/design/GridOrders');
    const withStop = accountBook({
      equityMicro: '10000000', positions: [],
      orders: [
        { symbol: 'HYPE', side: 'buy', price: '62.192', size: '0.01', filled: '0', orderId: '1' },
        { symbol: 'HYPE', side: 'sell', price: '63.836', size: '0.01', filled: '0.005', orderId: '2' },
        { symbol: 'SOL', side: 'buy', price: '60', size: '0.1', filled: '0', orderId: '3' },
      ],
      triggers: [{ symbol: 'HYPE', kind: 'stop_loss', triggerPrice: '59', size: null, triggerId: 't1' }],
    });
    const rows = openOrderRows(withStop, 'HYPE');
    expect(rows.orders.map((o) => o.price)).toEqual(['63.836', '62.192']);
    expect(rows.triggers).toHaveLength(1);
    expect(openOrderRows(withStop, null).orders).toHaveLength(3);
    const html = renderToStaticMarkup(<OpenOrdersTable book={withStop} market="HYPE" />);
    for (const text of ['Short', 'Long', '0.01 HYPE', '63.836', '$0.64', '50%', 'Stop loss · Mark trigger', 'Position', '59.00'])
      expect(html).toContain(text);
    expect(html).not.toContain('SOL');
    expect(renderToStaticMarkup(<OpenOrdersTable book={null} market="HYPE" signedOut />)).toContain('Connect and sign in');
  });
});
