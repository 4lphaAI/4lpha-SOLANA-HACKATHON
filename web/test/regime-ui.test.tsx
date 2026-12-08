// Smart Switch (plane id `regime`) on the Grid standard: the draft (market, safety level, amount only), the plane-driven
// estimate rows, the review popup (no swap permission for the key, the history by year labelled history, the honest
// line), the replay history read from the fixture, the agents table (mode badge, test mode, Est. liq. by mode, reason
// line), the account tab by mode and the chart's grid lines. Display only; the plane is the authority.
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ARBITRAGE_LEG_ACTIVE, SWITCH_DEFAULT, SWITCH_HONEST, SWITCH_RULES, activeRegime, modeNowLabel, coverText, fundingFracText, fundingPctText, levelOfPreset, modeLabel, regimeDraft, regimeGridLevels,
  regimeGridMode, regimeMinimum, regimeRows, switchAccountTab, switchLevels, switchPreset,
} from '../lib/agent/regime';
import { switchHistory, switchHistoryFrom } from '../lib/agent/regime-history';
import { regimeAdapter } from '../lib/agent/RegimeAgent';
import { SwitchHireReview } from '../lib/agent/ReviewModal';
import { AgentsTable, accountBook } from '../lib/agent/AgentsTable';
import { agentActions } from '../lib/agent/GridAgent';
import { swapPhaseOk } from '../lib/agent/swap';
import type { AgentView, PreparedOperation, RegimeStatus, RegimeValidation } from '../lib/agent/types';

const OWNER = 'ApeZymhUYVFWQociq17Yhi9JxFSySV5dY56SUBSCrojm';
const NOW = Date.parse('2026-12-06T15:00:00Z');

const v = {
  ok: true, errors: [],
  normalized: { strategyId: 'regime', market: 'SOL', preset: 'standard', params: { bufferBps: 2000 }, amountMicro: '20000000' },
  summary: ['Deposits 20 USDC into your main Phoenix account and gives the agent key the trading permission.'],
  permissions: [
    { kind: 'allow', text: 'Trade the SOL perpetual on Phoenix from your main Phoenix account.' },
    { kind: 'deny', text: 'Swap your collateral. You sign each swap.' },
    { kind: 'deny', text: 'Withdraw funds from your Phoenix account. Only your wallet can.' },
    { kind: 'info', text: 'You can revoke this at any time, on-chain, from your wallet.' },
  ],
  minimums: { amountMicro: '10000000' },
  warnings: ['ETH fits 6 grids at this amount, not 20.'],
  estimate: {
    markPrice: '61.30', asOf: '2026-12-06T15:00:00Z',
    now: { regime: 'range', adx: 17.42, atr: 0.61, fundingApr7d: '0.075', mode: 'grid', reason: 'Range: ADX 17.42 below 25.' },
    grid: { lowerPrice: '56.900', upperPrice: '65.700', gridCount: 20, stopLowerPrice: '56.020', stopUpperPrice: '66.580', qtyPerOrder: '0.03',
      worstLossMicro: '512000', halfWidthBps: 718 },
    carry: { spotNotionalMicro: '15940000', baseQty: '0.26', bufferMicro: '4060000', bufferCoversRise: '0.25', collateralSymbol: 'SOL' },
  },
} as Extract<RegimeValidation, { ok: true }>;

const prepared = {
  operationId: 'op_1', kind: 'deploy', agentId: 'ag_1', account: { portfolioIndex: 0, subaccountIndex: 0 }, agentKey: '5rTvvzG1HrcZtaCA796pvBXrBNAf74qYFDSQUxyRn6ZT',
  permissions: v.permissions, transactions: [{ id: 'start-1', base64: '', summary: ['Deposits 20 USDC into your main Phoenix account.'] }],
  expected: { depositMicro: '20000000', programs: [], instructions: {}, feePayer: OWNER, signers: [OWNER], messageBase64: '', swapsEnabled: false },
  expiresAt: '2099-01-01T00:00:00Z',
} as unknown as PreparedOperation;

const status = (over: Partial<RegimeStatus> = {}): RegimeStatus => ({
  mode: 'grid', legPhase: 'running', regime: 'range', adx: 17.4, fundingApr7d: '0.02', target: 'grid', reason: 'Range: ADX 17.4 below 25.', source: 'rules',
  testMode: false, decidedAt: '2026-12-06T14:00:00Z', nextCheckAt: '2026-12-06T16:00:00Z', lastSwitch: null,
  grid: { lowerPrice: '58.10', upperPrice: '66.20', gridCount: 4, stopLowerPrice: '54.05', stopUpperPrice: '70.25', qtyPerOrder: '0.05' }, carry: 'not_active', ...over,
});
const agent = (over: Partial<AgentView> = {}): AgentView => ({
  agentId: 'ag_00000000-0000-4000-8000-000000000001', owner: OWNER, agentKey: '5rTvvzG1HrcZtaCA796pvBXrBNAf74qYFDSQUxyRn6ZT', state: 'running', heldReason: null,
  strategyId: 'regime', market: 'SOL', preset: 'standard', params: { bufferBps: 2000 }, startedAt: '2026-12-06T14:00:00Z', depositedMicro: '20000000',
  equityMicro: '20000000', positions: [], asOf: '2026-12-06T15:00:00Z', regime: status(), ...over,
});

