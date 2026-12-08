import type { Account } from '../../lib/manual/client';

type Availability = Pick<
  Account,
  'registered' | 'depositEnabled' | 'manualLocked' | 'lockedByAgentId' | 'availableMicro'
>;

export function ManualAccountNotice({ account }: { account: Availability | null }) {
  if (!account) return null;
  if (account.manualLocked) {
    if (account.lockedByAgentId) return <p>Stop your agent and revoke its trading access.</p>;
    if (account.lockedByAgentId === null) return <p>Trading is delegated. Revoke access or switch wallets.</p>;
    return <p>Check your agent and wallet permissions.</p>;
  }
  if (!account.registered || account.depositEnabled === false) {
    return <p>Open your Phoenix account to trade.</p>;
  }
  if (account.availableMicro === '0') return <p>Add USDC to open a position.</p>;
  return null;
}
