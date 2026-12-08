// Futures DCA in the web app: the draft builder (code parses every number), the plane-driven helpers, the review popup
// body, and the agents table row (status line, one liquidation value). Display only; the plane is the authority.
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  addsThatFit, bpsFromPct, dcaDraft, dcaFormHint, dcaLevels, dcaRoundLines, dcaStatusLine, DCA_DEFAULT, findShape, namedShapeOf, shapeForm, shapeFrom, type DcaForm,
} from '../lib/agent/dca';
import { dcaMinimum, dcaPlaneRows } from '../lib/agent/DcaAgent';
import { AgentsTable, DcaRounds, accountBook } from '../lib/agent/AgentsTable';
import { DcaHireReview } from '../lib/agent/ReviewModal';
import type { AgentView, DcaStatus, DcaValidation, PreparedOperation } from '../lib/agent/types';

const balanced = findShape('balanced')!;
const form = (over: Partial<DcaForm> = {}): DcaForm => ({ market: 'SOL', side: 'long', leverage: 2, amount: '20', ...shapeForm(balanced), ...over });

describe('Futures DCA draft', () => {
  it('opens at Balanced 2x with 20 USDC (operator default)', () => {
    expect(DCA_DEFAULT).toEqual({ shape: 'balanced', leverage: 2, amount: '20' });
    expect(shapeForm(balanced)).toEqual({ step: '1', stepScale: '1.00', adds: '8', baseWeight: '30', addWeight: '15', takeProfit: '1.2', stopLoss: '12' });
  });
  it('sends a named shape by its id and anything else as custom with every integer field', () => {
    expect(dcaDraft(form())).toEqual({ strategyId: 'futures-dca', market: 'SOL', side: 'long', shape: 'balanced', params: { leverage: 2 }, amountMicro: '20000000' });
    expect(dcaDraft(form({ adds: '5', side: 'short' }))).toEqual({ strategyId: 'futures-dca', market: 'SOL', side: 'short', shape: 'custom',
      params: { leverage: 2, stepBps: 100, stepScalePct: 100, adds: 5, baseWeight: 30, addWeight: 15, takeProfitBps: 120, stopLossBps: 1200 }, amountMicro: '20000000' });
    expect(dcaDraft(form({ step: '1.25', stepScale: '1.2' }))?.params).toMatchObject({ stepBps: 125, stepScalePct: 120 });
  });
  it('parses only the user text: no exponent, no third decimal, no fractional adds, leverage 1 to 3', () => {
    expect(bpsFromPct('1.5')).toBe(150);
    expect(bpsFromPct('0.75')).toBe(75);
    for (const bad of ['1e2', '1.255', '-1', '', ' ', '1,5']) expect(bpsFromPct(bad)).toBeNull();
    expect(dcaDraft(form({ adds: '2.5' }))).toBeNull();
    expect(dcaDraft(form({ leverage: 5 }))).toBeNull();
    expect(dcaDraft(form({ amount: '0' }))).toBeNull();
    expect(dcaDraft(form({ amount: '20.1234567' }))).toBeNull();
  });
  it('recognises a named shape from its fields only when every field matches', () => {
    const s = shapeFrom(form());
    expect('bad' in s ? null : namedShapeOf(s)?.id).toBe('balanced');
    const t = shapeFrom(form({ takeProfit: '1.3' }));
    expect('bad' in t ? null : namedShapeOf(t)).toBeNull();
  });
  it('guides one field at a time with the plane bounds', () => {
    expect(dcaFormHint(form())).toBeNull();
    expect(dcaFormHint(form({ step: '0.4' }))).toEqual({ field: 'step', text: 'Step: 0.5% to 5%, at most two decimals' });
    expect(dcaFormHint(form({ adds: '11' }))?.field).toBe('adds');
    expect(dcaFormHint(form({ stepScale: '1.6' }))?.field).toBe('stepScale');
    expect(dcaFormHint(form({ stopLoss: '2' }))?.field).toBe('stopLoss');
    expect(dcaFormHint(form({ takeProfit: 'x' }))?.field).toBe('takeProfit');
  });
});

