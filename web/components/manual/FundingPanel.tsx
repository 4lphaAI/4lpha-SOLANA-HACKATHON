'use client';
import { useEffect, useRef, useState } from 'react';
import type { UiWalletAccount } from '@wallet-standard/react';
import { api, requestSetup, usdc, type Operation, type PendingOperation } from '../../lib/manual/client';
import { FundingWallet, FundingAmount } from './FundingFields';

interface FundingStatus {
  walletAssertions?: boolean;
  owner: string;
  activated: boolean;
  finalizing?: boolean;
  walletUsdcMicro: string;
  solCost?: {
    walletSol: string;
    tokenAccountRentSol: string;
    estimatedFeeSol: string;
    walletReserveSol: string;
    suggestedTopUpSol: string;
    insufficient: boolean;
  } | null;
  manualLocked: boolean;
  canSponsor: boolean;
  enabled: boolean;
}
export function microAmount(input: string): bigint | null {
  if (!/^(0|[1-9]\d{0,13})(\.\d{1,6})?$/.test(input)) return null;
  const [whole, fraction = ''] = input.split('.');
  const micro = BigInt(whole + fraction.padEnd(6, '0'));
  return micro > 0n && micro < 1n << 64n ? micro : null;
}
interface Props {
  wallet: UiWalletAccount;
  initialActivated: boolean;
  dismiss(): void;
  deposit: (amount: string, amountMicro: string, stillOpen: () => boolean, resumeId?: string, feeShown?: boolean) => Promise<void>;
  pending: string | null;
  pendingView: PendingOperation | null;
  pollIssue: string;
  step: string;
  depositError: string;
  blocked: boolean;
  busy: boolean;
  result: Operation | null;
}
export function FundingPanel({ wallet, initialActivated, dismiss, deposit, pending, pendingView, pollIssue, step, depositError, blocked, busy, result }: Props) {
  const owner = wallet.address;
  const dialog = useRef<HTMLDialogElement>(null),
    working = useRef(false),
    alive = useRef(true),
    dismissed = useRef(false);
  function close() {
    dismissed.current = true;
    dismiss();
  }
  const [status, setStatus] = useState<FundingStatus | null>(null),
    [amount, setAmount] = useState('');
  const [notice, setNotice] = useState(''),
    [opening, setOpening] = useState(false),
    [checking, setChecking] = useState(false);
  const [actionError, setActionError] = useState('');
  const [showSetupReceipt, setShowSetupReceipt] = useState(false);
  const [retry, setRetry] = useState(false),
    [version, setVersion] = useState(0),
    [depositStarted, setDepositStarted] = useState(false);
  useEffect(() => {
    alive.current = true;
    dialog.current?.showModal();
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    let current = true,
      timer: ReturnType<typeof setTimeout>;
    async function read() {
      let refreshDelay = opening ? 2200 : 0;
      try {
        const value = await api<FundingStatus>('manual/funding/status?solCost=1');
        if (!current) return;
        if (value.owner !== owner) throw new Error('Wallet changed.');
        setStatus(value);
        setNotice('');
        if (value.activated) setOpening(false);
        else if (value.finalizing) setOpening(true);
        if (value.solCost?.insufficient) refreshDelay = 10000;
      } catch (e) {
        if (current) {
          setStatus(null);
          setNotice(e instanceof Error ? e.message : 'Funding unavailable.');
        }
      }
      if (current && refreshDelay) timer = setTimeout(() => void read(), refreshDelay);
    }
    void read();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [owner, opening, version, pending]);
  useEffect(() => {
    if (!opening) return;
    const t = setTimeout(() => setRetry(true), 35000);
    return () => clearTimeout(t);
  }, [opening]);
  const previous = pendingView?.operationId === pending && pendingView.kind === 'manual_deposit' ? pendingView.deposit : null;
  const resume = !!previous && pendingView?.canResumeDeposit && !busy && !pollIssue && !blocked;
  const displayedAmount = previous ? usdc(previous.amountMicro) : amount;
  const micro = microAmount(displayedAmount),
    activated = status?.activated ?? initialActivated;
  const insufficient = !!(activated && status && micro && micro > BigInt(status.walletUsdcMicro));
  const disabled =
    busy ||
    (!!pending && !resume) ||
    checking ||
    !status ||
    status.manualLocked ||
    !status.enabled ||
    (!activated && !status.canSponsor) ||
    (activated && (micro === null || insufficient || status.solCost?.insufficient === true)) ||
    (opening && !retry);
  async function submit() {
    if (disabled || working.current) return;
    working.current = true;
    setChecking(true);
    setNotice('');
    setActionError('');
    try {
      if (!activated) {
        const r = await requestSetup(wallet, () => alive.current);
        if (!alive.current) return;
        setShowSetupReceipt(true);
        setOpening(r.status === 'opening');
        setVersion((n) => n + 1);
      } else if (micro) {
        setDepositStarted(true);
        await deposit(displayedAmount, String(micro), () => !dismissed.current, resume && pending ? pending : undefined, status?.walletAssertions === true);
      }
    } catch (e) {
      if (alive.current) {
        setOpening(false);
        setRetry(false);
        setActionError(e instanceof Error ? e.message : 'Funding unavailable.');
      }
    } finally {
      working.current = false;
      if (alive.current) setChecking(false);
    }
  }
  const depositResult = result?.kind === 'manual_deposit' || (depositStarted && !result?.kind) ? result : null;
  const signature = depositResult?.transactions[0]?.signature;
  const refreshButton = <button type="button" className="funding-refresh" title="Refresh wallet balance" aria-label="Refresh wallet balance"
    onClick={() => { setActionError(''); setVersion(n => n + 1); }}>
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 7v5h-5M20 12a8 8 0 1 0-2.3 5.7"/>
    </svg>
  </button>;
  const confirmed = depositStarted && depositResult?.status === 'confirmed' && !pending;
  const depositView = activated && !showSetupReceipt;
  const inputLocked = busy || checking || !!pending || opening || confirmed;
  const pendingText = pendingView?.kind && pendingView.kind !== 'manual_deposit'
    ? 'Waiting for your other transaction to finish.'
    : pendingView?.status === 'awaiting_signatures'
      ? resume ? 'This deposit is ready to sign in your wallet.' : 'No signed deposit received. Checking for expiry…'
      : pendingView?.status === 'submitted'
        ? 'Signed deposit received. Waiting for Solana confirmation…'
        : 'Checking the previous request…';
  return (
    <dialog ref={dialog} className="manual-funding funding-design" aria-labelledby="manual-funding-title" onCancel={close}>
      <div className="manual-funding-header">
        <h2 id="manual-funding-title" className={depositView ? 'funding-tab' : undefined}>
          {depositView && <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M4 16v4h16v-4"/></svg>}
          {activated ? (showSetupReceipt ? 'Account ready' : 'Deposit') : 'Setup Phoenix Account'}
        </h2>
        <button
          type="button"
          className="fl-btn fl-btn--ghost fl-btn--sm"
          aria-label="Close funding"
          onClick={close}
        >
          <span aria-hidden="true">×</span>
        </button>
      </div>
      <FundingWallet owner={owner} setActionError={setActionError}/>
      {!activated && <p>Sign a message to set up your account. 4lpha pays the fee.</p>}
      {activated && showSetupReceipt && (
        <>
          <p>Your Phoenix account is ready. Fund it whenever you want to trade.</p>
          <button type="button" className="fl-btn fl-btn--primary" onClick={close}>
            Done
          </button>
          <button type="button" className="fl-btn fl-btn--secondary" onClick={() => setShowSetupReceipt(false)}>
            Deposit USDC
          </button>
        </>
      )}
      {depositView && !confirmed && (
        <>
          <FundingAmount action="Deposit" displayedAmount={displayedAmount} setAmount={setAmount} inputLocked={inputLocked}
            available={status?.walletUsdcMicro ?? null} micro={micro}/>
          {status?.walletAssertions && <p>Wallet protection can add up to 0.000006 SOL to the network fee.</p>}
          {status?.solCost ? (
            <>
              <div className="funding-cost"><details>
                <summary>SOL cost estimate</summary>
                <p>Wallet SOL {status.solCost.walletSol}</p>
                <p>Network fee (est.) {status.solCost.estimatedFeeSol} SOL</p>
                <p>Token account rent {status.solCost.tokenAccountRentSol} SOL</p>
                <p>Reserve kept in wallet {status.solCost.walletReserveSol} SOL</p>
              </details>{refreshButton}</div>
              {status.solCost.insufficient && (
                <p role="alert">Add {status.solCost.suggestedTopUpSol} SOL to this wallet, then refresh.</p>
              )}
            </>
          ) : <div className="funding-cost"><p>Your wallet pays the Solana fee and any token-account rent.</p>{refreshButton}</div>}
        </>
      )}
      {status?.manualLocked ? (
        <p role="alert">Manual funding is locked on this account.</p>
      ) : status && !status.enabled ? (
        <p role="alert">Manual funding is disabled.</p>
      ) : status && !activated && !status.canSponsor ? (
        <p role="alert">Sponsored opening is unavailable.</p>
      ) : insufficient ? (
        <p role="alert">Insufficient wallet USDC.</p>
      ) : null}
      {opening && <p role="status">Waiting for Phoenix activation…</p>}
      {(step || pending) && <p role="status">{step || pollIssue || (blocked ? 'This signing request is closed.' : pendingText)}</p>}
      {depositResult && depositResult.status !== 'confirmed' && !pending && (
        <p role="status">
          {depositResult.observed?.depositNeedsReview ? 'Deposit needs review. Check your wallet and Phoenix balances.'
            : depositResult.status === 'expired' ? 'Deposit expired. You can try again.' : 'Deposit ' + depositResult.status + '.'}{' '}
          {signature && (
            <a href={'https://solscan.io/tx/' + signature} target="_blank" rel="noreferrer">
              View transaction
            </a>
          )}
        </p>
      )}
      {(actionError || depositError || notice) && <p role="alert">{actionError || depositError || notice}</p>}
      {!depositView && !status && notice && refreshButton}
      {!(activated && showSetupReceipt) && (
        <button
          type="button"
          className="fl-btn fl-btn--primary"
          disabled={!confirmed && disabled}
          onClick={() => confirmed ? close() : void submit()}
        >
          {confirmed ? 'Done' : checking || busy
            ? 'Working…'
            : resume
              ? 'Continue in your wallet · ' + displayedAmount + ' USDC'
            : activated
              ? 'Submit Deposit'
              : opening && retry
                ? 'Sign setup request again'
                : opening
                  ? 'Waiting for Phoenix…'
                  : 'Sign setup request'}
        </button>
      )}
    </dialog>
  );
}