describe('Smart Switch draft', () => {
  it('opens at SOL, Standard, 20 USDC and sends market, preset and amount only', () => {
    expect(SWITCH_DEFAULT).toEqual({ market: 'SOL', level: 'standard', amount: '20' });
    expect(regimeDraft({ market: 'SOL', level: 'standard', amount: '20' })).toEqual({ strategyId: 'regime', market: 'SOL', preset: 'standard', amountMicro: '20000000' });
    expect(regimeDraft({ market: 'HYPE', level: 'standard', amount: '12.5' })).toEqual({ strategyId: 'regime', market: 'HYPE', preset: 'standard-hype', amountMicro: '12500000' });
  });
  it('refuses what does not parse or is not offered', () => {
    expect(regimeDraft({ market: 'SOL', level: 'standard', amount: '1e2' })).toBeNull();
    expect(regimeDraft({ market: 'SOL', level: 'standard', amount: '0' })).toBeNull();
    expect(regimeDraft({ market: 'HYPE', level: 'efficient', amount: '20' })).toBeNull();
    expect(regimeDraft({ market: 'SOL', level: 'adx-4h', amount: '20' })).toBeNull();
  });
  it('offers the Neutral Carry levels, two on HYPE', () => {
    expect(switchLevels('SOL').map((l) => [l.preset, l.bufferBps])).toEqual([['conservative', 3000], ['standard', 2000], ['efficient', 1200]]);
    expect(switchLevels('HYPE').map((l) => [l.preset, l.bufferBps])).toEqual([['conservative-hype', 3500], ['standard-hype', 2500]]);
    expect(switchPreset('standard', 'HYPE')).toBe('standard-hype');
    expect(levelOfPreset('adx-4h-standard-hype')).toBe('standard');
    expect(levelOfPreset('adx-4h')).toBeNull();
  });
  it('formats each funding source in its own unit and never as a return', () => {
    expect(fundingFracText('0.075')).toBe('+7.5%');
    expect(fundingFracText('-0.012')).toBe('-1.2%');
    expect(fundingFracText(null)).toBe('--');
    expect(fundingPctText(7.5)).toBe('+7.5%');
    expect(fundingPctText(null)).toBe('--');
    expect(coverText('0.25')).toBe('+25%');
    expect(coverText(undefined)).toBe('--');
  });
});

describe('plane answers', () => {
  it('shows the mode now, the grid preview and the Arbitrage preview from the plane only', () => {
    const rows = regimeRows(v);
    expect(rows.map((r) => r[0])).toEqual(['Mode now', 'Why', 'Grid range', 'Grids', 'Size per order', 'Stops', 'Loss at stop', 'Arbitrage spot', 'Arbitrage short', 'Buffer']);
    expect(Object.fromEntries(rows.map((r) => [r[0], r[1]]))).toMatchObject({
      'Mode now': 'Grid', 'Grid range': '56.900 to 65.700', Grids: '20', 'Size per order': '0.03 SOL', Stops: '56.020 / 66.580', 'Loss at stop': '0.51 USDC',
      'Arbitrage spot': '15.94 USDC of SOL', 'Arbitrage short': '0.26 SOL', Buffer: '4.06 USDC',
    });
    // Stage 2: the Arbitrage leg runs, so the row says Arbitrage.
    const carry = { ...v, estimate: { ...v.estimate, now: { ...v.estimate.now, regime: 'trend' as const, mode: 'carry' as const, reason: 'Trend: ADX 47.04, funding high enough.' } } };
    expect(regimeRows(carry)[0]).toEqual(['Mode now', 'Arbitrage']);
    expect(ARBITRAGE_LEG_ACTIVE).toBe(true);
    expect(modeNowLabel('grid')).toBe('Grid');
    expect(renderToStaticMarkup(<SwitchHireReview v={carry} prepared={prepared} history={null} />)).toContain('Arbitrage');
    const empty = regimeRows({ ...v, estimate: { ...v.estimate, now: { ...v.estimate.now, mode: null, reason: 'Not enough Phoenix candles yet.' }, grid: null, carry: null } });
    expect(empty).toEqual([['Mode now', '--'], ['Why', 'Not enough Phoenix candles yet.'], ['Grid range', '--'], ['Arbitrage spot', '--']]);
  });
  it('reads the minimum amount from an answer or a refusal', () => {
    expect(regimeMinimum(v)).toBe('10000000');
    expect(regimeMinimum({ ok: false, errors: [{ field: 'amountMicro', rule: 'above_max', message: 'Maximum 20 USDC on this server.', nearestValid: '20000000' }] })).toBe('20000000');
    expect(regimeMinimum(null)).toBeNull();
  });
  it("starts with Grid's transaction (swaps off) after a Phoenix sign-in; the swap opens later, when the rules pick Arbitrage", () => {
    const a = regimeAdapter();
    expect([a.swapsEnabled, a.phoenixSession, a.testId]).toEqual([false, true, 'regime-deploy']);
    expect(a.swapAfterStart).toBe(false);
    expect(a.rows(v, []).map((r) => r[0])[0]).toBe('Mode now');
    expect(a.amountMicro(v)).toBe('20000000');
  });
});