describe('plane answers', () => {
  it('reads the adds that fit from the plane refusal, and the minimum amount', () => {
    const refused = { ok: false, errors: [
      { field: 'amountMicro', rule: 'too_small_for_orders', message: 'Every order must be at least one Phoenix lot and 5 USDC.', nearestValid: '27000000' },
      { field: 'params.adds', rule: 'too_many_for_amount', message: 'At 20 USDC, up to 5 adds of this shape fit.', nearestValid: '5' },
    ] } as DcaValidation;
    expect(addsThatFit(refused)).toBe(5);
    expect(dcaMinimum(refused)).toBe('27000000');
    expect(addsThatFit({ ok: false, errors: [] } as DcaValidation)).toBeNull();
    expect(addsThatFit(null)).toBeNull();
  });
});

const v = {
  ok: true, errors: [],
  normalized: { strategyId: 'futures-dca', market: 'SOL', side: 'long', shape: 'custom', amountMicro: '20000000',
    params: { leverage: 2, stepBps: 100, stepScalePct: 100, adds: 5, baseWeight: 30, addWeight: 15, takeProfitBps: 120, stopLossBps: 1200 } },
  summary: [], minimums: { amountMicro: '20000000', researchMinOrderMarginMicro: '2857142' },
  permissions: [{ kind: 'deny', text: 'Swap your collateral. Swaps stay off for a Futures DCA account.' }],
  warnings: [
    'If the price runs through every add to the stop, the loss is about 5.10 USDC (25.50 % of the amount), fees included, excluding funding. A fast move can make it larger.',
    'In the backtest the median 30-day result of exactly this setting was -1.20 %: it lost money in a typical month.',
    "At this amount the smallest order margin in the research replay is about 2.85 USDC, below Codex's 5 USDC research threshold.",
  ],
  disclosures: ['History, not an expected return: 30-day windows started weekly on Binance USDT-M hourly prices with Hyperliquid funding.'],
  estimate: {
    markPrice: '60.54', baseLimitPrice: '61.14', base: { k: 0, price: '60.54', qty: '0.18', lots: '18', notionalMicro: '10897200' },
    adds: ['59.94', '59.33', '58.72', '58.12', '57.51'].map((price, i) => ({ k: i + 1, price, qty: '0.09', lots: '9', notionalMicro: '5400000' })),
    provisionalBracket: { takeProfitPrice: '61.88', stopLossPrice: '53.81' }, worstLossMicro: '5100000', worstLossShare: '0.255', equityFloorMicro: '12350000',
    baseMarginMicro: '5714285', addMarginMicro: '2857142', allFilled: { averagePrice: '59.12', takeProfitPrice: '59.83', stopLossPrice: '52.03' },
    distribution: {
      base: { windows: 140, omitted: 3, from: '2023-07-07', to: '2026-11-27', meanReturn: 0.002, median: -0.012, p10: -0.21, worst: -0.31, best: 0.18, positiveShare: 0.46, stoppedShare: 0.31, riskEvents: 0, minOrderShare: 0.14 },
      stress: { windows: 140, omitted: 3, from: '2023-07-07', to: '2026-11-27', meanReturn: -0.01, median: -0.02, p10: -0.24, worst: -0.36, best: 0.15, positiveShare: 0.4, stoppedShare: 0.33, riskEvents: 0, minOrderShare: 0.14 },
    },
    asOf: '2026-12-06T13:00:00Z',
  },
} as unknown as Extract<DcaValidation, { ok: true }>;

const prepared = {
  operationId: 'op_1', kind: 'deploy', agentId: 'ag_1', account: { portfolioIndex: 0, subaccountIndex: 0 },
  agentKey: '5rTvvzG1HrcZtaCA796pvBXrBNAf74qYFDSQUxyRn6ZT', permissions: v.permissions,
  transactions: [{ id: 'start-1', base64: '', summary: ['Deposits 20 USDC.'] }],
  expected: { depositMicro: '20000000', programs: [], instructions: {}, feePayer: '', signers: [], messageBase64: '' },
  expiresAt: '2026-12-06T23:00:00Z',
} as unknown as PreparedOperation;

