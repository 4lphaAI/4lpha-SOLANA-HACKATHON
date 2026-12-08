import { shortAddress } from '../../lib/wallet/WalletProvider';

export function ReadOnlyBadge({ owner }: { owner: string | null }) {
  return <span className="sol-tag public-owner-badge" title={owner ?? undefined}>
    Read-only
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" /><circle cx="12" cy="12" r="3" />
    </svg>
    {owner && shortAddress(owner)}
  </span>;
}