describe('history', () => {
  it('reads the regime replay by year for the market and level, partial years with their days', () => {
    const sol = switchHistory('SOL', 'standard')!;
    expect(sol.years.map((y) => y.year)).toEqual(['2023', '2024', '2025', '2026']);
    expect(sol.years[0]).toMatchObject({ year: '2023', days: 234 });
    expect(sol.years[2]!.ret).toBeLessThan(0);
    expect(sol.from).toBe('2023-05-12');
    const hype = switchHistory('HYPE', 'standard')!;
    expect(hype.years.map((y) => y.year)).toEqual(['2025', '2026']);
    expect(switchHistory('HYPE', 'standard-hype')).toEqual(hype);
    expect(switchHistoryFrom([], 'SOL', 'standard')).toBeNull();
  });
});

describe('review popup', () => {
  const html = renderToStaticMarkup(<SwitchHireReview v={v} prepared={prepared} history={switchHistory('SOL', 'standard')} />);
  it('heads with the strategy, market and amount, and shows both previews and the level', () => {
    expect(html).toContain('Smart Switch');
    expect(html).toContain('SOL-PERP');
    expect(html).toContain('20.00 USDC');
    expect(html).toContain('Mode now');
    expect(html).toContain('Range: ADX 17.42 below 25.');
    expect(html).toContain('56.900 - 65.700');
    expect(html).toContain('15.94 USDC of SOL');
    expect(html).toContain('Standard · 20%');
    expect(html).toContain('covers +25%');
  });
  it('gives the key no swap permission and says the owner signs each swap', () => {
    expect(html).not.toMatch(/Can: Swap/i);
    expect(html).toContain('Cannot: Swap your collateral. You sign each swap.');
    expect(html).toContain('Can: Trade the SOL perpetual');
    expect(html).toContain('Arbitrage mode: you sign each swap. Until you do, the agent waits in USDC.');
    expect(html).not.toContain('Includes Arbitrage mode, which is not active yet');
  });
  it('labels the replay by year as history, with the honest line', () => {
    expect(html).toContain('History, not an expected return. 2023-05-12 to 2026-11-28.');
    expect(html).toContain(SWITCH_HONEST);
    expect(SWITCH_HONEST).toBe('Over 2023 to 2026 it returned less than Arbitrage alone.');
    expect(html).toContain('(234d)');
    expect(html).toContain('ETH fits 6 grids at this amount, not 20.');
    expect(html).not.toContain(String.fromCharCode(0x2014));
  });
  it('says so when there is no history', () => {
    const none = renderToStaticMarkup(<SwitchHireReview v={v} prepared={prepared} history={null} />);
    expect(none).toContain('No history for this setting.');
    expect(none).toContain(SWITCH_HONEST);
  });
});

