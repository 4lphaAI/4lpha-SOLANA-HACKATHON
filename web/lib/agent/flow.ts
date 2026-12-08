// One owner operation (deploy, withdraw, revoke) from prepare to a settled status. Once the wallet has signed, the
// operation is saved in this browser and the UI never offers to sign again until the plane settles it: a timeout is
// not a failure, so the app only re-posts the signature as a hint and polls the plane (at most every 2 s).
import { WalletChangedTransaction, type ChangedMessage } from './client';
import { checkPrepared, type CheckedPrepared } from './template';
import type { ConfirmResult, OperationView, OwnerOpKind, OwnerReview, PreparedOperation } from './types';

export const TERMINAL = new Set(['confirmed', 'failed', 'expired']);
export const POLL_MS = 2_000;
/** After this long the UI keeps the operation open and says it is still checking. */
export const POLL_LIMIT_MS = 4 * 60_000;

export interface SavedOperation {
  readonly operationId: string;
  readonly kind: OwnerOpKind;
  readonly agentId: string;
  readonly txId: string;
  readonly signature: string;
  readonly savedAt: number;
}

export interface PendingStore {
  load(): SavedOperation | null;
  save(op: SavedOperation): void;
  clear(operationId: string): void;
}

/** Saved per owner in localStorage; a missing or unreadable store saves nothing (the plane still guards a repeat). */
export function localPending(owner: string, storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null = typeof localStorage === 'undefined' ? null : localStorage): PendingStore {
  const key = '4lpha.agent.pending.' + owner;
  return {
    load() {
      try {
        const raw = storage?.getItem(key);
        if (!raw) return null;
        const v = JSON.parse(raw) as SavedOperation;
        if (!/^op_[0-9a-f-]{36}$/.test(v.operationId) || !['deploy', 'withdraw', 'revoke', 'swap_in', 'swap_out'].includes(v.kind) || typeof v.signature !== 'string') return null;
        return v;
      } catch {
        return null;
      }
    },
    save(op) {
      try {
        storage?.setItem(key, JSON.stringify(op));
      } catch {
        // Private mode: the plane's operation lock still refuses a second start.
      }
    },
    clear(operationId) {
      try {
        const raw = storage?.getItem(key);
        if (raw && (JSON.parse(raw) as SavedOperation).operationId === operationId) storage?.removeItem(key);
      } catch {
        // ignore
      }
    },
  };
}

export type FlowStep =
  | { readonly step: 'preparing' }
  | { readonly step: 'checking' }
  | { readonly step: 'wallet' }
  | { readonly step: 'sending' }
  | { readonly step: 'confirming'; readonly status: string };

export interface OperationDeps {
  readonly confirm: (op: SavedOperation) => Promise<ConfirmResult>;
  readonly operation: (operationId: string) => Promise<OperationView>;
  readonly store: PendingStore;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly onStep?: (s: FlowStep) => void;
  readonly alive?: () => boolean;
}

export interface RunDeps extends OperationDeps {
  readonly review: OwnerReview & { readonly swapsEnabled?: boolean };
  /** A prepared operation the user already reviewed, or a call that prepares one. */
  readonly prepared: PreparedOperation | (() => Promise<PreparedOperation>);
  readonly check: (p: PreparedOperation, checked: CheckedPrepared) => Promise<void>;
  /** `changed`: the wallet returned another message (ruling 12); the send route checks it and the plane binds it. */
  readonly sign: (p: PreparedOperation, checked: CheckedPrepared) => Promise<{ signedWire: string; signature: string; changed?: ChangedMessage }>;
  readonly send: (p: PreparedOperation, checked: CheckedPrepared, signedWire: string) => Promise<void>;
}

export class OperationOpen extends Error {
  constructor(readonly saved: SavedOperation) {
    super('An earlier action is still being checked on Solana. Wait for it before signing again.');
  }
}

export interface RunResult {
  readonly view: OperationView | null;
  /** The broadcast error, if any: the signature was still posted as a hint, so the plane settles the operation. */
  readonly sendError: string | null;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Polls until the plane settles the operation, or the limit passes (then the operation stays saved and open). */
export async function pollOperation(d: OperationDeps, saved: SavedOperation): Promise<OperationView | null> {
  const sleep = d.sleep ?? defaultSleep;
  const now = d.now ?? Date.now;
  const start = now();
  let last: OperationView | null = null;
  for (;;) {
    if (d.alive && !d.alive()) return last;
    try {
      last = await d.operation(saved.operationId);
      d.onStep?.({ step: 'confirming', status: last.status });
      if (TERMINAL.has(last.status)) {
        d.store.clear(saved.operationId);
        return last;
      }
    } catch {
      // A failed read is not a result: keep polling.
    }
    if (now() - start >= POLL_LIMIT_MS) return last;
    await sleep(POLL_MS);
  }
}

/** Resumes a saved operation after a reload: posts the signature hint again, then polls. Never signs. */
export async function resumeOperation(d: OperationDeps, saved: SavedOperation): Promise<OperationView | null> {
  d.onStep?.({ step: 'confirming', status: 'submitted' });
  await d.confirm(saved).catch(() => undefined);
  return pollOperation(d, saved);
}

export async function runOwnerOperation(d: RunDeps): Promise<RunResult> {
  const open = d.store.load();
  if (open) throw new OperationOpen(open);
  d.onStep?.({ step: 'preparing' });
  const p = typeof d.prepared === 'function' ? await d.prepared() : d.prepared;
  d.onStep?.({ step: 'checking' });
  const checked = checkPrepared(p, d.review);
  await d.check(p, checked);
  d.onStep?.({ step: 'wallet' });
  const { signedWire, signature, changed } = await d.sign(p, checked);
  // From here the transaction may land: save it before anything else can fail.
  const saved: SavedOperation = { operationId: p.operationId, kind: p.kind, agentId: p.agentId, txId: checked.txId, signature, savedAt: (d.now ?? Date.now)() };
  d.store.save(saved);
  d.onStep?.({ step: 'sending' });
  let sendError: string | null = null;
  try {
    await d.send(p, checked, signedWire);
  } catch (e) {
    // A changed message the web server or the plane refused was never sent: forget it and keep its evidence.
    if (changed && (e as { code?: unknown } | null)?.code === 'wallet_change_refused') {
      d.store.clear(p.operationId);
      throw new WalletChangedTransaction(changed.reasons, p.kind, changed.sample);
    }
    sendError = e instanceof Error ? e.message : 'The network did not accept the transaction.';
  }
  await d.confirm(saved).catch(() => undefined);
  return { view: await pollOperation(d, saved), sendError };
}