describe('Futures DCA start review', () => {
  it('shows the head, the plane plan in short rows and the fees; no backtest, notes, permissions, ladder, all-filled or worst-loss rows', () => {
    const html = renderToStaticMarkup(<DcaHireReview v={v} prepared={prepared} />);
    for (const text of ['Futures DCA · Long', 'SOL-PERP', '20.00 USDC', '2x', 'Custom', '5 adds, base 30 : add 15', '0.18 SOL',
      '5.71 USDC margin', '1.2% from the average entry', '12% from the average entry', 'ends the agent', 'Taker 0.035% · maker 0.005%'])
      expect(html).toContain(text);
    // Operator, 2026-12-07: the start popup keeps the plan and the fees only
    for (const gone of ['Add ladder', 'If every add fills', 'Worst loss at stop', 'Backtest of this setting', 'Made money', 'History, not an expected return',
      'What the backtest leaves out', 'research threshold', 'Cannot: Swap your collateral', 'limit 61.14', 'at market'])
      expect(html).not.toContain(gone);
    expect(html).not.toContain(String.fromCharCode(0x2014));
  });
  it('builds the estimate rows from the plane plan; the review keeps the add prices, average and worst loss', () => {
    const rows = dcaPlaneRows(v);
    expect(rows.map(([k]) => k)).toEqual(['Base order', 'Add orders', 'Stop if all fill']);
    const byLabel = Object.fromEntries(rows.map(([k, val]) => [k, val]));
    expect(byLabel['Base order']).toBe('0.18 SOL · 5.71 USDC margin');
    expect(byLabel['Add orders']).toBe('5 × 2.86 USDC margin');
  });
});

