// The Arbitrage (Neutral Carry) screen on the Grid standard: the row actions by swap phase, the status lines, the
// Phoenix sign-in message check, the plane's estimate rows and entry-rule block, the review popup (history by year, the
// "now" label, the swap permission, the two signatures), the swap review and the Positions tab. Display only.
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { agentActions } from '../lib/agent/GridAgent';
import { AgentsTable, accountBook, swapPhaseText } from '../lib/agent/AgentsTable';
import { CarryHireReview, SwapReview, type CarryLevelHistory } from '../lib/agent/ReviewModal';
import { carryBlock, carryMinimum, carryRows } from '../lib/agent/CarryAgent';
import { carryPositionRows, CarryPositionsTable } from '../lib/agent/CarryPositions';
import { phoenixLoginMessageOk } from '../lib/agent/phoenixSession';
import CarryDetailScreen, { carryLevels, carryPreset } from '../components/design/CarryDetail.jsx';
import type { AgentSwap, AgentView, CarryValidation, PreparedOperation } from '../lib/agent/types';

const OWNER = 'ApeZymhUYVFWQociq17Yhi9JxFSySV5dY56SUBSCrojm';
const NOW = Date.parse('2026-12-06T15:00:00Z');
const swap = (over: Partial<AgentSwap> = {}): AgentSwap => ({
  phase: 'hedged', owned: '0.13', remaining: '0.13', unattributed: '0', receiptMismatch: false, hedgeIncompleteSince: null, swapInDeadline: null, ...over,
});
const agent = (over: Partial<AgentView> = {}): AgentView => ({
  agentId: 'ag_00000000-0000-4000-8000-000000000001', owner: OWNER, agentKey: '5rTvvzG1HrcZtaCA796pvBXrBNAf74qYFDSQUxyRn6ZT', state: 'running', heldReason: null,
  strategyId: 'neutral-carry', market: 'SOL', preset: 'standard', params: { bufferBps: 2000 }, startedAt: '2026-12-06T14:00:00Z', depositedMicro: '10000000',
  equityMicro: '10000000', positions: [], asOf: '2026-12-06T15:00:00Z', swap: swap(), ...over,
});

const v = {
  ok: true, errors: [],
  normalized: { strategyId: 'neutral-carry', market: 'SOL', preset: 'standard', params: { bufferBps: 2000 }, amountMicro: '10000000' },
  summary: ['Swaps about 7.97 USDC into SOL inside your Phoenix account.'],
  permissions: [
    { kind: 'allow', text: 'Trade the SOL perpetual on Phoenix from your main Phoenix account.' },
    { kind: 'allow', text: 'Swap between USDC and SOL inside your Phoenix account. 4lpha sets a slippage limit on every swap; the chain does not enforce it.' },
    { kind: 'deny', text: 'Withdraw funds from your Phoenix account. Only your wallet can.' },
    { kind: 'info', text: 'You can revoke this at any time, on-chain, from your wallet.' },
    { kind: 'info', text: 'Do not trade by hand in your main Phoenix account while the agent runs.' },
  ],
  minimums: { amountMicro: '10000000' }, warnings: [],
  estimate: { markPrice: '61.3', baseQty: '0.13', collateralSymbol: 'SOL', spotNotionalMicro: '7969000', bufferMicro: '2031000', bufferCoversRise: '0.25',
    fundingApr7d: '0.075', fundingRuleNow: 'enter', asOf: '2026-12-06T15:00:00Z' },
} as Extract<CarryValidation, { ok: true }>;

const prepared = {
  operationId: 'op_1', kind: 'deploy', agentId: 'ag_1', account: { portfolioIndex: 0, subaccountIndex: 0 }, agentKey: '5rTvvzG1HrcZtaCA796pvBXrBNAf74qYFDSQUxyRn6ZT',
  permissions: v.permissions, transactions: [{ id: 'start-1', base64: '', summary: ['Deposits 10 USDC into your main Phoenix account.'] }],
  expected: { depositMicro: '10000000', programs: [], instructions: {}, feePayer: OWNER, signers: [OWNER], messageBase64: '', swapsEnabled: true },
  expiresAt: '2099-01-01T00:00:00Z',
} as unknown as PreparedOperation;

