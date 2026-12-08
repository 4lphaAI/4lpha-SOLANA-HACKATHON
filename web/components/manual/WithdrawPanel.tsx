'use client';
import { useEffect, useRef, useState } from 'react';
import type { UiWalletAccount } from '@wallet-standard/react';
import { api, ApiError, usdc, walletLogin, type Operation } from '../../lib/manual/client';
import { microAmount } from './FundingPanel';
import { FundingAmount, FundingWallet } from './FundingFields';

export interface WithdrawalStatus {
  owner: string; registered: boolean; enabled: boolean; manualLocked: boolean;
  availableMicro: string; feeMicro: string; walletAssertions: boolean; reason: string | null;
  phoenixAvailableMicro?: string; withdrawalMarginMicro?: string | null; agentView?: 'running' | 'history' | null;
}
export function withdrawalDisplay(s: WithdrawalStatus | null) {
  if (!s?.manualLocked) return { label: 'Withdrawable', micro: s?.availableMicro ?? null };
  if (s.phoenixAvailableMicro !== undefined) return { label: 'Phoenix withdrawable', micro: s.phoenixAvailableMicro };
  return { label: 'Phoenix withdrawal margin', micro: s.withdrawalMarginMicro ?? null };
}
export function canWithdraw(s: WithdrawalStatus | null, micro: bigint | null) {
  return s !== null && s.registered && s.enabled && !s.manualLocked && !s.reason && micro !== null && micro > 0n && micro <= BigInt(s.availableMicro);
}
export function WithdrawPanel({ wallet, dismiss, submit, onSignedIn, pending, busy, step, pollIssue, result }: {
  wallet: UiWalletAccount; dismiss(): void; pending: string | null; busy: boolean; step: string; pollIssue: string; result: Operation | null;
  onSignedIn(): void;
  submit(amount: string, micro: string, status: WithdrawalStatus, current: () => boolean): Promise<void>;
}) {
  const owner = wallet.address;
  const dialog = useRef<HTMLDialogElement>(null), alive = useRef(false), working = useRef(false);
  const [status, setStatus] = useState<WithdrawalStatus | null>(null), [amount, setAmount] = useState('');
  const [issue, setIssue] = useState(''), [loadError, setLoadError] = useState(''), [version, setVersion] = useState(0);
  const [needLogin, setNeedLogin] = useState(false), [signingIn, setSigningIn] = useState(false);
  useEffect(() => {
    alive.current = true;
    dialog.current?.showModal();
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const signal = AbortSignal.any([ctl.signal, AbortSignal.timeout(12000)]);
        const s = await api<WithdrawalStatus>('manual/funding/withdraw/status', undefined, signal);
        if (ctl.signal.aborted) return;
        if (s.owner !== owner || !/^\d{1,20}$/.test(s.availableMicro) || !/^\d{1,20}$/.test(s.feeMicro)) throw Error('Withdrawal balance unavailable.');
        if (s.phoenixAvailableMicro !== undefined && !/^\d{1,20}$/.test(s.phoenixAvailableMicro)) throw Error('Withdrawal balance unavailable.');
        // Older planes replace the amount with zero on a manual lock. Read venue margin
        // for display only. Prepare and submit always use the authenticated manual limit.
        if (s.manualLocked && s.phoenixAvailableMicro === undefined) {
          setStatus(previous => ({ ...s, withdrawalMarginMicro: previous?.manualLocked ? previous.withdrawalMarginMicro : null,
            agentView: previous?.manualLocked ? previous.agentView : null }));
          setNeedLogin(false); setLoadError('');
          const [snap, agents] = await Promise.all([
            api<{ withdrawalMarginMicro?: string | null }>('/api/account?part=snapshot&owner=' + encodeURIComponent(owner), undefined, signal).catch(() => null),
            api<{ owner: string; state: string }[]>('owners/' + owner + '/agents', undefined, signal).catch(() => null),
          ]);
          if (ctl.signal.aborted) return;
          s.withdrawalMarginMicro = typeof snap?.withdrawalMarginMicro === 'string' && /^\d{1,20}$/.test(snap.withdrawalMarginMicro) ? snap.withdrawalMarginMicro : null;
          if (Array.isArray(agents) && agents.every(a => a.owner === owner))
            s.agentView = agents.some(a => a.state !== 'stopped') ? 'running' : agents.length ? 'history' : null;
        }
        setStatus(s); setLoadError(''); setNeedLogin(false);
      } catch (e) {
        if (!ctl.signal.aborted) {
          const login = e instanceof ApiError && e.code === 'unauthorized';
          setStatus(null); setNeedLogin(login); setLoadError(login ? '' : e instanceof Error ? e.message : 'Withdrawal balance unavailable.');
        }
      } finally {
        if (!ctl.signal.aborted) timer = setTimeout(refresh, 15000);
      }
    }
    void refresh();
    return () => { ctl.abort(); clearTimeout(timer); };
  }, [owner, version]);
  const micro = microAmount(amount), locked = busy || !!pending;
  const close = () => { alive.current = false; dismiss(); };
  async function login() {
    if (working.current) return;
    working.current = true; setSigningIn(true); setIssue('');
    try {
      await walletLogin(wallet, () => alive.current);
      if (alive.current) { setNeedLogin(false); setVersion(n => n + 1); onSignedIn(); }
    } catch (e) { if (alive.current) setIssue(e instanceof Error ? e.message : 'Sign-in failed.'); }
    finally { working.current = false; if (alive.current) setSigningIn(false); }
  }
  async function approve() {
    if (working.current || locked || !status || micro === null || !canWithdraw(status, micro)) return;
    working.current = true; setIssue('');
    try { await submit(amount, String(micro), status, () => alive.current); }
    catch (e) { if (alive.current) { setIssue(e instanceof Error ? e.message : 'Withdrawal unavailable.'); setVersion(n => n + 1); } }
    finally { working.current = false; }
  }
  const display = withdrawalDisplay(status);
  const limit = status?.manualLocked ? (status.agentView === 'running' ? 'Manual withdrawal is locked until the agent stops and access is revoked.'
    : status.agentView === 'history' ? 'Trading access is still delegated. Use Withdraw or Revoke in Past agents.' : status.reason)
    : status?.reason ?? (status && !status.enabled ? 'Manual withdrawals are disabled.' :
    status && micro !== null && micro > BigInt(status.availableMicro) ? 'Amount exceeds withdrawable USDC.' : '');
  return <dialog ref={dialog} onCancel={close} className="manual-funding funding-design" aria-labelledby="manual-withdraw-title">
    <div className="manual-funding-header"><h2 className="funding-tab" id="manual-withdraw-title">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M12 15V3m-4 4 4-4 4 4M4 16v4h16v-4"/></svg>Withdraw</h2>
      <button type="button" className="fl-btn fl-btn--ghost fl-btn--sm" aria-label="Close withdrawal" onClick={close}>×</button></div>
    <FundingWallet owner={owner} setActionError={setIssue}/>
    <FundingAmount action="Withdraw" displayedAmount={amount} setAmount={setAmount} inputLocked={locked || !!status?.manualLocked} available={display.micro} balanceLabel={display.label} micro={micro}/>
    {status?.manualLocked && <p role="status">{limit}</p>}
    <div className="funding-cost"><span>Phoenix fee up to {status ? usdc(status.feeMicro) : '--'} USDC</span>
      <button type="button" className="funding-refresh" aria-label="Refresh withdrawal balance" disabled={locked} onClick={() => setVersion(n => n + 1)}>↻</button></div>
    {status?.walletAssertions && <p>Wallet protection can add up to 0.000006 SOL to the network fee.</p>}
    {(issue || loadError || (!status?.manualLocked && limit)) && <p role="alert">{issue || loadError || limit}</p>}
    {(step || pending) && <p role="status">{step || pollIssue || 'Checking the previous transaction…'}</p>}
    {!pending && result?.kind === 'manual_withdraw' && result.status !== 'confirmed' && <p role="status">
      {result.observed?.orderNeedsReview ? 'Withdrawal needs reconciliation. Check your wallet and Phoenix balances.' : 'Withdrawal ' + result.status + '.'}</p>}
    {status?.manualLocked && status.agentView && !pending && !busy
      ? <a className="fl-btn fl-btn--primary" href={'/agent?view=' + status.agentView + '#account-activity'} onClick={close}>{status.agentView === 'history' ? 'View past agents' : 'View running agents'}</a>
      : <button type="button" className="fl-btn fl-btn--primary" disabled={needLogin ? signingIn : locked || !canWithdraw(status, micro)}
      onClick={() => needLogin ? void login() : void approve()}>
      {busy || signingIn ? 'Working…' : needLogin ? 'Sign in with wallet' : 'Withdraw USDC'}</button>}
  </dialog>;
}