describe('Futures DCA status and chart lines', () => {
  const status: DcaStatus = { roundNo: 3, roundPhase: 'active', phase: 'running', heldReason: null, stopReason: null, lastRefusal: null, side: 'long',
    addsTotal: 5, addsFilled: 2, adds: [{ k: 1, price: '59.94', filled: true }, { k: 2, price: '59.33', filled: true }, { k: 3, price: '58.72', filled: false }],
    basisPrice: '59.80', takeProfitPrice: '60.52', stopLossPrice: '52.63', roundsSettled: 2, settledNetMicro: '400000', capitalMicro: '20400000', observedSlot: '1' };
  it('reads Round 3 · TP 60.52 (no adds count), between rounds, and how it ended', () => {
    expect(dcaStatusLine(status)).toBe('Round 3 · TP 60.52');
    expect(dcaStatusLine({ ...status, roundPhase: 'idle', roundNo: 4 })).toBe('Round 4 · next round after the cooldown');
    expect(dcaStatusLine({ ...status, roundPhase: 'idle', roundNo: 1, roundsSettled: 0 })).toBe('Round 1 · opening soon');
    expect(dcaStatusLine({ ...status, phase: 'stopped_out', stopReason: 'stop_loss' })).toBe('Ended at its stop loss after 2 rounds');
    // a hold names itself instead of reading as the cooldown
    expect(dcaStatusLine({ ...status, phase: 'held', heldReason: 'foreign_fill', roundPhase: 'idle' })).toBe('Round 3 · held: foreign fill · Pause, then Resume to go on');
    expect(dcaStatusLine(null)).toBeNull();
  });
  it('draws the entry, each add on the losing side, the take profit and the stop', () => {
    const levels = dcaLevels({ entry: '59.80', entryTitle: 'Avg', adds: status.adds, takeProfit: '60.52', stopLoss: '52.63' }, 'long');
    expect(levels.map((l) => l.title + ':' + l.price)).toEqual(['Avg:59.8', 'DCA 1:59.94', 'DCA 2:59.33', 'DCA 3:58.72', 'TP:60.52', 'SL:52.63']);
    expect(levels.find((l) => l.title === 'DCA 3')!.color).toBe('#358763');
    expect(levels.find((l) => l.title === 'DCA 1')!.color).toBe('#7a8288');
    expect(dcaLevels({ entry: null, entryTitle: 'Base', adds: [], takeProfit: null, stopLoss: null }, 'short')).toEqual([]);
  });
  it('shows the agents table row: badges, the status line and one liquidation value from the account', () => {
    const agent = { agentId: 'ag_1', owner: 'owner', agentKey: '5rTvvzG1HrcZtaCA796pvBXrBNAf74qYFDSQUxyRn6ZT', state: 'running', heldReason: null,
      strategyId: 'futures-dca', market: 'SOL', preset: 'custom', params: { leverage: 2 }, startedAt: '2026-12-06T13:15:40Z', depositedMicro: '20000000',
      equityMicro: null, positions: [], dca: status, asOf: '' } as unknown as AgentView;
    const book = accountBook({ equityMicro: '20000000', orders: [], positions: [{ symbol: 'SOL', side: 'long', size: '0.36', liquidationPrice: '31.25', markPrice: '59.9' }] });
    const html = renderToStaticMarkup(<AgentsTable owner={null} book={book} rows={[agent]} activity={{}} now={Date.parse('2026-12-06T14:30:00Z')}
      actionsFor={() => ['pause', 'stop', 'revoke']} disabled={false} onAct={() => {}} />);
    for (const text of ['SOL-PERP', 'Futures DCA', '2x', 'Long', 'Round 3 · TP 60.52', '31.25', 'Running', 'Pause', 'Stop', 'Revoke']) expect(html).toContain(text);
    // between rounds: no position, no liquidation value
    const flat = renderToStaticMarkup(<AgentsTable owner={null} book={accountBook({ equityMicro: '20000000', orders: [], positions: [] })}
      rows={[{ ...agent, dca: { ...status, roundPhase: 'idle' } }]} activity={{}} now={0} actionsFor={() => []} disabled={false} onAct={() => {}} />);
    expect(flat).not.toContain('31.25');
    const paused = renderToStaticMarkup(<AgentsTable owner={null} book={book} rows={[{ ...agent, state: 'paused' }]} activity={{}} now={0}
      actionsFor={() => []} disabled={false} onAct={() => {}} />);
    expect(paused).toContain('Add orders cancelled; the position keeps its take profit and stop');
  });
  const rounds = [
    { roundNo: 3, result: 'open', netMicro: null, openedAt: '2026-12-07T07:44:10Z', closedAt: null, openSignature: 'sig3' },
    { roundNo: 2, result: 'take_profit', netMicro: '-10000', openedAt: null, closedAt: '2026-12-07T08:00:00Z', openSignature: null },
    { roundNo: 1, result: 'take_profit', netMicro: '60530', openedAt: null, closedAt: '2026-12-07T07:42:51Z', openSignature: null },
  ];
  it('reads the rounds: the current one with its adds and take profit, each settled net with its tone, how the agent ended', () => {
    const lines = dcaRoundLines({ ...status, rounds });
    expect(lines.map((l) => [l.roundNo, l.result, l.net, l.tone])).toEqual([
      [3, 'Running · TP 60.52', '--', null],
      [2, 'Take profit', '-0.0100 USDC', 'loss'],
      [1, 'Take profit', '+0.0605 USDC', 'profit'],
    ]);
    expect(dcaRoundLines({ ...status, rounds: [{ ...rounds[1]!, netMicro: '1250000' }] })[0]!.net).toBe('+1.25 USDC');
    const ended = dcaRoundLines({ ...status, phase: 'stopped', stopReason: 'user_stop', rounds: [{ ...rounds[0]!, result: 'ended' }] });
    expect(ended[0]!.result).toBe('Stopped by you');
    expect(dcaRoundLines({ ...status, roundPhase: 'opening', rounds: [rounds[0]!] })[0]!.result).toBe('Opening');
    expect(dcaRoundLines(status)).toEqual([]); // an older plane sends no rounds
    expect(dcaRoundLines(null)).toEqual([]);
  });
  it('the Status cell has a Rounds toggle; the list it opens has every round with its net and Solscan link', () => {
    const agent = { agentId: 'ag_1', owner: 'owner', agentKey: '5rTvvzG1HrcZtaCA796pvBXrBNAf74qYFDSQUxyRn6ZT', state: 'running', heldReason: null,
      strategyId: 'futures-dca', market: 'HYPE', preset: 'custom', params: { leverage: 2 }, startedAt: '2026-12-07T07:37:00Z', depositedMicro: '20000000',
      equityMicro: null, positions: [], dca: { ...status, rounds }, asOf: '' } as unknown as AgentView;
    const html = renderToStaticMarkup(<AgentsTable owner={null} book={null} rows={[agent]} activity={{}} now={0} actionsFor={() => []} disabled={false} onAct={() => {}} />);
    expect(html).toContain('aria-label="Show the 3 rounds"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('dca-rounds-table'); // closed until the toggle is pressed
    const list = renderToStaticMarkup(<DcaRounds rows={dcaRoundLines({ ...status, rounds })} />);
    for (const text of ['Round 3', 'Running · TP 60.52', 'Round 1', '+0.0605 USDC', '-0.0100 USDC', 'dca-round-profit', 'dca-round-loss', 'https://solscan.io/tx/sig3'])
      expect(list).toContain(text);
    const none = renderToStaticMarkup(<AgentsTable owner={null} book={null} rows={[{ ...agent, dca: status }]} activity={{}} now={0} actionsFor={() => []} disabled={false} onAct={() => {}} />);
    expect(none).not.toContain('dca-rounds-toggle');
  });
});
