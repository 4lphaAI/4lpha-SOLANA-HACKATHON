import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { AccountAgents, type AccountTab } from '../components/account/AccountAgents';
import type { AgentView } from '../lib/agent/types';
import { snapshot } from '../lib/account/phoenix';
import { publicAgents } from '../lib/account/publicAgents';
import { AccountContent } from '../components/account/AccountContent';

const panel = vi.hoisted(() => ({ agents: [] as AgentView[], activity: {}, disabled: false, issue: null }));
vi.mock('../lib/agent/GridAgent', () => ({ agentActions: () => [], useAccountAgentRows: () => panel }));
vi.mock('../lib/wallet/WalletProvider', () => ({ useWallet: () => ({}), shortAddress: (s: string) => s }));
const owner = 'owner';
const account = snapshot({ authority: owner, traderKey: 'main', traderPdaIndex: 0, traderSubaccountIndex: 0, state: 'active',
  riskState: 'healthy', portfolioValue: '80', collateralBalance: '70', positions: [{ symbol: 'SOL', positionSize: '2', positionValue: '120',
    entryPrice: '55', unrealizedPnl: '10', liquidationPrice: '15', takeProfitPrice: '65' }] }, owner, 'main');
const screen = (tab: AccountTab) => renderToStaticMarkup(<AccountAgents owner={owner} snapshot={account} tab={tab} setTab={() => {}}/>);
it.each([
  ['futures-dca', 'BTC', '/strategies/futures-dca'],
  ['grid', 'HYPE', '/deploy/grid'],
  ['neutral-carry', 'ETH', '/strategies/neutral-carry'],
  ['regime', 'SOL', '/strategies/regime-switch'],
  ['regime-switch', 'BTC', '/strategies/regime-switch'],
])('links %s agents to their Marketplace market in every Account agent view', (strategyId, market, path) => {
  const run: AgentView = { agentId: 'live', owner, agentKey: 'delegate', strategyId, market, preset: null, state: 'running',
    heldReason: null, params: {}, startedAt: null, depositedMicro: '1000000', equityMicro: null, pnlMicro: null,
    positions: [], asOf: '2026-12-07T00:00:00Z' };
  panel.agents = [run, { ...run, agentId: 'past', state: 'stopped' }];
  for (const tab of ['all', 'running', 'history'] as const) {
    expect(screen(tab)).toContain(`href="${path}?market=${market}">${market}-PERP</a>`);
  }
});
it('shares live and past runs only for the requested wallet and renders the full read-only dashboard', () => {
  const agent = { owner, agentId: 'ag1', market: 'ETH', state: 'running', strategyId: 'grid', agentKey: 'delegate', depositedMicro: '10000000', equityMicro: '10100000', params: {}, internal: 'private' };
  const projected = publicAgents(owner, [agent, { ...agent, state: 'stopped' }]);
  expect(projected.map(a => a.state)).toEqual(['running', 'stopped']);
  expect(projected[0]).toMatchObject({ equityMicro: '10100000', agentKey: 'delegate' });
  expect(projected[0]).not.toHaveProperty('internal');
  expect(() => publicAgents(owner, [{ ...agent, owner: 'other' }])).toThrow();
  const html = renderToStaticMarkup(<AccountContent owner={owner} readOnly/>);
  expect(html).toContain('Positions');
  expect(html).toContain('Running agents');
  for (const label of ['Total equity', 'PnL', 'Trades', 'Funding', 'Orders', 'Past agents']) expect(html).toContain(label);
  for (const action of ['Sign in', 'Withdraw', 'Pause', 'Revoke']) expect(html).not.toContain('>'+action+'<');
});
it('shows the Trade positions table before the empty agent message', () => {
  panel.agents = [];
  const html = screen('positions');
  expect(html.match(/aria-pressed=/g)).toHaveLength(7);
  expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
  expect(screen('running')).not.toContain('Position value');
  expect(html.indexOf('acct-table')).toBeLessThan(html.indexOf('No agents'));
  expect(html).toContain('Position value');
  expect(html).toContain('href="/trade/sol/manual"');
  expect(html).toContain('title="Trades on Phoenix"');
  expect(html).toContain('src="/assets/design/coin-sol.svg"');
  expect(html).toContain('65.00');
  expect(html).not.toContain('Close</button>');
});
it('keeps a finished run tied to its own valuation and stop time', () => {
  const run: AgentView = { agentId: 'first', owner, agentKey: 'delegate', strategyId: 'grid', market: 'SOL', preset: null, state: 'stopped',
    heldReason: null, params: {}, startedAt: '2026-12-01T00:00:00Z', stoppedAt: '2026-12-02T03:00:00Z', depositedMicro: '10000000',
    equityMicro: '11000000', pnlMicro: '1000000', finalEquity: true, positions: [], asOf: '2026-12-03T00:00:00Z' };
  panel.agents = [run, { ...run, market: 'HYPE', agentId: 'second', pnlMicro: '-1000000', equityMicro: '9000000' }];
  const html = screen('history');
  for (const value of ['11.00 USDC', '9.00 USDC', '+1.00 USDC', '-1.00 USDC', '1d 3h']) expect(html).toContain(value);
  expect(html).toContain('grid-agents-table');
  expect(html).toContain('href="/deploy/grid?market=SOL">SOL-PERP</a>');
  expect(html).toContain('href="/deploy/grid?market=HYPE">HYPE-PERP</a>');
  expect(html.match(/title="Trades on Phoenix"/g)).toHaveLength(2);
  expect(html).not.toContain('Position value');
  panel.agents.push({ ...run, agentId: 'live', market: 'ETH', state: 'running', stoppedAt: null });
  const combined = screen('all');
  expect(combined).toContain('Position value');
  expect(combined).toContain('ETH-PERP');
  expect(combined).not.toContain('HYPE-PERP');
});
