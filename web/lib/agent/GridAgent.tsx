"use client";
// The agents' real path in the agent screens (Grid, Arbitrage): validation by the plane, the account pre-checks, the
// review, the owner's signature in Solflare, and the agents table with Pause, Resume, Stop, Withdraw and Revoke (and,
// for Arbitrage, the owner-signed swaps). Every number that reaches a transaction comes from the plane and is checked
// twice (browser and web server) before the wallet is asked; the signed bytes must equal the reviewed ones.
import { createContext, useContext, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useWallet } from '../wallet/WalletProvider';
import { walletLogin } from '../manual/client';
import { AgentApiError, createAgentClient, serverIntent, signInWallet, WalletChangedTransaction, type AgentClient } from './client';
import { pctText, usdcText } from './draft';
import { localPending, OperationOpen, pollOperation, runOwnerOperation, type FlowStep, type SavedOperation } from './flow';
import { OwnerCheckError } from './message';
import type { ActivityItem, AgentView, FieldError, GridDraftInput, GridValidation, OperationView, OwnerAccount, OwnerReview, PreparedOperation, WalletBalances } from './types';
import { AgentsTable } from './AgentsTable';
import { GridHireReview, OwnerOpReview, ReviewModal, SwapReview } from './ReviewModal';
import { PHOENIX_SIGN_IN_COPY, PHOENIX_SIGN_IN_DETAIL, phoenixSignIn, type PhoenixSessionStatus } from './phoenixSession';
import { isSwapKind } from './swap';

export const client: AgentClient = createAgentClient();

// One poller per saved operation for the whole page, shared by both panels.
const listeners = new Set<() => void>();
const polling = new Set<string>();
/** The outcome of an operation resumed after a reload, shown once by the agents panel. */
let resumed: { kind: string; view: OperationView | null } | null = null;
/**
 * Owner swaps without an extra click (operator, 2026-12-07): after a confirmed Arbitrage start the swap in, after Stop
 * the swap back. The agents panel prepares that swap and opens the wallet as soon as the agent waits for it; the owner
 * still reviews it and signs in Solflare (closing the wallet or the popup cancels it), and the server checks are unchanged.
 */
type AutoSwap = { readonly kind: 'swap_in' | 'swap_out'; readonly agentId: string | null; readonly until: number };
let autoSwap: AutoSwap | null = null;
const AUTO_SWAP_MS = 5 * 60_000;
/** Smart Switch swap offers already opened by themselves in this page (agent, kind, offer deadline). */
const offeredSwaps = new Set<string>();
export function queueAutoSwap(kind: AutoSwap['kind'], agentId: string | null, now = Date.now()) {
  autoSwap = { kind, agentId, until: now + AUTO_SWAP_MS };
  notify();
}
/** A refusal that can pass on a later try while the agent gets ready (worker beat, Phoenix data, an open action). */
function retriable(e: unknown) {
  return e instanceof AgentApiError && (e.status === 409 || e.status === 429 || e.status >= 500 ||
    ['worker_not_ready', 'venue_unavailable', 'operation_pending', 'swap_cooldown', 'market_not_ready'].includes(e.code ?? ''));
}
function notify() {
  for (const l of listeners) l();
}
function usePendingVersion() {
  const [v, setV] = useState(0);
  useEffect(() => {
    const l = () => setV((x) => x + 1);
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  }, []);
  return v;
}
function ensurePolling(owner: string, saved: SavedOperation, onStep?: (s: FlowStep) => void) {
  if (polling.has(saved.operationId)) return;
  polling.add(saved.operationId);
  const store = localPending(owner);
  const deps = {
    store,
    operation: (id: string) => client.operation(id),
    confirm: (op: SavedOperation) => client.confirm(op.kind, op.agentId, op.operationId, op.txId, op.signature),
    onStep,
  };
  void deps.confirm(saved).catch(() => undefined)
    .then(() => pollOperation(deps, saved))
    .then((view) => {
      resumed = { kind: saved.kind, view };
    })
    .finally(() => {
      polling.delete(saved.operationId);
      notify();
    });
}

export function errorText(e: unknown): string {
  if (e instanceof OwnerCheckError) return 'Independent verification failed (' + e.message + '). Nothing was sent.';
  if (e instanceof WalletChangedTransaction || e instanceof OperationOpen) return e.message;
  if (e instanceof AgentApiError) {
    const fields = e.fieldErrors.map((f) => f.message).filter(Boolean);
    return [e.message, ...fields].join(' ');
  }
  const text = e instanceof Error ? e.message : String(e);
  if (/reject|denied|cancel|declin/i.test(text)) return 'You closed the wallet request. Nothing was signed.';
  return text || 'Something went wrong. Nothing was sent.';
}

export function stepText(s: FlowStep | null): string {
  if (!s) return '';
  if (s.step === 'preparing') return 'Preparing the transaction...';
  if (s.step === 'checking') return 'Checking the transaction independently...';
  if (s.step === 'wallet') return 'Approve in your wallet. Nothing is sent until you sign.';
  if (s.step === 'sending') return 'Sending the signed transaction...';
  return s.status === 'confirmed' ? 'Confirmed on Solana.' : 'Waiting for Solana to finalize (about 30 seconds)...';
}

