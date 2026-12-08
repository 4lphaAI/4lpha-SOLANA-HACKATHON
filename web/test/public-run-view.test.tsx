import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { PublicRunView } from '../components/PublicRunView';
import { PublicPositionView } from '../components/PublicPositionView';
import { usePublicRun } from '../components/usePublicRun';
import { usePart } from '../components/account/usePart';
import { guideFor } from '../components/guide/QuickGuide';
import type { AgentView } from '../lib/agent/types';

vi.mock('../components/usePublicRun', () => ({ usePublicRun: vi.fn() }));
vi.mock('../components/account/usePart', () => ({ usePart: vi.fn() }));
vi.mock('../lib/wallet/WalletProvider', async (original) => ({
  ...await original<typeof import('../lib/wallet/WalletProvider')>(),
  useWallet: () => { throw Error('The public run must never resolve data from the viewing wallet'); },
}));

const run: AgentView = {
  owner:'owner-wallet', agentId:'ag_00000000-0000-4000-8000-000000000001', agentKey:'agent-key',
  state:'running', strategyId:'futures-dca', market:'HYPE', preset:'custom', heldReason:null, side:'short',
  equityMicro:'20100000', pnlMicro:'100000', depositedMicro:'20000000', startedAt:'2026-12-07T08:00:00Z',
  asOf:'2026-12-07T09:00:00Z', positions:[], params:{leverage:2,stepBps:50,takeProfitBps:60,adds:5,
    baseWeight:30,addWeight:15,stepScalePct:100,stopLossBps:1000},
};

describe('public run viewer', () => {
  beforeEach(() => { vi.clearAllMocks(); vi.mocked(usePart).mockReturnValue(null); });
  it('reads the run owner even without a viewer wallet and exposes only viewing controls', () => {
    vi.mocked(usePublicRun).mockReturnValue(run);
    const html = renderToStaticMarkup(<PublicRunView id={run.agentId} />);
    expect(usePart).toHaveBeenCalledWith(run.owner,'snapshot',15000);
    expect(usePart).toHaveBeenCalledWith(run.owner,'trades',20000);
    expect(html).toContain('/agent?ghost=owner-wallet');
    expect(html).toContain('href="/marketplace/runs/' + run.agentId + '/copy">Copy strategy');
    expect(html).toMatch(/Read-only<svg[^>]*aria-hidden="true"/);
    for (const value of ['HYPE-PERP','Investment','0.5%','0.6%','Chart timeframe','Open orders']) expect(html).toContain(value);
    expect(html).toMatch(/>Open orders<\/button><button[^>]*>Funding<\/button><button[^>]*>Activity</);
    expect(html).not.toMatch(/>Pause<|>Stop<|>Revoke<|>Close<|>Cancel<|>Copy<|Hire Now|Deposit USDC|\/hire\/fund/);
    // The strategy's Quick guide sits beside View public account.
    expect(html).toMatch(/<div class="run-view-links"><a[^>]*>View public account<\/a><button[^>]*title="How Futures DCA works"[^>]*>.*Quick guide<\/button><\/div>/);
  });
  it('maps every agent to its Quick guide and leaves unknown strategies without one', () => {
    expect(['grid', 'futures-dca', 'neutral-carry', 'regime', 'later'].map(guideFor)).toEqual(['grid', 'dca', 'arbitrage', 'switch', null]);
    vi.mocked(usePublicRun).mockReturnValue({ ...run, strategyId: 'later' } as unknown as AgentView);
    expect(renderToStaticMarkup(<PublicRunView id={run.agentId} />)).not.toContain('Quick guide');
  });
  it('does not attribute current wallet positions to a stopped run', () => {
    vi.mocked(usePublicRun).mockReturnValue({...run,state:'stopped',stoppedAt:run.asOf});
    const html = renderToStaticMarkup(<PublicRunView id={run.agentId} />);
    expect(usePart).toHaveBeenCalledWith(null,'snapshot',15000);
    expect(html).not.toMatch(/HYPE positions|>Open orders</);
    expect(html).toMatch(/>Funding<\/button><button[^>]*>Activity</);
  });
  it('opens a manual position from its public owner and market without needing an agent or visitor wallet', () => {
    const html = renderToStaticMarkup(<PublicPositionView owner="public-position-owner" market="ETH" />);
    expect(usePart).toHaveBeenCalledWith('public-position-owner','snapshot',15000);
    expect(usePart).toHaveBeenCalledWith('public-position-owner','trades',20000);
    expect(html).toContain('ETH-PERP');
    expect(html).toContain('/agent?ghost=public-position-owner');
    expect(html).not.toMatch(/Connect wallet|Deposit USDC|>Close<|>Cancel<|Hire Now/);
  });
});
