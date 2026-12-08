import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { OwnerFundingTab } from '../components/OwnerFundingTab';
import { usePart } from '../components/account/usePart';
import { useWallet } from '../lib/wallet/WalletProvider';
import type { AgentView } from '../lib/agent/types';

vi.mock('../components/account/usePart', () => ({ usePart: vi.fn() }));
vi.mock('../lib/wallet/WalletProvider', async (original) => ({
  ...await original<typeof import('../lib/wallet/WalletProvider')>(), useWallet: vi.fn(),
}));

const agent = (over: Partial<AgentView>): AgentView => ({
  owner: 'owner-wallet', agentId: 'ag_1', agentKey: 'k', state: 'running', strategyId: 'grid', market: 'SOL', preset: null,
  heldReason: null, depositedMicro: '20000000', startedAt: '2026-12-08T03:00:00Z', asOf: '2026-12-08T05:00:00Z', positions: [], params: {},
  ...over,
} as AgentView);

describe('owner funding tab', () => {
  beforeEach(() => {
    vi.mocked(useWallet).mockReturnValue({ address: 'owner-wallet', openModal: () => {} } as unknown as ReturnType<typeof useWallet>);
  });
  it('lists the running agents of the screen strategy and market from the public agent list', () => {
    vi.mocked(usePart).mockReturnValue({ key: 'k', failed: false, at: 0, data: [
      agent({ agentId: 'ag_1', market: 'SOL' }),
      agent({ agentId: 'ag_2', market: 'BTC' }),
      agent({ agentId: 'ag_3', market: 'SOL', strategyId: 'futures-dca' }),
      agent({ agentId: 'ag_4', market: 'SOL', state: 'stopped' }),
    ] });
    const html = renderToStaticMarkup(<OwnerFundingTab strategyId="grid" market="SOL" />);
    expect(usePart).toHaveBeenCalledWith('owner-wallet', 'agents', 15000);
    expect(html.match(/owner-funding-agent/g)).toHaveLength(1);
    expect(html).toContain('SOL-PERP · Grid');
    expect(html).toContain('Loading funding...');
  });
  it('says when the strategy has no running agent', () => {
    vi.mocked(usePart).mockReturnValue({ key: 'k', failed: false, at: 0, data: [agent({ strategyId: 'regime' })] });
    expect(renderToStaticMarkup(<OwnerFundingTab strategyId="grid" />)).toContain('No running agents');
  });
  it('asks to connect a wallet without one', () => {
    vi.mocked(useWallet).mockReturnValue({ address: null, openModal: () => {} } as unknown as ReturnType<typeof useWallet>);
    vi.mocked(usePart).mockReturnValue(null);
    expect(renderToStaticMarkup(<OwnerFundingTab strategyId="grid" />)).toContain('Connect wallet');
  });
});
