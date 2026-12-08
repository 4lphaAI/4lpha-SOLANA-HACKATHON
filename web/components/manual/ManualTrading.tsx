'use client';
import { createContext, useCallback, useContext, useEffect, useImperativeHandle, type Ref, useRef, useState, type ReactNode } from 'react';
import { useWallet } from '../../lib/wallet/WalletProvider';
import {
  api,
  ApiError,
  DepositMessageMismatch,
  preparePath,
  signReviewed,
  signDeposit,
  signWithdrawal,
  type WithdrawPrepared,
  type DepositPrepared,
  accountUsdc,
  walletLogin,
  WalletChangedOrder,
  type WalletOrderSample,
  type Account,
  type Conditional,
  type Draft,
  type Operation,
  type PendingOperation,
  type Prepared,
  type Quote,
} from '../../lib/manual/client';
import './manual.css';
import './ticket-design.css';
import { History } from './History';
import { OrdersTable, PositionsTable } from './AccountTables';
import { OrderReviewModal } from './OrderReview';
import { DEFAULT_SLIPPAGE_BPS } from '../../lib/manual/rates';
import { priceStep, snapTriggers } from '../../lib/manual/tick';
import { ManualAccountNotice } from './ManualAccountNotice';
import { FundingPanel } from './FundingPanel';
import { WithdrawPanel, type WithdrawalStatus } from './WithdrawPanel';
import { OrderFields } from './OrderFields';
import { OrderPreview } from './OrderPreview';
import { TransactionToast } from './TransactionToast';