const history: CarryLevelHistory = {
  preset: 'standard', bufferBps: 2000,
  hyperliquid: { from: '2023-05-12', to: '2026-12-03', apr: '0.1', byYear: { '2023': '0.0958', '2024': '0.2758', '2025': '0.0341', '2026': '-0.0013' },
    byYearDays: { '2023': 234, '2024': 366, '2025': 365, '2026': 337 }, maxDrawdown: '0.02', timeInMarket: '0.7' },
  phoenix: { from: '2025-11-18', to: '2026-11-20', apr: '0.0125', byYear: { '2025': '-0.002', '2026': '0.0146' }, byYearDays: { '2025': 44, '2026': 219 },
    maxDrawdown: '0.006', timeInMarket: '0.36' },
};

describe('Arbitrage row actions and status', () => {
  it('offers the swap in while it waits, no Pause before the hedge, and the swap back during Stop', () => {
    expect(agentActions(agent({ state: 'held', heldReason: 'swap_in_pending', swap: swap({ phase: 'awaiting_swap_in' }) }), true)).toEqual(['swap_in', 'stop', 'revoke']);
    expect(agentActions(agent({ swap: swap({ phase: 'hedging' }) }), true)).toEqual(['stop', 'revoke']);
    expect(agentActions(agent(), true)).toEqual(['pause', 'stop', 'revoke']);
    expect(agentActions(agent({ state: 'stopping', swap: swap({ phase: 'awaiting_swap_out' }) }), true)).toEqual(['swap_out', 'revoke']);
    expect(agentActions(agent({ state: 'stopping', swap: swap({ phase: 'closing' }) }), true)).toEqual(['revoke']);
    expect(agentActions(agent({ state: 'stopped', swap: swap({ phase: 'done' }) }), true)).toEqual(['withdraw', 'revoke']);
    // Grid is unchanged.
    expect(agentActions(agent({ strategyId: 'grid', swap: null }), true)).toEqual(['pause', 'stop', 'revoke']);
  });

  it('says what each swap phase means, with the swap-in time left', () => {
    expect(swapPhaseText(agent({ swap: swap({ phase: 'awaiting_swap_in', swapInDeadline: '2026-12-06T15:25:00Z' }) }), NOW)).toBe('Sign the swap · 25m left');
    expect(swapPhaseText(agent({ swap: swap({ phase: 'awaiting_swap_in', swapInDeadline: '2026-12-06T14:55:00Z' }) }), NOW)).toBe('Sign the swap · time is up');
    expect(swapPhaseText(agent({ swap: swap({ phase: 'hedging' }) }), NOW)).toBe('Swap landed · opening the short');
    expect(swapPhaseText(agent({ swap: swap({ phase: 'hedging', hedgeIncompleteSince: '2026-12-06T14:58:00Z' }) }), NOW)).toMatch(/^Short incomplete since .* retrying$/);
    expect(swapPhaseText(agent(), NOW)).toBe('Hedged · 0.13 spot');
    expect(swapPhaseText(agent({ strategyId: 'grid' }), NOW)).toBeNull();
  });

  it('shows the swap button, the phase line and the short\'s liquidation price from the account', () => {
    const book = accountBook({ equityMicro: '10000000', positions: [{ symbol: 'SOL', side: 'short', size: '0.13', liquidationPrice: '262.5', markPrice: '61.3' }], orders: [] });
    const waiting = agent({ state: 'held', heldReason: 'swap_in_pending', swap: swap({ phase: 'awaiting_swap_in', swapInDeadline: '2026-12-06T15:20:00Z' }) });
    const html = renderToStaticMarkup(<AgentsTable owner={OWNER} rows={[waiting, agent({ agentId: 'ag_00000000-0000-4000-8000-000000000002' })]} activity={{}}
      actionsFor={(a) => agentActions(a, true)} disabled={false} onAct={() => {}} now={NOW} book={book} />);
    expect(html).toContain('Sign the swap');
    expect(html).toContain('20m left');
    expect(html).toContain('262.50');
    expect(html).toContain('Arbitrage');
    const negative = renderToStaticMarkup(<AgentsTable owner={OWNER} rows={[agent({ state: 'held', heldReason: 'exit_needs_owner' })]} activity={{}}
      actionsFor={() => []} disabled={false} onAct={() => {}} now={NOW} book={book} />);
    expect(negative).toContain('funding negative: press Stop');
  });
});