export function resultText(kind: string, view: OperationView | null): string {
  if (!view) return 'Still checking Solana. This page keeps the action open: do not sign again.';
  if (view.status === 'confirmed') {
    if (kind === 'deploy') return 'Agent hired.';
    if (kind === 'swap_in') return 'Swap landed. The agent is opening the short of the same size.';
    if (kind === 'swap_out') return 'Swap back landed. The agent is closing the short; then you can withdraw.';
    if (kind === 'withdraw') return 'Withdrawn to your wallet. The trading permission is back with your wallet.';
    return 'The trading permission is back with your wallet.';
  }
  if (view.status === 'expired') return 'The transaction expired without landing. Nothing changed. You can start again.';
  return 'The transaction failed on Solana. Check the activity, then try again.';
}

/** The owner's 4lpha session and main account, as the Manual ticket reads them. */
function useOwnerAccount(address: string | null) {
  const [account, setAccount] = useState<OwnerAccount | null>(null);
  const [balances, setBalances] = useState<WalletBalances | null>(null);
  const [needLogin, setNeedLogin] = useState(false);
  const [issue, setIssue] = useState<string | null>(null);
  const serial = useRef(0);
  const refresh = useCallback(async () => {
    if (!address) return;
    const mine = ++serial.current;
    try {
      const [a, b] = await Promise.all([client.account(address), client.balances(address).catch(() => null)]);
      if (mine !== serial.current) return;
      if (a.owner !== address) throw new Error('Wallet account mismatch.');
      setAccount(a);
      setBalances(b);
      setNeedLogin(false);
      setIssue(null);
    } catch (e) {
      if (mine !== serial.current) return;
      setAccount(null);
      const login = e instanceof AgentApiError && (e.code === 'unauthorized' || e.status === 401);
      setNeedLogin(login);
      setIssue(login ? null : errorText(e));
    }
  }, [address]);
  useEffect(() => {
    let live = true;
    queueMicrotask(() => {
      if (live) void refresh();
    });
    // A deposit made in the popup (or on phoenix.trade) shows up without a reload.
    const t = setInterval(() => {
      if (live && (typeof document === 'undefined' || document.visibilityState === 'visible')) void refresh();
    }, 15_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [refresh]);
  return { account, balances, needLogin, issue, refresh };
}

const errorStyle = { fontSize: '12px', color: 'var(--loss)', lineHeight: 1.45 } as const;

export const AGENT_LOCK_TEXT = 'An agent already holds the trading permission for this account. Stop it first.';

/** Pre-checks before a start: what blocks it, in plain words, or null. */
export function deployBlock(account: OwnerAccount | null, balances: WalletBalances | null, pending: SavedOperation | null): string | null {
  if (pending) return 'An earlier action is still being checked on Solana. Wait for it before signing again.';
  if (!account) return null;
  if (!account.registered) return 'Your wallet has no Phoenix account yet. Use Setup Phoenix Account below, then deposit USDC.';
  // An active agent must be stopped; a stopped one still holds the permission until Withdraw or Revoke (README section 12).
  if (account.lockedByAgentId) return AGENT_LOCK_TEXT;
  if (account.manualLocked) return 'The last agent still holds the trading permission. Withdraw or Revoke it in History first.';
  // Demo Mode: each agent has an account of its own, so open positions in the main account do not block a start.
  if (!account.demo && (account.positions.length || account.orders.length || account.triggers.length)) {
    return 'Your main Phoenix account has open positions, orders or triggers. Close them first: the agent needs an empty main account.';
  }
  if (balances && BigInt(balances.solLamports) < BigInt(balances.minSolLamportsToStart)) {
    return 'Your wallet needs at least ' + (Number(balances.minSolLamportsToStart) / 1e9).toFixed(3) + ' SOL for the network fee and account rent.';
  }
  return null;
}

/** The estimate rows the plane adds once it validates the setting (Trade ticket style: label, value, tone). */
export function planeRows(v: Extract<GridValidation, { ok: true }>): [string, string, string?][] {
  const e = v.estimate;
  return [
    ['Qty per order', e.qtyPerOrder + ' ' + v.normalized.market],
    ['Orders', e.buyOrders + ' buys · ' + e.sellOrders + ' sells'],
    ['Stops', e.stopLowerPrice + ' / ' + e.stopUpperPrice, 'grid-loss'],
    ['Loss at stop, ex. funding', usdcText(e.worstLossAtStopMicro) + ' USDC (' + pctText(e.worstLossAtStopShare) + ')', 'grid-loss'],
  ];
}

/** The smallest amount the plane accepts for this setting, from its answer, or null. */
export function planeMinimum(v: GridValidation | null): string | null {
  if (!v) return null;
  if (v.ok) return v.minimums.amountMicro;
  return v.errors.find((e) => e.field === 'amountMicro' && e.nearestValid)?.nearestValid ?? null;
}

function MetricsTable({ head, rows }: { head: string; rows: readonly (readonly [string, string, string?])[] }) {
  return (
    <table className="ticket-metrics" aria-label={head}>
      <thead><tr><th scope="col">{head}</th><th scope="col" /></tr></thead>
      <tbody>
        {rows.map(([label, value, tone]) => (
          <tr key={label}><th scope="row">{label}</th><td className={tone ?? (value.startsWith('-') ? 'grid-loss' : undefined)}>{value}</td></tr>
        ))}
      </tbody>
    </table>
  );
}

/** The shared hire path: plane validation, pre-checks, review popup, signing. One adapter per strategy. */
type OkOf<V> = Extract<V, { readonly ok: true }>;
export interface DeployAdapter<V extends { readonly ok: boolean }> {
  readonly testId: string;
  /** The card's accessible name, for example "Grid agent". */
  readonly label: string;
  readonly title: string;
  /** The start's swap preference the browser and server checks require (on for Arbitrage, off for Grid). */
  readonly swapsEnabled: boolean;
  /** Arbitrage: the owner's Phoenix sign-in comes before the start (Phoenix builds the swaps for that session). */
  readonly phoenixSession: boolean;
  /** Whether the swap in follows the start at once (default: phoenixSession). Smart Switch offers it later, when the rules pick Arbitrage. */
  readonly swapAfterStart?: boolean;
  /**
   * Futures DCA: an active agent's lock is not written under the form; the start stays disabled and its button carries
   * the reason as a tooltip (operator, 2026-12-07).
   */
  readonly quietAgentLock?: boolean;
  readonly feeRow: readonly [string, string];
  validate(draft: unknown, signal: AbortSignal): Promise<V>;
  minimum(v: V | null): string | null;
  /** The estimate table once the plane accepted the setting (form rows merged in). */
  rows(ok: OkOf<V>, formRows: readonly (readonly [string, string])[]): readonly (readonly [string, string, string?])[];
  /** A reason the plane's answer itself blocks the start, or null. */
  block?(ok: OkOf<V>): string | null;
  prepare(ok: OkOf<V>): Promise<PreparedOperation>;
  amountMicro(ok: OkOf<V>): string;
  review(ok: OkOf<V>, prepared: PreparedOperation): ReactNode;
}

const GRID_ADAPTER: DeployAdapter<GridValidation> = {
  testId: 'grid-deploy', label: 'Grid agent', title: 'Hire Grid agent', swapsEnabled: false, phoenixSession: false, feeRow: ['Maker fee rate', '0.005%'],
  validate: (draft, signal) => client.validateGrid(draft as GridDraftInput, signal),
  minimum: planeMinimum,
  rows: (ok, formRows) => [...formRows.filter(([label]) => label !== 'Qty per order'), ...planeRows(ok)],
  prepare: (ok) => client.prepareDeploy(ok.normalized),
  amountMicro: (ok) => ok.normalized.amountMicro,
  review: (ok, prepared) => <GridHireReview v={ok} prepared={prepared} />,
};

export interface DeployPanelProps<D> {
  draft: D | null; formHint: string | null;
  /** The form already shows formHint next to its field: it still blocks the start but is not repeated here. */
  formHintShown?: boolean;
  /** The form's own estimate rows (code-computed, display only). */
  rows?: readonly (readonly [string, string])[];
  /** The form fields, drawn inside the same card (the Manual tab); AI mode passes none. */
  fields?: ReactNode;
  /** Reports the USDC already in the Phoenix account and the plane's minimum amount for this setting. */
  onStatus?: (s: { phoenixMicro: string | null; minimumMicro: string | null }) => void;
  depositHref?: string;
  /** The account card's deposit control (the Trade popup's FundingControl); a link to the Manual tab otherwise. */
  accountAction?: ReactNode;
  /** The main button while the wallet has no Phoenix account (the Trade popup's setup step); Hire Now otherwise. */
  setupAction?: ReactNode;
}

/** Validation, pre-checks, review and signing for a new Grid agent. Replaces the old front-end simulation. */
export function GridDeployPanel(props: DeployPanelProps<GridDraftInput>) {
  return <DeployPanel adapter={GRID_ADAPTER} {...props} />;
}

export function DeployPanel<V extends { readonly ok: boolean }>({ adapter, draft, formHint, formHintShown = false, rows = [], fields, onStatus, depositHref = '/trade/sol/manual', accountAction, setupAction }:
  DeployPanelProps<unknown> & { adapter: DeployAdapter<V> }) {
  const wallet = useWallet();
  const owner = wallet.address;
  const { account, balances, needLogin, issue, refresh } = useOwnerAccount(owner);
  usePendingVersion();
  const pending = owner ? localPending(owner).load() : null;
  const [validation, setValidation] = useState<V | null>(null);
  const [validationIssue, setValidationIssue] = useState<string | null>(null);
  const [validating, setValidating] = useState(false);
  const [review, setReview] = useState<PreparedOperation | null>(null);
  const [step, setStep] = useState<FlowStep | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: 'ok' | 'error' } | null>(null);
  const [open, setOpen] = useState(false);
  const [prepareError, setPrepareError] = useState<string | null>(null);
  const [session, setSession] = useState<PhoenixSessionStatus | null>(null);
  const [sessionTick, setSessionTick] = useState(0);
  const [sessionIssue, setSessionIssue] = useState<string | null>(null);
  const prepareSeq = useRef(0);
  const [clock, setClock] = useState(() => Date.now());
  const mounted = useRef(true);
  const draftKey = draft ? JSON.stringify(draft) : '';

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (owner && pending && !polling.has(pending.operationId)) ensurePolling(owner, pending, (s) => mounted.current && setStep(s));
  }, [owner, pending]);
  useEffect(() => {
    if (!review) return;
    const t = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(t);
  }, [review]);
  // Arbitrage: the owner's Phoenix sign-in, read once the 4lpha session is there.
  const signedIn = !!account;
  useEffect(() => {
    if (!adapter.phoenixSession || !owner || !signedIn) return;
    let live = true;
    client.phoenixSession()
      .then((s) => { if (live) { setSession(s.status); setSessionIssue(null); } })
      .catch((e) => {
        if (!live) return;
        const off = e instanceof AgentApiError && (e.status === 501 || e.status === 503);
        setSession(off ? 'unavailable' : null);
        // Anything else is shown, so the disabled sign-in button has its reason.
        setSessionIssue(off ? null : 'The Phoenix sign-in status could not be read: ' + errorText(e));
      });
    return () => {
      live = false;
    };
  }, [adapter.phoenixSession, owner, signedIn, sessionTick]);

  // Debounced validation by the plane whenever the draft changes.
  useEffect(() => {
    const ctl = new AbortController();
    const parsed: unknown = draftKey ? JSON.parse(draftKey) : null;
    const t = setTimeout(async () => {
      if (!parsed) {
        setValidation(null);
        setValidationIssue(null);
        return;
      }
      setValidating(true);
      try {
        const v = await adapter.validate(parsed, ctl.signal);
        if (!ctl.signal.aborted) {
          setValidation(v);
          setValidationIssue(null);
        }
      } catch (e) {
        if (!ctl.signal.aborted) {
          setValidation(null);
          setValidationIssue(errorText(e));
        }
      } finally {
        if (!ctl.signal.aborted) setValidating(false);
      }
    }, 450);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [draftKey, adapter.validate]); // eslint-disable-line react-hooks/exhaustive-deps
  // A changed setting invalidates a prepared review.
  useEffect(() => {
    queueMicrotask(() => {
      prepareSeq.current++;
      setReview(null);
      setOpen(false);
    });
  }, [draftKey]);

  const ok = validation?.ok ? (validation as OkOf<V>) : null;
  const block = formHint ?? deployBlock(account, balances, pending) ?? (ok && adapter.block ? adapter.block(ok) : null);
  const quietLock = !!adapter.quietAgentLock && block === AGENT_LOCK_TEXT;
  const expired = review ? clock >= Date.parse(review.expiresAt) : false;

  // Opens the review at once, as the Trade ticket does; the plane's prepared transaction fills it in.
  const prepare = async () => {
    if (!ok || !owner) return;
    const mine = ++prepareSeq.current;
    setOpen(true);
    setReview(null);
    setPrepareError(null);
    setBusy(true);
    setMessage(null);
    try {
      const p = await adapter.prepare(ok);
      if (mounted.current && mine === prepareSeq.current) setReview(p);
    } catch (e) {
      if (mounted.current && mine === prepareSeq.current) setPrepareError(errorText(e));
      // The plane ended the owner's Phoenix session (its hourly sweep): read it again so "Sign in to Phoenix" returns.
      if (mounted.current && e instanceof AgentApiError && e.code === 'phoenix_session_missing') {
        setSession(null);
        setSessionTick((t) => t + 1);
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const close = useCallback(() => {
    prepareSeq.current++;
    setOpen(false);
    setReview(null);
    setPrepareError(null);
  }, []);
  const approve = async () => {
    if (!review || !ok || !owner || !wallet.account) return;
    const account0 = wallet.account;
    const current = () => mounted.current && wallet.account?.address === owner;
    const swaps = adapter.swapsEnabled;
    const reviewed: OwnerReview & { swapsEnabled: boolean } = { kind: 'deploy', owner, amountMicro: adapter.amountMicro(ok), swapsEnabled: swaps };
    setBusy(true);
    setMessage(null);
    try {
      const store = localPending(owner);
      const r = await runOwnerOperation({
        review: reviewed,
        prepared: review,
        store,
        check: async (p, checked) => {
          await client.check(serverIntent(p, checked, owner, swaps), p.transactions[0]!.base64);
        },
        sign: (p, checked) => signInWallet(account0, p, checked, current),
        send: async (p, checked, signedWire) => {
          await client.send(serverIntent(p, checked, owner, swaps), p.expected.messageBase64, signedWire);
        },
        confirm: (op) => client.confirm(op.kind, op.agentId, op.operationId, op.txId, op.signature),
        operation: (id) => client.operation(id),
        onStep: (s) => {
          if (mounted.current) setStep(s);
          if (s.step === 'sending') notify();
        },
        alive: () => mounted.current,
      });
      if (!mounted.current) return;
      setReview(null);
      setOpen(false);
      setStep(null);
      const tone = r.view?.status === 'confirmed' || !r.view ? 'ok' : 'error';
      const swapNext = (adapter.swapAfterStart ?? adapter.phoenixSession) && r.view?.status === 'confirmed';
      // The swap in opens by itself once the agent waits for it (operator, 2026-12-07).
      if (swapNext) queueAutoSwap('swap_in', review.agentId ?? null);
      const hired = swapNext ? ' Next: your wallet asks you to sign the swap.' : '';
      setMessage({ text: (r.sendError && r.view?.status !== 'confirmed' ? r.sendError + ' ' : '') + resultText('deploy', r.view) + hired, tone });
      notify();
      void refresh();
    } catch (e) {
      if (mounted.current) {
        setStep(null);
        setMessage({ text: errorText(e), tone: 'error' });
        setReview(null);
        setOpen(false);
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const minimumMicro = adapter.minimum(validation);
  const phoenixMicro = account?.registered ? account.availableMicro : null;
  useEffect(() => {
    onStatus?.({ phoenixMicro, minimumMicro });
  }, [onStatus, phoenixMicro, minimumMicro]);

  const needsPhoenix = adapter.phoenixSession && !!account && session !== 'active';
  const ready = !!ok && !block && !!account && !needLogin && !validating && !needsPhoenix;
  let action: ReactNode;
  let actionNote: string | null = null;
  if (!owner) {
    action = (
      <button type="button" className="grid-start" onClick={wallet.openModal}>
        {'Connect wallet'}
      </button>
    );
  } else if (needLogin) {
    action = (
      <button
        type="button"
        className="grid-start"
        disabled={busy}
        onClick={async () => {
          if (!wallet.account) return;
          setBusy(true);
          try {
            await walletLogin(wallet.account, () => mounted.current);
            await refresh();
          } catch (e) {
            if (mounted.current) setMessage({ text: errorText(e), tone: 'error' });
          } finally {
            if (mounted.current) setBusy(false);
          }
        }}
      >
        {'Sign in with your wallet'}
      </button>
    );
  } else if (setupAction && account && !account.registered) {
    action = setupAction;
  } else if (needsPhoenix) {
    actionNote = session === 'unavailable' ? 'Phoenix sign-in is unavailable on this server right now. Try again later.' : PHOENIX_SIGN_IN_COPY;
    action = (
      <button
        type="button"
        className="grid-start"
        disabled={busy || session === 'unavailable' || session === null} title={PHOENIX_SIGN_IN_DETAIL}
        onClick={async () => {
          if (!wallet.account) return;
          setBusy(true);
          setMessage(null);
          try {
            await phoenixSignIn(wallet.account, client, () => mounted.current && wallet.account?.address === owner);
            if (mounted.current) setSessionTick((t) => t + 1);
          } catch (e) {
            if (mounted.current) setMessage({ text: errorText(e), tone: 'error' });
          } finally {
            if (mounted.current) setBusy(false);
          }
        }}
      >
        {'Sign in to Phoenix'}
      </button>
    );
  } else {
    action = (
      <button type="button" className="grid-start" disabled={!ready || busy || open} onClick={prepare} title={quietLock ? AGENT_LOCK_TEXT : undefined}>
        {'Hire Now'}
      </button>
    );
  }

  const fieldErrors = validation && !validation.ok ? (validation as unknown as { errors: readonly FieldError[] }).errors : [];
  const estimate = ok ? adapter.rows(ok, rows) : rows;
  const secondsLeft = review ? Math.max(0, Math.ceil((Date.parse(review.expiresAt) - clock) / 1000)) : 0;
  const signing = busy && !!review;
  return (
    <div className="manual-ticket grid-ticket" data-testid={adapter.testId}>
      <section className="ticket-card" aria-label={adapter.label}>
        {fields}
        <section className="ticket-pricing" aria-label={adapter.label + ' estimate'}>
          {block && owner && !quietLock && !(formHintShown && block === formHint) ? <small className="grid-note">{block}</small> : null}
          {actionNote ? <small className="grid-note">{actionNote}</small> : null}
          {adapter.phoenixSession && sessionIssue ? <small className="grid-error">{sessionIssue}</small> : null}
          {action}
          {step && pending && !open ? <small className="grid-note" role="status">{stepText(step)}</small> : null}
          {pending && !step ? <small className="grid-note" role="status">{'An earlier action is still being checked on Solana.'}</small> : null}
          {message ? <small className={message.tone === 'ok' ? 'grid-ok' : 'grid-error'} role="status">{message.text}</small> : null}
          {owner && issue ? <small className="grid-error">{issue}</small> : null}
          {fieldErrors.map((f) => (
            <small key={f.field + f.rule} className="grid-error">
              {f.message + (f.nearestValid ? ' Nearest valid: ' + (f.field === 'amountMicro' ? usdcText(f.nearestValid) + ' USDC' : f.nearestValid) + '.' : '')}
            </small>
          ))}
          {validationIssue ? <small className="grid-error">{validationIssue}</small> : null}
          {estimate.length ? <MetricsTable head="Estimate" rows={estimate} /> : null}
          {validating && !ok ? <p className="ticket-caption">{'Checking this setting...'}</p> : null}
          <div className="ticket-rate"><span>{adapter.feeRow[0]}</span><strong>{adapter.feeRow[1]}</strong></div>
        </section>
      </section>
      {open ? (
        <ReviewModal title={adapter.title} busy={signing} loading={!review && !prepareError} error={prepareError} onRetry={prepare} onClose={close}
          action={review && expired ? (
            <button type="button" className="fl-btn fl-btn--primary fl-btn--block order-modal-sign" disabled={busy} onClick={prepare}>{'Review again'}</button>
          ) : (
            <button type="button" className="fl-btn fl-btn--primary fl-btn--block order-modal-sign" disabled={!review || !ok || busy || !!pending} onClick={() => void approve()} autoFocus>
              {signing ? 'Working…' : 'Sign with wallet'}
            </button>
          )}
          foot={step ? stepText(step) : review && expired ? 'This review expired. Review again for a fresh transaction.'
            : review ? 'Nothing is sent until you sign in your wallet. Valid ' + secondsLeft + ' s.' : 'Nothing is sent until you sign in your wallet.'}>
          {review && ok ? adapter.review(ok, review) : null}
        </ReviewModal>
      ) : null}
      {owner && account?.registered ? (
        <section aria-label="Your Phoenix account" className="ticket-account" data-grid-funding="">
          <div className="ticket-account-heading">
            <span className="ticket-account-toggle"><img src="/assets/design/phoenix.png" alt="" width={14} height={14} />{'Your Phoenix account'}</span>
            {accountAction ?? <a className="fl-btn fl-btn--secondary fl-btn--sm" href={depositHref}>{'Deposit USDC'}</a>}
          </div>
          <dl>
            {([['Account equity', account.equityMicro], ['Available margin', account.availableMicro]] as const).map(([name, value]) => (
              <div key={name}><dt>{name}</dt><dd>{value == null ? '--' : usdcText(value) + ' USDC'}</dd></div>
            ))}
          </dl>
        </section>
      ) : null}
    </div>
  );
}

export type AgentAction = 'pause' | 'resume' | 'stop' | 'withdraw' | 'revoke' | 'swap_in' | 'swap_out';

/**
 * The actions a row offers. Withdraw and revoke only for the owner's current (newest) agent. Arbitrage (owner-signed
 * swaps, docs/API.md v0.5): "Sign the swap" while it waits for the swap in, "Sign the swap back" during Stop; no Pause
 * before the hedge is in place (the plane refuses it while the short is being placed).
 */
export function agentActions(a: AgentView, newest: boolean): AgentAction[] {
  // Live: only the newest agent holds the main account. Demo Mode says per agent (each has its own account).
  const current = a.demoOpen ?? newest;
  const out: AgentAction[] = [];
  // Smart Switch's Arbitrage leg uses the same owner-signed swaps (docs/specs/regime-switch-worker.md section 7).
  const phase = a.strategyId === 'neutral-carry' || a.strategyId === 'regime' ? a.swap?.phase ?? null : null;
  if (phase === 'awaiting_swap_in' && a.state === 'held') out.push('swap_in', 'stop');
  else if (phase === 'hedging' && (a.state === 'running' || a.state === 'held')) out.push('stop');
  else if (a.state === 'running' || a.state === 'held') out.push('pause', 'stop');
  else if (a.state === 'paused') out.push('resume', 'stop');
  if (phase === 'awaiting_swap_out' && a.state === 'stopping') out.push('swap_out');
  if (current && a.state === 'stopped') out.push('withdraw');
  if (current && a.state !== 'preparing') out.push('revoke');
  return out;
}


/** The owner's agents, newest first, with their controls. Replaces the old simulated rows. */
export interface AccountAgentRows {
  agents: AgentView[] | null;
  activity: Record<string, readonly ActivityItem[] | null>;
  issue: string | null;
  needLogin: boolean;
  login(): void;
  disabled: boolean;
  act(a: AgentView, action: AgentAction): void;
}
const AccountRows = createContext<AccountAgentRows | null>(null);
export function useAccountAgentRows() {
  const panel = useContext(AccountRows);
  if (!panel) throw Error('Account rows require the agents panel');
  return panel;
}
export function GridAgentsPanel({ tab, empty, onRunning, market = null, onPickMarket, children, strategyId = 'grid' }: {
  tab: 'running' | 'history'; empty?: ReactNode; onRunning?: (n: number) => void;
  /** "Hide other markets": only this market's agents. */
  market?: string | null;
  /** Shows a market on the page when the user picks an agent's market. */
  onPickMarket?: (market: string) => void;
  children?: ReactNode;
  /** The screen's strategy: its agents only (the Account layout lists every strategy). */
  strategyId?: string;
}) {
  const wallet = useWallet();
  const owner = wallet.address;
  usePendingVersion();
  const pending = owner ? localPending(owner).load() : null;
  const [agents, setAgents] = useState<AgentView[]>([]);
  const [activity, setActivity] = useState<Record<string, readonly ActivityItem[] | null>>({});
  const [loaded, setLoaded] = useState(false);
  const [needLogin, setNeedLogin] = useState(false);
  const [actionLogin, setActionLogin] = useState(false);
  const [issue, setIssue] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [review, setReview] = useState<{ agent: AgentView; prepared: PreparedOperation } | null>(null);
  const [step, setStep] = useState<FlowStep | null>(null);
  const [message, setMessage] = useState<{ text: string; tone: 'ok' | 'error' } | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const accountLayout = !!children;
  const sequence = useRef(0);
  const load = useCallback(async () => {
    if (!owner) return;
    const version = ++sequence.current;
    const current = () => version === sequence.current && mounted.current;
    try {
      const all = await client.agents(owner);
      if (!all.every(a => a.owner === owner)) throw Error('Wallet account mismatch.');
      const list = accountLayout ? all : all.filter((a) => a.strategyId === strategyId);
      if (!current()) return;
      setAgents(list);
      setLoaded(true);
      setNeedLogin(false);
      setIssue(null);
      const shown = accountLayout ? list.filter(a => tab === 'history' ? a.state === 'stopped' : a.state !== 'stopped').slice(0, 5) : list.slice(0, 5);
      const items = await Promise.all(shown.map((a) => client.activity(a.agentId).then((r) => r.items.slice(0, 3)).catch(() => null)));
      if (current()) setActivity(Object.fromEntries(shown.map((a, i) => [a.agentId, items[i] ?? null])));
    } catch (e) {
      if (current()) {
        setLoaded(false);
        setAgents([]);
        setNeedLogin(e instanceof AgentApiError && (e.code === 'unauthorized' || e.status === 401));
        setIssue(errorText(e));
      }
    }
  }, [owner, accountLayout, tab, strategyId]);
  const active = agents.some((a) => a.state !== 'stopped') || !!pending;
  useEffect(() => {
    if (!owner) return;
    let live = true, loading = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      clearTimeout(timer);
      if (!live || loading || document.hidden) return;
      loading = true;
      try { await load(); }
      finally {
        loading = false;
        if (live) timer = setTimeout(refresh, active ? 5_000 : 30_000);
      }
    }
    queueMicrotask(refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [owner, load, active]);
  useEffect(() => {
    if (owner && pending && !polling.has(pending.operationId)) ensurePolling(owner, pending, (s) => mounted.current && setStep(s));
  }, [owner, pending]);
  const runningN = agents.filter((a) => a.state !== 'stopped').length;
  useEffect(() => {
    onRunning?.(runningN);
  }, [runningN, onRunning]);

  const currentId = useMemo(() => agents[0]?.agentId ?? null, [agents]);
  const approve = async (target?: { agent: AgentView; prepared: PreparedOperation }) => {
    const chosen = target ?? review;
    if (!chosen || !owner || !wallet.account) return;
    const { agent, prepared } = chosen;
    const account0 = wallet.account;
    const current = () => mounted.current && wallet.account?.address === owner;
    const kind = prepared.kind === 'withdraw' ? 'withdraw' : isSwapKind(prepared.kind) ? prepared.kind : 'revoke';
    setBusy('approve');
    setMessage(null);
    try {
      const r = await runOwnerOperation({
        review: isSwapKind(kind) ? { kind, owner, agent } : { kind, owner, agentKey: agent.agentKey },
        prepared,
        store: localPending(owner),
        check: async (p, checked) => {
          await client.check(serverIntent(p, checked, owner), p.transactions[0]!.base64);
        },
        sign: (p, checked) => signInWallet(account0, p, checked, current),
        send: async (p, checked, signedWire) => {
          await client.send(serverIntent(p, checked, owner), p.expected.messageBase64, signedWire);
        },
        confirm: (op) => client.confirm(op.kind, op.agentId, op.operationId, op.txId, op.signature),
        operation: (id) => client.operation(id),
        onStep: (s) => {
          if (mounted.current) setStep(s);
          if (s.step === 'sending') notify();
        },
        alive: () => mounted.current,
      });
      if (!mounted.current) return;
      setReview(null);
      setStep(null);
      setMessage({ text: (r.sendError && r.view?.status !== 'confirmed' ? r.sendError + ' ' : '') + resultText(kind, r.view), tone: r.view?.status === 'confirmed' || !r.view ? 'ok' : 'error' });
      notify();
      void load();
    } catch (e) {
      if (mounted.current) {
        setStep(null);
        setReview(null);
        setMessage({ text: errorText(e), tone: 'error' });
      }
    } finally {
      if (mounted.current) setBusy(null);
    }
  };
  const act = async (a: AgentView, action: AgentAction, auto?: AutoSwap) => {
    if (!owner) return;
    setBusy(a.agentId + action);
    setMessage(auto ? { text: action === 'swap_out' ? 'Preparing the swap back for your signature…' : 'Preparing the swap for your signature…', tone: 'ok' } : null);
    let opened: { agent: AgentView; prepared: PreparedOperation } | null = null;
    try {
      if (action === 'pause' || action === 'resume' || action === 'stop') {
        await client.control(a.agentId, action);
        // An Arbitrage agent holding spot asks for the swap back by itself once it waits for it.
        if (action === 'stop' && a.strategyId === 'neutral-carry' && a.swap && Number(a.swap.remaining) > 0) queueAutoSwap('swap_out', a.agentId);
        await load();
      } else {
        const prepared = action === 'withdraw' ? await client.prepareWithdraw(a.agentId)
          : action === 'revoke' ? await client.prepareRevoke(a.agentId)
            : await client.prepareSwap(a.agentId);
        // A swap's direction comes from the agent's phase on the plane: it must be the one the user asked for.
        if (isSwapKind(action) && prepared.kind !== action) throw new Error('The agent moved on. Check its status, then try again. Nothing was signed.');
        if (mounted.current) {
          setReview({ agent: a, prepared });
          if (auto) opened = { agent: a, prepared };
        }
      }
      if (auto && mounted.current) setMessage(null);
    } catch (e) {
      if (mounted.current) {
        if (auto && retriable(e) && Date.now() < auto.until) {
          // Not ready yet (the agent's worker, Phoenix data, an open action): the next refresh tries again.
          autoSwap = auto;
        } else if (accountLayout && e instanceof AgentApiError && (e.status === 401 || e.code === 'unauthorized')) setActionLogin(true);
        else setMessage({ text: errorText(e), tone: 'error' });
      }
    } finally {
      if (mounted.current) setBusy(null);
    }
    // The wallet opens without a second click; the popup shows the same review meanwhile.
    if (opened) await approve(opened);
  };
  // Smart Switch offers a swap whenever its rules switch into or out of Arbitrage, not after a click: queue each offer once
  // (per agent, phase and offer deadline), so closing the wallet does not reopen it on every refresh.
  useEffect(() => {
    const due: { kind: 'swap_in' | 'swap_out'; agentId: string; key: string }[] = [];
    for (const a of agents) {
      if (a.strategyId !== 'regime') continue;
      const kind = agentActions(a, true).find((x): x is 'swap_in' | 'swap_out' => x === 'swap_in' || x === 'swap_out');
      if (!kind) continue;
      const key = a.agentId + ':' + kind + ':' + (a.swap?.swapInDeadline ?? '');
      if (!offeredSwaps.has(key)) due.push({ kind, agentId: a.agentId, key });
    }
    if (!due.length) return;
    // Deferred out of the effect body, as the queue effect below (no state change during the effect itself).
    const t = setTimeout(() => {
      for (const d of due) {
        if (offeredSwaps.has(d.key)) continue;
        offeredSwaps.add(d.key);
        queueAutoSwap(d.kind, d.agentId);
      }
    }, 0);
    return () => clearTimeout(t);
  }, [agents]);
  // Opens a queued swap (after a start, after Stop) once the agent waits for it and nothing else is open.
  const autoBusy = useRef(false);
  useEffect(() => {
    const want = autoSwap;
    if (!want || !owner || busy || review || pending || autoBusy.current) return;
    if (Date.now() > want.until) {
      autoSwap = null;
      const t = setTimeout(() => {
        if (mounted.current) setMessage((m) => (m?.text.startsWith('Preparing the swap') ? { text: 'The swap did not open by itself. Use the button in the agent row.', tone: 'error' } : m));
      }, 0);
      return () => clearTimeout(t);
    }
    const a = agents.find((x) => (want.agentId === null || x.agentId === want.agentId) && agentActions(x, true).includes(want.kind));
    if (!a) return;
    // Deferred out of the effect body (no state change during the effect itself).
    const t = setTimeout(() => {
      if (autoSwap !== want || autoBusy.current) return;
      autoSwap = null;
      autoBusy.current = true;
      void act(a, want.kind, want).finally(() => { autoBusy.current = false; });
    }, 0);
    return () => clearTimeout(t);
    // act is recreated each render; the queue and the agents list decide when to run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agents, busy, review, pending, owner]);

  const rows = agents.filter((a) => (tab === 'running' ? a.state !== 'stopped' : a.state === 'stopped') && (!market || a.market === market));
  // A resumed start needs no line: its row shows the agent.
  const settled = !pending && !message && resumed?.kind !== 'deploy' ? resumed : null;
  return (
    <div style={accountLayout ? { display: 'contents' } : { flex: '1', minHeight: '0', overflow: 'auto', display: 'flex', flexDirection: 'column' }} data-testid="grid-agents">
      {review ? (
        <ReviewModal title={review.prepared.kind === 'withdraw' ? 'Withdraw to your wallet' : review.prepared.kind === 'swap_in' ? 'Sign the swap'
          : review.prepared.kind === 'swap_out' ? 'Sign the swap back' : 'Revoke the agent key'} busy={busy === 'approve'} loading={false} error={null}
          onClose={() => setReview(null)}
          action={
            <button type="button" className="fl-btn fl-btn--primary fl-btn--block order-modal-sign" disabled={busy === 'approve' || !!pending} onClick={() => void approve()} autoFocus>
              {busy === 'approve' ? 'Working…' : 'Sign with wallet'}
            </button>
          }
          foot={step ? stepText(step) : 'Nothing is sent until you sign in your wallet.'}>
          {isSwapKind(review.prepared.kind) ? <SwapReview agent={review.agent} prepared={review.prepared} />
            : <OwnerOpReview agent={review.agent} prepared={review.prepared} />}
        </ReviewModal>
      ) : null}
      {step && pending && !review ? <span className="grid-agents-status" role="status">{stepText(step)}</span> : null}
      {message ? <span className={'grid-agents-status ' + (message.tone === 'ok' ? 'ok' : 'error')} role="status">{message.text}</span> : null}
      {settled ? <span className="grid-agents-status" role="status">{resultText(settled.kind, settled.view)}</span> : null}
      {issue && !accountLayout ? <span style={{ ...errorStyle, padding: '0 16px 8px' }}>{issue}</span> : null}
      {accountLayout ? <AccountRows.Provider value={{
        agents: loaded ? agents : null, activity, needLogin: needLogin || actionLogin, issue,
        disabled: !!busy || !!pending || !!review,
        act, login: async () => {
          if (!wallet.account || busy) return;
          setBusy('login');
          try {
            await walletLogin(wallet.account, () => mounted.current);
            if (mounted.current) { setActionLogin(false); await load(); }
          } catch (e) {
            if (mounted.current) setMessage({ text: errorText(e), tone: 'error' });
          } finally {
            if (mounted.current) setBusy(null);
          }
        },
      }}>{children}</AccountRows.Provider> : rows.length === 0 ? (
        empty
      ) : (
        <AgentsTable owner={owner} rows={rows} activity={activity} onPickMarket={onPickMarket} actionsFor={(a) => agentActions(a, a.agentId === currentId)}
          disabled={!!busy || !!pending || !!review} onAct={(a, k) => void act(a, k)} />
      )}
    </div>
  );
}