// The server also stores the outstanding operation, including when browser storage is unavailable.
function savedOperation(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function rememberOperation(key: string, op: string | null) {
  try {
    if (op) localStorage.setItem(key, op);
    else localStorage.removeItem(key);
  } catch {
    /* recovered from the owner session */
  }
}
function readJson<T>(key: string): T | null {
  try {
    const raw = savedOperation(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
function useTrading(fundingOnly: boolean) {
  const wallet = useWallet(),
    owner = wallet.address;
  const [account, setAccount] = useState<Account | null>(null),
    [needLogin, setNeedLogin] = useState(false);
  const [accountIssue, setAccountIssue] = useState<string | null>(null);
  const [fundingOpen, setFundingOpen] = useState(false);
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [quote, setQuote] = useState<{ draft: Draft; quote: Quote } | null>(null);
  // The review popup opens on click; the plane quote fills it in. A newer review or a close voids older replies.
  const [reviewing, setReviewing] = useState<Draft | null>(null),
    [reviewError, setReviewError] = useState('');
  const reviewSeq = useRef(0);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [pending, setPending] = useState<string | null>(null);
  const [result, setResult] = useState<Operation | null>(null),
    [conditions, setConditions] = useState<Conditional[]>([]);
  const [pendingView, setPendingView] = useState<PendingOperation | null>(null);
  const [pollIssue, setPollIssue] = useState('');
  const [fundingStep, setFundingStep] = useState('');
  const [fundingError, setFundingError] = useState('');
  const [blockedDeposit, setBlockedDeposit] = useState<string | null>(null);
  // An operation whose signed bytes never reached the plane: the wallet refused, changed it or never answered.
  const [unsent, setUnsent] = useState<{ operationId: string; since: number } | null>(null);
  const [walletSample, setWalletSample] = useState<WalletOrderSample | null>(null);
  const mounted = useRef(true),
    working = useRef(false),
    revision = useRef(0),
    lastAccount = useRef<Account | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const key = '4lpha.manual.pending.' + owner;
  const refresh = useCallback(async () => {
    if (!owner) return;
    const serial = ++revision.current;
    const current = () => mounted.current && serial === revision.current;
    try {
      const a = await api<Account>('owners/' + owner + '/account');
      if (!current()) return;
      if (a.owner !== owner) throw new Error('Wallet account mismatch.');
      lastAccount.current = a;
      setAccount(a);
      setNeedLogin(false);
      setAccountIssue(null);
      const cond = !fundingOnly && a.triggers.length ? await api<Conditional[]>('manual/conditionals') : [];
      if (current()) setConditions(cond);
      return current() ? a : undefined;
    } catch (e) {
      if (current()) {
        const loginRequired = e instanceof ApiError && e.code === 'unauthorized';
        setNeedLogin(loginRequired);
        // A transient read error (for example a Phoenix 429) keeps the last snapshot on screen; the next refresh
        // replaces it. The plane re-checks every signed action against the chain anyway.
        if (loginRequired || !lastAccount.current || (e instanceof Error && e.message === 'Wallet account mismatch.')) {
          lastAccount.current = null;
          setAccount(null);
          setConditions([]);
          setAccountIssue(loginRequired ? null : e instanceof Error ? e.message : 'Account unavailable.');
        }
      }
    }
  }, [owner, fundingOnly]);
  useEffect(() => {
    if (!owner) return;
    let active = true;
    queueMicrotask(() => {
      if (active) void refresh();
    });
    // Restoring a saved operation is an external store synchronization after hydration.
    const local = savedOperation(key);
    const blocked = savedOperation(key + '.blocked');
    if (blocked) queueMicrotask(() => { if (active) setBlockedDeposit(blocked); });
    const notSent = readJson<{ operationId: string; since: number }>(key + '.unsent');
    const sample = readJson<WalletOrderSample>(key + '.walletSample');
    queueMicrotask(() => {
      if (!active) return;
      if (notSent && typeof notSent.operationId === 'string' && typeof notSent.since === 'number') setUnsent(notSent);
      if (sample?.format === '4lpha-solflare-order-messages-v1' && sample.owner === owner) setWalletSample(sample);
    });
    if (local)
      queueMicrotask(() => {
        if (active) setPending(local);
      });
    const timer = fundingOnly ? undefined : setInterval(() => {
      if (active && !working.current) void refresh();
    }, 10000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [owner, key, refresh, fundingOnly]);
  useEffect(() => {
    if (!account?.owner) return;
    let active = true;
    api<string | null>('manual/pending')
      .then((id) => {
        if (active && id) setPending(id);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [account?.owner]);
  useEffect(() => {
    if (!pending || !owner) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const op = await api<Operation>('operations/' + pending, undefined, AbortSignal.timeout(12000));
        if (!active) return;
        if (op.operationId !== pending) throw new Error('Operation status mismatch.');
        setPollIssue('');
        setPendingView({
          ...op,
          canResumeDeposit: op.kind === 'manual_deposit' && op.status === 'awaiting_signatures' &&
            !!op.deposit && Date.parse(op.deposit.expiresAt) > Date.now(),
        });
        if (['confirmed', 'failed', 'expired'].includes(op.status)) {
          if (op.status === 'confirmed' && op.kind === 'manual_deposit') setFundingOpen(false);
          if (op.status === 'confirmed' && op.kind === 'manual_withdraw') setWithdrawOpen(false);
          setResult(op);
          setPending(null);
          rememberOperation(key, null);
          setUnsent(null);
          rememberOperation(key + '.unsent', null);
          void refresh();
          return;
        }
      } catch (e) {
        if (!active) return;
        if (!working.current && e instanceof ApiError && e.code === 'not_found') {
          setPending(null);
          rememberOperation(key, null);
          setUnsent(null);
          rememberOperation(key + '.unsent', null);
          setPollIssue('');
          return;
        }
        setPollIssue('Status unavailable. Reconnecting…');
      }
      if (active) timer = setTimeout(() => void poll(), 2500);
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [pending, owner, key, refresh]);
  async function run(work: () => Promise<void>, errorTarget: 'ticket' | 'dialog' = 'ticket') {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (e) {
      if (errorTarget === 'dialog') throw e;
      if (mounted.current) setError(e instanceof Error ? e.message : 'Unable to complete this request.');
    } finally {
      working.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  const closeReview = () => {
    reviewSeq.current++;
    setQuote(null);
    setReviewing(null);
    setReviewError('');
  };
  const review = (draft: Draft) =>
    run(async () => {
      const seq = ++reviewSeq.current;
      const current = () => mounted.current && seq === reviewSeq.current;
      setResult(null);
      setQuote(null);
      setReviewError('');
      setReviewing(draft);
      try {
        let q: Quote;
        try {
          q = await api<Quote>('manual/orders/validate', draft);
        } catch (e) {
          // Phoenix 429s clear in about a second: one quiet retry before telling the owner.
          if (!(e instanceof ApiError) || e.code !== 'venue_unavailable') throw e;
          await new Promise((resolve) => setTimeout(resolve, 1200));
          if (!current()) return;
          q = await api<Quote>('manual/orders/validate', draft);
        }
        if (current()) setQuote({ draft, quote: q });
      } catch (e) {
        if (current()) setReviewError(e instanceof Error && e.message ? e.message : 'The quote is unavailable. Try again.');
      }
    });
  const setup = (openDeposit = false) =>
    run(async () => {
      if (!wallet.account) return;
      // The 4lpha session may have started elsewhere on the page (an agent ticket's sign-in): read again before
      // asking the wallet for a second sign-in.
      let verified = needLogin ? await refresh() : undefined;
      if (!mounted.current) return;
      if (!verified) {
        if (needLogin) await walletLogin(wallet.account, () => mounted.current);
        if (!mounted.current) return;
        verified = await refresh();
      }
      if (verified && (openDeposit || (!verified.manualLocked && !verified.depositEnabled))) setFundingOpen(true);
      else if (openDeposit && !verified) throw new Error('Could not verify your Phoenix account. Try again.');
    });
  async function submitWalletOperation<T extends Omit<Prepared, 'slot'>>(
    prepare: (id: string) => Promise<T>,
    approve: (p: T) => Promise<{ wire: string }>,
    onSubmit?: () => void,
    requestId: string = crypto.randomUUID(),
  ) {
    const operationId = 'manual_' + requestId;
    rememberOperation(key, operationId);
    if (pending !== operationId) setPendingView(null);
    setPollIssue('');
    let prepared = false,
      submitted = false;
    try {
      const p = await prepare(requestId);
      prepared = true;
      if (!mounted.current || p.operationId !== operationId) throw new Error('Order request changed.');
      setPending(operationId);
      const signed = await approve(p);
      if (!mounted.current) return;
      onSubmit?.();
      submitted = true;
      await api('manual/submit', { operationId, wire: signed.wire }, AbortSignal.timeout(30000));
      closeReview();
    } catch (e) {
      if (mounted.current) {
        closeReview();
        if (!prepared && pending !== operationId && e instanceof ApiError && e.code === 'validation_failed') {
          rememberOperation(key, null);
        } else {
          setPending(operationId);
          // Still locked until the plane settles it at expiry, but the screen says nothing was sent.
          if (prepared && !submitted) {
            const mark = { operationId, since: Date.now() };
            setUnsent(mark);
            rememberOperation(key + '.unsent', JSON.stringify(mark));
          }
        }
        if (e instanceof WalletChangedOrder) {
          setWalletSample(e.sample);
          rememberOperation(key + '.walletSample', JSON.stringify(e.sample));
        }
      }
      throw e;
    }
  }
  const sign = () =>
    run(async () => {
      const signer = wallet.account;
      if (!signer || !quote || pending || !quote.quote.enabled || !account || account.manualLocked) return;
      await submitWalletOperation(
        (id) =>
          api<Prepared>(preparePath(quote.draft), {
            draft: quote.draft,
            ticket: quote.quote.ticket,
            trigger: quote.quote.trigger,
            expires: quote.quote.expires,
            proof: quote.quote.proof,
            // The review card displayed Solflare's possible extra fee before Sign.
            feeShown: quote.quote.walletAssertions === true,
            requestId: id,
          }),
        (p) => signReviewed(signer, p, quote.quote, () => mounted.current),
      );
    });
  const deposit = (amount: string, amountMicro: string, stillOpen: () => boolean, resumeId?: string, feeShown = false) =>
    run(async () => {
      const signer = wallet.account;
      if (!signer || needLogin || account?.manualLocked) return;
      if (resumeId) {
        if (blockedDeposit === resumeId || pending !== resumeId || pendingView?.operationId !== resumeId || pendingView.kind !== 'manual_deposit' ||
          pendingView.status !== 'awaiting_signatures' || pendingView.deposit?.amountMicro !== amountMicro ||
          !(Date.parse(pendingView.deposit.expiresAt) > Date.now())) return;
      } else if (pending) return;
      setResult(null);
      closeReview();
      setFundingError('');
      setFundingStep('Preparing deposit…');
      try {
        await submitWalletOperation(
          (id) => api<DepositPrepared>('manual/funding/prepare', { amount, requestId: id }, AbortSignal.timeout(30000)),
          (p) => {
            setFundingStep('Checking deposit…');
            return signDeposit(signer, { ...p, walletAssertions: p.walletAssertions === true && feeShown }, amountMicro, () => mounted.current && stillOpen(),
              () => setFundingStep('Waiting for the signed transaction from your wallet…'));
          },
          () => setFundingStep('Sending signed deposit…'),
          resumeId?.slice('manual_'.length),
        );
      } catch (e) {
        if (e instanceof DepositMessageMismatch && mounted.current) {
          setBlockedDeposit(e.operationId);
          rememberOperation(key + '.blocked', e.operationId);
        }
        if (mounted.current) setFundingError(e instanceof Error && e.message ? e.message : 'Your wallet did not return the signed deposit.');
      } finally {
        if (mounted.current) setFundingStep('');
      }
    }, 'dialog');
  const withdraw = (amount: string, micro: string, status: WithdrawalStatus, stillOpen: () => boolean) => run(async () => {
    const signer = wallet.account;
    if (!signer || signer.address !== status.owner || pending || !stillOpen()) throw Error('Withdrawal request changed.');
    setResult(null); setFundingStep('Preparing withdrawal…');
    try {
      await submitWalletOperation(
        id => api<WithdrawPrepared>('manual/funding/withdraw/prepare', { amount, feeMicro: status.feeMicro, feeShown: status.walletAssertions, requestId: id }, AbortSignal.timeout(30000)),
        p => {
          setFundingStep('Checking withdrawal…');
          return signWithdrawal(signer, p, micro, status.feeMicro, () => mounted.current && stillOpen(), status.walletAssertions,
            () => setFundingStep('Waiting for your wallet…'));
        },
        () => setFundingStep('Sending signed withdrawal…'),
      );
    } finally { if (mounted.current) setFundingStep(''); }
  }, 'dialog');
  return {
    withdraw, withdrawOpen, setWithdrawOpen,
    openWithdrawal: () => { setResult(null); setWithdrawOpen(true); },
    wallet,
    account,
    accountIssue,
    conditions,
    quote,
    busy,
    error,
    pending,
    pendingView: pendingView?.operationId === pending ? pendingView : null,
    unsentSince: unsent && unsent.operationId === pending ? unsent.since : null,
    walletSample,
    dismissSample: () => {
      setWalletSample(null);
      rememberOperation(key + '.walletSample', null);
    },
    pollIssue,
    fundingStep,
    fundingError,
    blockedDeposit,
    result,
    needLogin,
    refresh,
    setup,
    fundingOpen,
    setFundingOpen,
    review,
    sign,
    deposit,
    reviewing,
    reviewError,
    reset: closeReview,
  };
}
const Trading = createContext<ReturnType<typeof useTrading> | null>(null);
function BoundProvider({ children, fundingOnly }: { children: ReactNode; fundingOnly: boolean }) {
  const value = useTrading(fundingOnly);
  return <Trading.Provider value={value}>{children}
    {value.result?.status === 'confirmed' && <TransactionToast key={value.result.operationId} operation={value.result} />}
  </Trading.Provider>;
}
export function ManualProvider({ children, fundingOnly = false }: { children: ReactNode; fundingOnly?: boolean }) {
  const { address } = useWallet();
  return <BoundProvider key={address ?? 'disconnected'} fundingOnly={fundingOnly}>{children}</BoundProvider>;
}
const useManual = () => useContext(Trading)!;
/**
 * The deposit popup's entry points. Default: the account card's "Deposit USDC" once deposits are on. setupEntry: the
 * agent tickets' main button while the wallet has no Phoenix account, the same "Setup Phoenix Account" step as the
 * Trade ticket (FundingPanel registers the account and takes the first deposit). accountEntry: Deposit and Withdraw.
 */
export function FundingControl({ accountEntry = false, setupEntry = false }: { accountEntry?: boolean; setupEntry?: boolean } = {}) {
  const m = useManual();
  const activated = m.account?.depositEnabled === true;
  return (
    <>
      {setupEntry ? <>
        <button type="button" className="grid-start" aria-haspopup="dialog" data-grid-setup=""
          disabled={m.busy || !!m.pending || !!m.account?.manualLocked || (!m.needLogin && !m.account)}
          onClick={() => {
            if (!m.wallet.account) m.wallet.openModal();
            else void m.setup();
          }}>{m.busy ? 'Working…' : 'Setup Phoenix Account'}</button>
        {m.error && <small className="grid-error" role="alert">{m.error}</small>}
      </> : accountEntry ? <>
        <button type="button" className="fl-btn fl-btn--primary fl-btn--sm" aria-haspopup="dialog"
          disabled={m.busy || (!!m.wallet.address && !m.needLogin && !m.account && !m.accountIssue)}
          onClick={() => {
            if (!m.wallet.account) m.wallet.openModal();
            else void m.setup(true);
          }}>{m.busy ? 'Working…' : 'Deposit'}</button>
        <button type="button" className="fl-btn fl-btn--secondary fl-btn--sm" aria-haspopup="dialog"
          disabled={m.busy}
          onClick={() => { if (!m.wallet.account) m.wallet.openModal(); else m.openWithdrawal(); }}>Withdraw</button>
        {m.withdrawOpen && m.wallet.account && <WithdrawPanel wallet={m.wallet.account} onSignedIn={() => { void m.refresh(); }}
          dismiss={() => m.setWithdrawOpen(false)} submit={m.withdraw} pending={m.pending} busy={m.busy}
          step={m.fundingStep} pollIssue={m.pollIssue} result={m.result}/>}
        {m.error && <small role="alert">{m.error}</small>}
      </> : activated && (
        <button
          type="button"
          className="fl-btn fl-btn--secondary fl-btn--sm"
          disabled={m.busy}
          onClick={() => m.setFundingOpen(true)}
        >
          Deposit USDC
        </button>
      )}
      {m.fundingOpen && m.wallet.account && !m.needLogin && (
        <FundingPanel
          wallet={m.wallet.account}
          initialActivated={activated}
          dismiss={() => m.setFundingOpen(false)}
          deposit={m.deposit}
          busy={m.busy}
          pending={m.pending}
          pendingView={m.pendingView}
          pollIssue={m.pollIssue}
          step={m.fundingStep}
          depositError={m.fundingError}
          blocked={!!m.pending && m.pending === m.blockedDeposit}
          result={m.result}
        />
      )}
    </>
  );
}
export function ManualStatus() {
  const { account } = useManual();
  return (
    <span className="fl-status">
      {account
        ? account.manualLocked
          ? 'Manual trading locked'
          : 'Owner-controlled account'
        : 'Account not verified'}
    </span>
  );
}
// Fail-closed: a signed copy may exist in the wallet, so the plane keeps the ticket locked until the request
// expires on Solana and its reconciler confirms nothing landed. This only tells the owner what is happening.
function UnsentNotice({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const s = Math.max(0, Math.floor((now - since) / 1000));
  return (
    <p role="status">
      Nothing was sent. The ticket unlocks once this signing request has expired on Solana, usually within 2 to 3
      minutes ({Math.floor(s / 60)}:{String(s % 60).padStart(2, '0')}).
    </p>
  );
}
const blank = (symbol: string): Draft => ({
  symbol,
  action: 'order',
  side: 'buy',
  type: 'market',
  margin: '',
  leverage: 1,
  limitPrice: null,
  stopLoss: null,
  takeProfit: null,
  slippageBps: DEFAULT_SLIPPAGE_BPS,
  id: null,
  postOnly: false,
});
type TicketSetup = { side: "long" | "short"; entry: string; sl: string; tp: string };
/** A chat order (code-computed numbers) for the owner to review here and sign in Solflare (ruling 11). */
type TicketOrder = { side: "long" | "short"; type: "market" | "limit"; margin: string; leverage: number; limitPrice: string | null; stopLoss: string | null; takeProfit: string | null };

export function ManualTicket({
  ref,
  active,
  symbol,
  mark,
  maxLeverage,
  takerFeeBps = null,
  maxOrderFeeBps,
  tickSize = null,
  lotDecimals = null,
  onError,
}: {
  ref?: Ref<{ applySetup: (setup: TicketSetup) => void; applyOrder: (order: TicketOrder, opts?: { autoSign?: boolean; review?: boolean }) => void }>;
  active: boolean;
  symbol: string;
  mark: number | null;
  maxLeverage: number | null;
  takerFeeBps?: number | null;
  maxOrderFeeBps: number | null;
  /** Phoenix's tickSize and base lot decimals: stop and take-profit prices go onto this price step. */
  tickSize?: number | null;
  lotDecimals?: number | null;
  /** Called when an error is written on the ticket while it is not shown (a chat order's signing step). */
  onError?: () => void;
}) {
  const m = useManual(),
    [form, setForm] = useState(() => blank(symbol));
  const edit = (patch: Partial<Draft>) => {
    setForm((f) => ({ ...f, ...patch }));
    m.reset();
  };
  const step = priceStep(tickSize, lotDecimals);
  useImperativeHandle(ref, () => ({
    applySetup(setup) {
      edit(snapTriggers({ type: 'limit' as const, side: setup.side === 'long' ? 'buy' : 'sell', limitPrice: setup.entry,
        takeProfit: setup.tp, stopLoss: setup.sl }, step));
    },
    applyOrder(o, opts) {
      // Chat stops come from a percent (42827.40 on BTC): onto the market's price step, or the plane refuses them.
      const patch: Partial<Draft> = snapTriggers({ action: 'order', side: o.side === 'long' ? 'buy' : 'sell', type: o.type, margin: o.margin,
        leverage: Math.max(1, Math.round(o.leverage)), limitPrice: o.type === 'limit' ? o.limitPrice : null, stopLoss: o.stopLoss, takeProfit: o.takeProfit } as const, step);
      edit(patch);
      // From chat: open the review at once (review), and with Full access also sign when it allows (autoSign).
      if (!opts?.autoSign && !opts?.review) return;
      // Full access (operator, 2026-12-07): get the plane's quote now and, when it allows signing, open Solflare
      // without the Sign click. The owner still approves in the wallet; any refusal leaves the review popup open.
      const draft: Draft = { ...form, ...patch, symbol };
      autoSignFor.current = opts?.autoSign ? draft : null;
      void m.review(draft);
    },
  }));
  const allowed = ['SOL', 'BTC', 'ETH', 'HYPE'].includes(symbol);
  const needsSetup = !!m.wallet.address && (m.needLogin || !m.account?.depositEnabled);
  const disabled = m.busy || Boolean(m.pending) || Boolean(m.account?.manualLocked);
  const q = m.quote?.quote;
  // Full access auto-sign: once, for the draft it was asked for, and only when the review popup would allow Sign.
  const autoSignFor = useRef<Draft | null>(null);
  useEffect(() => {
    const want = autoSignFor.current;
    if (!want) return;
    if (m.reviewError) { autoSignFor.current = null; return; }
    const quoted = m.quote;
    if (!quoted || quoted.draft !== want) return;
    // The review run still holds busy for a moment after its quote lands: wait for it to clear.
    if (m.busy) return;
    autoSignFor.current = null;
    if (allowed && !disabled && quoted.quote.enabled && m.account?.depositEnabled) void m.sign();
  }, [m.quote, m.reviewError, m.busy, allowed, disabled, m.account?.depositEnabled, m]);
  // A chat order keeps the chat tab in front; an error written on the ticket brings the ticket forward.
  const ticketError = m.error;
  useEffect(() => {
    if (ticketError && !active) onError?.();
  }, [ticketError, active, onError]);
  return (
    <div className="manual-ticket">
      <section className="ticket-card" aria-label="Manual order">
        <OrderFields
          form={form}
          edit={edit}
          disabled={disabled}
          maxLeverage={maxLeverage}
          available={m.account ? accountUsdc(m.account.availableMicro) : '--'}
          availableMicro={m.account?.availableMicro ?? null}
          feeRate={maxOrderFeeBps}
          mark={mark}
          onDeposit={m.account?.depositEnabled && !m.needLogin ? () => m.setFundingOpen(true) : undefined}
        />
        <OrderPreview
          form={form}
          account={m.account}
          reviewed={q ?? null}
          allowed={allowed && active}
          disabled={disabled}
          canReview={!!m.account?.depositEnabled && allowed}
          onReview={(side) => {
            const d = snapTriggers({ ...form, side }, step);
            if (d.stopLoss !== form.stopLoss || d.takeProfit !== form.takeProfit)
              setForm((f) => ({ ...f, stopLoss: d.stopLoss, takeProfit: d.takeProfit }));
            void m.review(d);
          }}
          entryAction={
            (!m.wallet.address || needsSetup) && (
              <button
                type="button"
                className="fl-btn fl-btn--primary fl-btn--block ticket-entry"
                disabled={
                  m.busy ||
                  (!!m.wallet.address && !m.needLogin && (!m.account || !!m.account.manualLocked || !!m.pending))
                }
                onClick={() => {
                  if (!m.wallet.address) m.wallet.openModal();
                  else void m.setup();
                }}
              >
                {m.busy ? 'Working…' : m.wallet.address ? 'Setup Phoenix Account' : 'Connect wallet'}
              </button>
            )
          }
          takerFeeBps={takerFeeBps}
        />
        <ManualAccountNotice account={m.account} />
        {!allowed && <p>Manual orders are available on SOL, BTC, ETH and HYPE.</p>}
        {(m.reviewing || q) && (
          <OrderReviewModal
            quote={q ?? null}
            draft={m.quote?.draft ?? m.reviewing ?? undefined}
            busy={m.busy && !!q}
            error={m.reviewError}
            canSign={!!q && !disabled && q.enabled && !!m.account?.depositEnabled}
            onRetry={() => { if (m.reviewing) void m.review(m.reviewing); }}
            onSign={() => void m.sign()}
            onClose={m.reset}
          />
        )}
        {(m.error || m.accountIssue) && <p role="alert">{m.error || m.accountIssue}</p>}
        {m.walletSample && (
          <p className="manual-sample">
            <a
              download={'4lpha-solflare-order-' + m.walletSample.operationId + '.json'}
              href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(m.walletSample, null, 2))}
            >
              Save wallet sample
            </a>{' '}
            (unsigned messages only){' '}
            <button type="button" className="fl-btn fl-btn--ghost fl-btn--sm" onClick={m.dismissSample}>
              Dismiss
            </button>
          </p>
        )}
        {m.pending &&
          (m.unsentSince !== null ? (
            <UnsentNotice since={m.unsentSince} />
          ) : (
            <p role="status">Checking this order on Solana. You can return to this tab for the result.</p>
          ))}
        {m.result && m.result.status !== 'confirmed' && (
          <p role="status">
            {m.result.observed?.orderNeedsReview === true
              ? 'This order may have filled more than once. Check your positions before anything else. Manual trading is paused until it is reviewed.'
              : m.result.status === 'expired'
                ? 'Nothing landed before the transaction expired. Review the order again to retry.'
                : 'Transaction ' + m.result.status + '.'}{' '}
            {m.result.transactions[0]?.signature && (
              <a
                href={'https://solscan.io/tx/' + m.result.transactions[0].signature}
                target="_blank"
                rel="noreferrer"
              >
                View on Solscan
              </a>
            )}
          </p>
        )}
      </section>
    </div>
  );
}
export function PhoenixAccountCard() {
  const m = useManual();
  // Collapsed to its heading when the screen opens (operator, 2026-12-07); the toggle shows every figure.
  const [details,setDetails] = useState(false);
  return (
    <section aria-label="Your Phoenix account" className="ticket-account">
      <div className="ticket-account-heading">
          <button className="ticket-account-toggle" type="button" aria-expanded={details} title="Show or hide account details"
            onClick={()=>setDetails(v=>!v)}><img src="/assets/design/phoenix.png" alt="" width={14} height={14} />Your Phoenix account <span aria-hidden="true">{details?'▴':'▾'}</span></button>
        <FundingControl />
      </div>
      {details ? <dl>
        {(
          [
            ['Account equity', m.account?.equityMicro],
            ['Available margin', m.account?.availableMicro],
            ['Initial margin',m.account?.initialMarginMicro],
            ['Maintenance margin',m.account?.maintenanceMarginMicro],
          ] as const
        ).map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value == null ? '--' : accountUsdc(value) + ' USDC'}</dd>
          </div>
        ))}
      </dl> : null}
    </section>
  );
}
export function ManualActivity({ tab, onReview }: { tab: string; onReview: () => void }) {
  const m = useManual(),
    a = m.account;
  if (!a) return <div className="manual-activity">Connect and sign in to view your Phoenix account.</div>;
  const act = (symbol: string, action: Draft['action'], id: string | null = null) => {
    onReview();
    void m.review({ ...blank(symbol), action, id });
  };
  const blocked = m.busy || !!m.pending || a.manualLocked;
  return (
    <div className="manual-activity">
      {tab === 'positions' ? (
        <PositionsTable account={a} blocked={blocked} onClose={(symbol) => act(symbol, 'close')} />
      ) : tab === 'orders' ? (
        <OrdersTable
          account={a}
          conditions={m.conditions}
          blocked={blocked}
          onCancel={(symbol, id) => act(symbol, 'cancel', id)}
          onCancelGroup={(symbol, id) => act(symbol, 'cancelTrigger', id)}
        />
      ) : (
        <History key={a.owner + tab} tab={tab} owner={a.owner} />
      )}
    </div>
  );
}