describe('Phoenix sign-in message', () => {
  const msg = (over: Partial<Record<'head' | 'wallet' | 'nonce' | 'exp', string>> = {}) =>
    [over.head ?? 'phoenix-wallet-login-v1', over.wallet ?? 'wallet:' + OWNER, over.nonce ?? 'nonce:abcDEF123_-xyz', over.exp ?? 'expires_at:2026-12-06T15:10:00Z'].join('\n');
  it('accepts exactly Phoenix\'s four lines for this wallet, expiring within the hour', () => {
    expect(phoenixLoginMessageOk(msg(), OWNER, NOW)).toBe(true);
    expect(phoenixLoginMessageOk(msg({ wallet: 'wallet:' + '5rTvvzG1HrcZtaCA796pvBXrBNAf74qYFDSQUxyRn6ZT' }), OWNER, NOW)).toBe(false);
    expect(phoenixLoginMessageOk(msg({ head: 'Sign in to 4lpha' }), OWNER, NOW)).toBe(false);
    expect(phoenixLoginMessageOk(msg({ exp: 'expires_at:2026-12-06T14:59:00Z' }), OWNER, NOW)).toBe(false);
    expect(phoenixLoginMessageOk(msg({ exp: 'expires_at:2026-12-07T15:00:00Z' }), OWNER, NOW)).toBe(false);
    expect(phoenixLoginMessageOk(msg({ nonce: 'nonce:a b' }), OWNER, NOW)).toBe(false);
    expect(phoenixLoginMessageOk(msg() + '\ntransfer: everything', OWNER, NOW)).toBe(false);
  });
});

describe('Arbitrage form and review', () => {
  it('estimate rows and the entry-rule block come from the plane', () => {
    const rows = carryRows(v);
    expect(rows.map((r) => r[0])).toEqual(['Spot to buy', 'Short', 'Buffer', 'Funding 7d', 'Entry rule']);
    expect(rows.map((r) => r[1])).toEqual(['7.97 USDC', '0.13 SOL', '2.03 USDC', '+7.50%/yr', 'Met']);
    const missingFunding = { ...v, estimate: { ...v.estimate, fundingApr7d: null } };
    expect(carryRows(missingFunding)[3]).toEqual(['Funding 7d', '--']);
    expect(carryBlock(v)).toBeNull();
    const out = { ...v, estimate: { ...v.estimate, fundingRuleNow: 'stay_out' as const, fundingApr7d: '0.012' } };
    expect(carryBlock(out)).toBe('Funding is below the entry rule. Hiring opens when it rises.');
    expect(carryMinimum({ ok: false, errors: [{ field: 'amountMicro', rule: 'max', message: 'The maximum on this server is 20 USDC.', nearestValid: '20000000' }] })).toBe('20000000');
  });

  it('the review shows the two legs (S perp, B spot), the plan and both signatures; no backtest, unhedged note or permission lines (operator, 2026-12-07)', () => {
    const html = renderToStaticMarkup(<CarryHireReview v={v} prepared={prepared} fundingNow="+0.0007%" history={history} />);
    expect(html).toContain('Arbitrage');
    expect(html).toContain('SOL-PERP');
    expect(html).toContain('covers +25%');
    expect(html).toContain('your swap, next');
    expect(html).toContain('aria-label="The two legs"');
    expect(html).toMatch(/>S<\/span>.*SOL-PERP.*Perp.*0\.13 SOL/);
    expect(html).toMatch(/>B<\/span>.*>SOL<.*spot.*7\.97 USDC/);
    expect(html).not.toContain('Backtest by year');
    expect(html).not.toContain('Hyperliquid');
    expect(html).not.toContain('Unhedged until the short fills');
    expect(html).not.toContain('You can revoke');
    expect(html).not.toContain('Do not trade by hand');
    expect(html).not.toContain('Can: ');
    expect(html).not.toContain('Cannot: ');
    expect(html).toContain('Stop: swap back, withdraw');
    expect(html).not.toMatch(/expected return of|will earn/);
  });

  it('the swap review shows what the owner gives and gets at least', () => {
    const p = { ...prepared, kind: 'swap_in', transactions: [{ id: 'swap_in-1', base64: '', summary: ['Swaps 7.96 USDC for at least 0.1268 SOL inside your Phoenix account.'] }],
      expected: { ...prepared.expected, swap: { direction: 'buy', market: 'SOL', asset: 'SOL', amountInAtoms: '7960000', minOutAtoms: '126800000', fairOutAtoms: '129400000' } } } as PreparedOperation;
    const html = renderToStaticMarkup(<SwapReview agent={agent({ state: 'held', swap: swap({ phase: 'awaiting_swap_in' }) })} prepared={p} />);
    expect(html).toContain('7.96 USDC');
    expect(html).toContain('0.1268 SOL');
    expect(html).toContain('limit 2% below');
    expect(html).toContain('Unhedged until the short fills');
  });

  it('the screen opens at 10 USDC and Standard, with the plane\'s preset ids, and never drafts below the minimum', () => {
    expect(carryLevels('HYPE').map((l) => l[0])).toEqual(['conservative', 'standard']);
    expect(carryPreset('standard', 'HYPE')).toBe('standard-hype');
    expect(carryPreset('efficient', 'SOL')).toBe('efficient');
    const screen = new CarryDetailScreen({ availableUsdc: 30 });
    screen.setState = (patch: unknown) => Object.assign(screen.state, typeof patch === 'function' ? (patch as (s: unknown) => object)(screen.state) : patch);
    let t = screen.renderVals().ticket;
    expect([t.amount, t.level, t.minText]).toEqual(['10', 'standard', 'Min 10.00 USDC']);
    expect(t.draft).toBeNull(); // no market price yet
    (screen.state as Record<string, unknown>).tickers = [{ symbol: 'SOL', markPrice: 61.3, change24hPct: 0, fundingHourlyPct: 0.0007, timestampMs: Date.now() }];
    t = screen.renderVals().ticket;
    if (t.draft) expect(t.draft).toEqual({ strategyId: 'neutral-carry', market: 'SOL', preset: 'standard', params: {}, amountMicro: '10000000' });
    screen.state.amount = '5';
    expect(screen.renderVals().ticket.amtHint).toBe('Minimum 10 USDC');
    expect(screen.renderVals().ticket.draft).toBeNull();
    (screen.state as Record<string, unknown>).carryMaxUsdc = 20;
    screen.state.amount = '25';
    expect(screen.renderVals().ticket.amtHint).toBe('Maximum 20 USDC on this server');
  });
});