describe('agents table', () => {
  const book = accountBook({
    equityMicro: '20000000',
    positions: [],
    orders: [
      { symbol: 'SOL', side: 'buy', price: '60.125', size: '0.05', filled: '0' },
      { symbol: 'SOL', side: 'buy', price: '58.10', size: '0.05', filled: '0' },
      { symbol: 'SOL', side: 'sell', price: '64.175', size: '0.05', filled: '0' },
      { symbol: 'SOL', side: 'sell', price: '66.20', size: '0.05', filled: '0' },
    ],
  });
  const render = (rows: AgentView[]) => renderToStaticMarkup(<AgentsTable owner={OWNER} rows={rows} activity={{}} actionsFor={(a) => agentActions(a, true)}
    disabled={false} onAct={() => {}} now={NOW} book={book} />);
  it('labels the strategy and shows the mode badge for Grid, Arbitrage and USDC', () => {
    for (const [mode, label] of [['grid', 'Grid'], ['carry', 'Arbitrage'], ['flat', 'USDC']] as const) {
      const html = render([agent({ regime: status({ mode }) })]);
      expect(html).toContain('>Smart Switch<');
      expect(html).toContain('data-testid="regime-mode" title="The mode it runs now">' + label + '<');
    }
    expect(modeLabel('carry')).toBe('Arbitrage');
  });
  it('shows a test mode tag and the short reason', () => {
    const html = render([agent({ regime: status({ testMode: true, source: 'forced', mode: 'flat', reason: 'Arbitrage leg not active yet' }) })]);
    expect(html).toContain('>Test mode<');
    expect(html).toContain('data-testid="regime-reason">Arbitrage leg not active yet<');
  });
  it('estimates the liquidation both ways in Grid mode only', () => {
    const grid = render([agent()]);
    expect(grid).toContain('grid-agent-liq');
    const flat = render([agent({ regime: status({ mode: 'flat', grid: null }) })]);
    expect(flat).not.toContain('grid-agent-liq');
    expect(regimeGridMode(agent())).toBe(true);
    expect(regimeGridMode(agent({ regime: status({ mode: 'carry' }) }))).toBe(false);
    expect(regimeGridMode(agent({ strategyId: 'grid' }))).toBe(false);
  });
  it('does not promise orders in USDC mode', () => {
    expect(render([agent({ regime: status({ mode: 'flat', grid: null, reason: null }) })])).not.toContain('Waiting for the first orders');
  });
  it('offers the same controls as Grid', () => {
    expect(agentActions(agent(), true)).toEqual(['pause', 'stop', 'revoke']);
    expect(agentActions(agent({ state: 'paused' }), true)).toEqual(['resume', 'stop', 'revoke']);
    expect(agentActions(agent({ state: 'stopped' }), true)).toEqual(['withdraw', 'revoke']);
  });
});

describe('screen helpers', () => {
  it('picks the account tab by mode', () => {
    expect(switchAccountTab('grid')).toBe('orders');
    expect(switchAccountTab('flat')).toBe('orders');
    expect(switchAccountTab(null)).toBe('orders');
    expect(switchAccountTab('carry')).toBe('positions');
  });
  it('finds the owner\'s live agent, newest first', () => {
    const stopped = agent({ agentId: 'ag_00000000-0000-4000-8000-000000000009', state: 'stopped' });
    expect(activeRegime([stopped, agent()], OWNER)?.agentId).toBe('ag_00000000-0000-4000-8000-000000000001');
    expect(activeRegime([stopped, agent({ strategyId: 'grid' })], OWNER)).toBeNull();
    expect(activeRegime([agent({ state: 'preparing' })], OWNER)).toBeNull();
  });
  it('draws the active grid\'s lines and its stops', () => {
    const lines = regimeGridLevels(status().grid, 62);
    expect(lines.map((l) => +l.price.toFixed(3))).toEqual([58.1, 60.125, 62.15, 64.175, 66.2, 54.05, 70.25]);
    expect(lines.filter((l) => l.title === 'SL')).toHaveLength(2);
    expect(lines[0]!.color).toBe('#358763');
    expect(lines[4]!.color).toBe('#a3545b');
    expect(regimeGridLevels(null, 62)).toEqual([]);
    expect(regimeGridLevels({ ...status().grid!, gridCount: 0 }, 62)).toEqual([]);
  });
});

describe('Smart Switch Arbitrage leg (stage 2)', () => {
  const base = { agentId: 'ag_r', strategyId: 'regime', market: 'SOL', state: 'held', heldReason: 'swap_in_pending', depositedMicro: '20000000',
    swap: { phase: 'awaiting_swap_in', owned: '0', remaining: '0', unattributed: '0', receiptMismatch: false, hedgeIncompleteSince: null, swapInDeadline: '2026-12-07T10:30:00.000Z' },
    regime: { mode: 'carry', legPhase: 'running' } } as unknown as AgentView;
  it('offers the swap in, then the swap back, on a Smart Switch row like Arbitrage', () => {
    expect(agentActions(base, true)).toContain('swap_in');
    expect(agentActions({ ...base, state: 'stopping', heldReason: null, swap: { ...base.swap!, phase: 'awaiting_swap_out' } } as AgentView, true)).toContain('swap_out');
    expect(swapPhaseOk(base, 'swap_in')).toBe(true);
    expect(swapPhaseOk({ ...base, strategyId: 'grid' } as AgentView, 'swap_in')).toBe(false);
  });
  it('the rules list says the wallet opens by itself and what happens when unsigned', () => {
    expect(SWITCH_RULES.join(' ')).toContain('Your wallet opens by itself while this page is open.');
    expect(SWITCH_RULES.join(' ')).toContain('Unsigned after 30 minutes');
  });
});
