// Execution journal and agent-wallet registry (docs/specs/executor.md sections 4 and 5, signer spec section 6).
// Every transaction attempt is journaled BEFORE it is signed, and its signature BEFORE it is sent, so a crash or a
// timeout can always be settled from the chain. Postgres in production (execution-postgres.ts); memory for tests.
import type { AgentTxPurpose, AgentWallet } from '../signer/privy/types.ts';

export type AttemptStatus =
  | 'prepared' // journaled, not yet signed by the fee payer
  | 'refused' // the signer refused it; nothing was signed
  | 'sending' // signed; the signature is journaled and the send may have happened
  | 'confirmed'
  | 'failed_on_chain'
  | 'expired' // the blockhash is past at finalized and the signature was never found: nothing landed
  | 'unknown' // the chain could not be read; reconcile again
  | 'abandoned'; // prepared but never signed (so never sent)

export const UNSETTLED_STATUSES: readonly AttemptStatus[] = ['sending', 'unknown'];
/** At most one attempt per agent may be in one of these at a time (enforced by the store, across processes). */
export const OPEN_STATUSES: readonly AttemptStatus[] = ['prepared', 'sending', 'unknown'];

export interface TxAttempt {
  /** SHA-256 of the message bytes (hex). */
  readonly attemptKey: string;
  readonly agentId: string;
  readonly purpose: AgentTxPurpose;
  readonly intentId: string;
  readonly step: string;
  readonly blockhash: string;
  /** Decimal string. */
  readonly lastValidBlockHeight: string;
  /** Upper bound of the fee payer's cost, lamports (decimal string). */
  readonly feeBoundLamports: string;
  readonly signature: string | null;
  readonly status: AttemptStatus;
  /** Slot it confirmed in (decimal string), when known. */
  readonly slot: string | null;
  /** A refusal reason or an error name; never transaction bytes, URLs or Privy text. */
  readonly error: string | null;
  /** Indexed placement evidence correlated with the confirmed message. Decimal strings survive JSON storage. */
  /** Public Grid plan, decision and ledger, atomically inserted with preparation. Bigints are decimal strings. */
  readonly gridCheckpoint?: string;
  readonly placed?: readonly { readonly clientOrderId: string; readonly orderSeq: string }[];
  /**
   * The confirmed transaction's index in its block (Futures DCA, docs/specs/futures-dca.md section 4.1): kept so the
   * null-signature trade join (slot, slotIndex) still works after a restart. Absent until known.
   */
  readonly transactionIndex?: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type AttemptPatch = Partial<Pick<TxAttempt, 'status' | 'signature' | 'slot' | 'error' | 'placed' | 'transactionIndex'>>;

export class ExecutionStoreConflict extends Error {
  override readonly name = 'ExecutionStoreConflict';
}

export interface ExecutionStore {
  readonly kind: 'memory' | 'postgres';
  getAgentWallet(owner: string): Promise<AgentWallet | null>;
  /** Inserts once per owner; a racing second insert returns the first row unchanged. */
  insertAgentWallet(wallet: AgentWallet): Promise<AgentWallet>;
  /**
   * Throws ExecutionStoreConflict when the key exists (one key can only ever mean one message) or when the agent
   * already has an open attempt (prepared, sending or unknown): one step per agent, across processes.
   */
  insertAttempt(attempt: TxAttempt): Promise<void>;
  getAttempt(attemptKey: string): Promise<TxAttempt | null>;
  /** Compare-and-set on status; throws ExecutionStoreConflict when the current status differs. */
  updateAttempt(attemptKey: string, expected: AttemptStatus, patch: AttemptPatch): Promise<TxAttempt>;
  /** Attempts of one agent (or of all agents) whose status is in `statuses`, oldest first. */
  listAttempts(filter: { readonly agentId?: string; readonly statuses: readonly AttemptStatus[] }): Promise<readonly TxAttempt[]>;
  /** Sum of fee bounds of attempts that were signed (any status but prepared, refused, abandoned) since `sinceIso`. */
  feeSpentLamports(agentId: string | null, sinceIso: string): Promise<bigint>;
  /** The highest slot any of the agent's attempts settled in (confirmed or failed on chain), or null. */
  maxSettledSlot(agentId: string): Promise<bigint | null>;
}

const SPENDING: readonly AttemptStatus[] = ['sending', 'confirmed', 'failed_on_chain', 'expired', 'unknown'];

export function createMemoryExecutionStore(now: () => Date = () => new Date()): ExecutionStore {
  const wallets = new Map<string, AgentWallet>();
  const attempts = new Map<string, TxAttempt>();
  return {
    kind: 'memory',
    async getAgentWallet(owner) {
      return wallets.get(owner) ?? null;
    },
    async insertAgentWallet(wallet) {
      const cur = wallets.get(wallet.owner);
      if (cur) return cur;
      wallets.set(wallet.owner, { ...wallet });
      return wallet;
    },
    async insertAttempt(attempt) {
      if (attempts.has(attempt.attemptKey)) throw new ExecutionStoreConflict('attempt exists');
      if (attempt.gridCheckpoint && [...attempts.values()].some(a => a.gridCheckpoint && a.agentId === attempt.agentId && a.intentId === attempt.intentId)) {
        throw new ExecutionStoreConflict('Grid action already prepared');
      }
      if (OPEN_STATUSES.includes(attempt.status) && [...attempts.values()].some((a) => a.agentId === attempt.agentId && OPEN_STATUSES.includes(a.status))) {
        throw new ExecutionStoreConflict('agent has an open attempt');
      }
      attempts.set(attempt.attemptKey, { ...attempt });
    },
    async getAttempt(key) {
      return attempts.get(key) ?? null;
    },
    async updateAttempt(key, expected, patch) {
      const cur = attempts.get(key);
      if (!cur || cur.status !== expected) throw new ExecutionStoreConflict('attempt status changed');
      const next: TxAttempt = { ...cur, ...patch, updatedAt: now().toISOString() };
      if (next.signature !== null && [...attempts.values()].some((a) => a.attemptKey !== key && a.signature === next.signature)) {
        throw new ExecutionStoreConflict('signature exists');
      }
      attempts.set(key, next);
      return next;
    },
    async listAttempts({ agentId, statuses }) {
      return [...attempts.values()]
        .filter((a) => (agentId === undefined || a.agentId === agentId) && statuses.includes(a.status))
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
    },
    async feeSpentLamports(agentId, sinceIso) {
      let sum = 0n;
      for (const a of attempts.values()) {
        if ((agentId === null || a.agentId === agentId) && a.createdAt >= sinceIso && SPENDING.includes(a.status)) {
          sum += BigInt(a.feeBoundLamports);
        }
      }
      return sum;
    },
    async maxSettledSlot(agentId) {
      let max: bigint | null = null;
      for (const a of attempts.values()) {
        if (a.agentId !== agentId || a.slot === null || (a.status !== 'confirmed' && a.status !== 'failed_on_chain')) continue;
        const s = BigInt(a.slot);
        if (max === null || s > max) max = s;
      }
      return max;
    },
  };
}