describe('Positions tab', () => {
  it('lists the short from the account and the spot the owner\'s swap bought', () => {
    const book = accountBook({ equityMicro: '10000000', positions: [{ symbol: 'SOL', side: 'short', size: '0.13', liquidationPrice: '262.5', markPrice: '61.3' }], orders: [] });
    const rows = carryPositionRows([agent(), agent({ agentId: 'ag_x', market: 'HYPE', state: 'stopped' })], book, null);
    expect(rows.map((r) => [r.market, r.leg, r.size])).toEqual([['SOL-PERP', 'Short', '-0.13 SOL'], ['SOL', 'Spot', '0.13 SOL']]);
    expect(carryPositionRows([agent()], book, 'HYPE')).toEqual([]);
    const html = renderToStaticMarkup(<CarryPositionsTable rows={rows} />);
    expect(html).toContain('Bought by your swap');
    expect(renderToStaticMarkup(<CarryPositionsTable rows={[]} />)).toContain('No open positions');
  });

  it('links each leg to its transaction: the swap for the spot, the short entry or its verified fill for the short', () => {
    const book = accountBook({ equityMicro: '10000000', positions: [{ symbol: 'SOL', side: 'short', size: '0.12', liquidationPrice: '487.69', markPrice: '61.99' }], orders: [] });
    const a = agent();
    const items = [
      { t: '2026-12-06T17:16:30Z', kind: 'rebalanced', text: 'Placed a protective buy-back stop.', signature: 'StopSig' },
      { t: '2026-12-06T17:16:00Z', kind: 'rebalanced', text: 'Short entry order confirmed. Position credit requires a verified fill.', signature: 'ShortSig1111' },
      { t: '2026-12-06T17:15:06Z', kind: 'swapped', text: 'Swapped 8 USDC for 0.128776852 SOL of spot collateral.', signature: 'SwapSig22222' },
      { t: '2026-12-06T17:17:15Z', kind: 'error', text: 'The hedge is not complete yet.', signature: null },
    ];
    const rows = carryPositionRows([a], book, null, { [a.agentId]: items });
    expect(rows.map((r) => [r.leg, r.tx])).toEqual([['Short', 'ShortSig1111'], ['Spot', 'SwapSig22222']]);
    const html = renderToStaticMarkup(<CarryPositionsTable rows={rows} />);
    expect(html).toContain('https://solscan.io/tx/ShortSig1111');
    expect(html).toContain('https://solscan.io/tx/SwapSig22222');
    expect(rows.map((r) => r.href)).toEqual(['https://www.phoenix.trade/portfolio/value/1w?ghost=' + encodeURIComponent(a.owner), 'https://solscan.io/tx/SwapSig22222']);
    expect(html).toContain('Open your positions on Phoenix');
    expect(carryPositionRows([a], book, null).every((r) => r.tx === null)).toBe(true);
    expect(carryPositionRows([a], book, null).map((r) => r.href === null)).toEqual([false, true]);
  });
});
