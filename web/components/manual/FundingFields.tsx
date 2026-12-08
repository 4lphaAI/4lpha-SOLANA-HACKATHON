'use client';
import { useState } from 'react';
import { TokenMark } from '../market/MarketPicker';
import { TicketChoice } from './TicketControls';
import { accountUsdc, usdc } from '../../lib/manual/client';

export function FundingWallet({ owner, setActionError }: { owner: string; setActionError(message: string): void }) {
  const [copied, setCopied] = useState(false);
  return (<div className="funding-wallet"><strong>Connected wallet ({owner.slice(0, 4)}…{owner.slice(-4)})</strong>
        <button type="button" aria-label={copied ? 'Address copied' : 'Copy address'} title={copied ? 'Copied' : 'Copy address'}
          onClick={async () => { try { await navigator.clipboard.writeText(owner); setCopied(true); } catch { setActionError('Could not copy the address.'); } }}>
          {copied ? '✓' : <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="7" y="7" width="9" height="10" rx="2"/><path d="M5 13H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v1"/></svg>}
        </button>
        <a href={'https://solscan.io/account/' + owner} target="_blank" rel="noreferrer" aria-label="View wallet on Solscan" title="View wallet on Solscan"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 4H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1v-5M11 3h6v6m0-6-8 8"/></svg></a>
      </div>);
}

export function FundingAmount({ action, displayedAmount, setAmount, inputLocked, available, micro, balanceLabel }: {
  action: 'Deposit' | 'Withdraw'; displayedAmount: string; setAmount(value: string): void; inputLocked: boolean; available: string | null; micro: bigint | null;
  balanceLabel?: string;
}) {
  const id = action.toLowerCase() + '-funds-input';
  return (<div className="funding-amount">
            <label htmlFor={id}>Amount</label>
            <div className="funding-input-row">
              <TicketChoice label={action + " token"} value="USDC" badge={<TokenMark symbol="USDC" logo="/assets/usdc.svg" size={18}/>}
                options={[{ value: 'USDC', label: 'USDC' }, ...(action === 'Deposit' ? [{ value: 'SOL', label: 'SOL', note: 'Swap to USDC first', disabled: true }] : [])]} />
              <input id={id} aria-label={action + " amount (USDC)"} inputMode="decimal" placeholder="0" value={displayedAmount}
                disabled={inputLocked} onChange={e => setAmount(e.target.value)} autoFocus />
              <button type="button" className="funding-max" disabled={inputLocked || available === null || BigInt(available) === 0n}
                onClick={() => { if (available !== null) setAmount(usdc(available)); }}>MAX</button>
            </div>
            <div className="funding-meta"><span>{balanceLabel ?? (action === 'Withdraw' ? 'Withdrawable' : 'Available')}: {available !== null ? usdc(available) : '--'} USDC</span>
              <span title="Nominal USD value at 1 USDC = $1">Est. value: {micro ? '$' + accountUsdc(String(micro)) : displayedAmount ? '--' : '$0.00'}</span></div>
          </div>);
}
