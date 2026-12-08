// The owner-operation store (docs/specs/deploy-builder.md v0.6 sections 1, 2, 4, 6 and 8): the per-owner lock, the
// atomic deployment insert with the market cap, the atomic settle of an operation with its agent change and
// activity, the market usage function, the generation fence and the fenced send transition. Postgres in production
// (owner-ops-postgres.ts); this file holds the seam and the memory implementation for tests.
import { isRiskAdding, type AgentTxPurpose } from '../signer/privy/types.ts';
import type { AttemptStatus, ExecutionStore } from './execution.ts';

const ALL_ATTEMPT_STATUSES: readonly AttemptStatus[] = ['prepared', 'refused', 'sending', 'confirmed', 'failed_on_chain', 'expired', 'unknown', 'abandoned'];
/** Kinds whose owner-signed message is bound once, atomically, before the sole broadcast (deposit and order specs). */
// Ruling 12 adds the agent path's owner actions (submit binds a Solflare-changed deploy, withdraw or revoke).
const BINDABLE: readonly string[] = ['manual_deposit', 'manual_withdraw', 'manual_order', 'manual_close', 'manual_cancel', 'deploy', 'withdraw', 'revoke', 'swap_in', 'swap_out'];
import type { MemoryStore } from './memory.ts';
import type { Market } from '../domain/markets.ts';
import {
  type ActivityInput,
  type AgentPatch,
  type AgentRecord,
  type AgentState,
  type CarrySwapPhase,
  type CarrySwapState,
  OPEN_OPERATION_STATUSES,
  type OperationHint,
  type OperationPatch,
  type OperationRecord,
  type OperationScan,
  type OperationStatus,
  type OperationTx,
  StoreConflictError,
} from './types.ts';

/** The owner lock is held by another prepare (deploy spec section 1): answer 409 operation_pending. */
export class OwnerBusyError extends Error {
  override readonly name = 'OwnerBusyError';
}

/** Too many owner-locked prepares in this process: answer 503. */
export class OwnerOpsSaturatedError extends Error {
  override readonly name = 'OwnerOpsSaturatedError';
}

export class CapReachedError extends Error {
  override readonly name = 'CapReachedError';
}

export interface DeploymentCaps {
  /** The market's all-strategy ceiling (PLATFORM_CAP_MICRO). */
  readonly allStrategyCapMicro: bigint;
  /** A strategy's own ceiling checked against the same population (Grid: GRID_PLATFORM_CAP_MICRO), or null. */
  readonly strategyCapMicro: bigint | null;
}

export interface AgentChange {
  readonly agentId: string;
  /** The change applies only when the agent is in one of these states (a compare-and-set that may not apply). */
  readonly fromStates: readonly AgentState[];
  readonly patch: AgentPatch;
  /**
   * Owner-signed swaps (docs/specs/owner-swaps.md section 4.1): the change also needs the agent's swap record to be
   * of this generation and in one of these phases (null: no record yet).
   */
  readonly swapGuard?: { readonly generation: number; readonly fromPhases: readonly (CarrySwapPhase | null)[] };
}

/** Whether an agent change's swap guard holds for the locked row's swap record. */
export function swapGuardHolds(change: AgentChange, current: CarrySwapState | null): boolean {
  const g = change.swapGuard;
  if (!g) return true;
  if (current === null) return g.fromPhases.includes(null);
  return current.generation === g.generation && g.fromPhases.includes(current.phase);
}

export interface SettleResult {
  readonly operation: OperationRecord;
  readonly agentApplied: boolean;
}

/** Reads and writes that run on the owner lock's connection. */
export interface OwnerOpsWriter {
  depositNeedsReview(owner: string): Promise<boolean>;
  /** A Solflare-changed order whose prepare may have filled more than once, not yet reconciled by the operator. */
  orderNeedsReview(owner: string): Promise<boolean>;
  /** Every agent of the owner, newest generation first (rows without a generation last, newest first). */
  agentsOfOwner(owner: string): Promise<readonly AgentRecord[]>;
  openOperationsOfOwner(owner: string): Promise<readonly OperationRecord[]>;
  /**
   * The highest lastValidBlockHeight among ALL execution attempts of the owner's agents older than `generation` (or
   * without one), or null when there are none (deploy spec v0.7 section 2, step 3, the generation fence).
   */
  maxLastValidOfOlderAgents(owner: string, generation: number): Promise<bigint | null>;
  /** Market lock, cap check with marketUsageMicro, the generation, both inserts: one transaction. */
  insertDeployment(agent: AgentRecord, operation: OperationRecord, caps: DeploymentCaps): Promise<void>;
  insertOwnerOperation(operation: OperationRecord): Promise<void>;
  /**
   * Owner-signed swaps (docs/specs/owner-swaps.md section 3.1): one transaction that locks the agent row, rechecks
   * the guard (state, generation, control revision, swap phase, deadline), refuses while any operation of the owner
   * is open, and inserts. Throws StoreConflictError('state_changed') when the guard fails and OwnerBusyError when an
   * operation is open.
   */
  insertSwapOperation(operation: OperationRecord, guard: SwapPublishGuard): Promise<void>;
}

export interface SwapPublishGuard {
  readonly agentId: string;
  readonly generation: number;
  readonly states: readonly AgentState[];
  readonly controlRevision: number;
  readonly phase: CarrySwapPhase;
  /** No publication at or after this time (the swap-in deadline), or null. */
  readonly deadlineMs: number | null;
  readonly nowMs: number;
}

/** Whether the locked agent row still matches the publication guard. */
export function swapPublishAllowed(agent: AgentRecord | null, g: SwapPublishGuard): boolean {
  if (!agent || agent.agentId !== g.agentId || agent.generation !== g.generation) return false;
  if (!g.states.includes(agent.state) || (agent.controlRevision ?? 0) !== g.controlRevision) return false;
  const s = agent.carrySwap ?? null;
  if (!s || s.generation !== g.generation || s.phase !== g.phase) return false;
  return g.deadlineMs === null || g.nowMs < g.deadlineMs;
}

export type SendFence =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'superseded' | 'stopped' | 'not_running' | 'revision_changed' | 'unknown_agent' };

export interface OwnerOpsStore {
  rememberDepositRefusal(id: string, evidence: NonNullable<OperationTx['depositRefusal']>): Promise<void>;
  bindDeposit(id: string, preparedHash: string, binding: NonNullable<OperationTx['depositBinding']>, at: string): Promise<void>;
  readonly kind: 'memory' | 'postgres';
  /**
   * Try-lock per owner; throws OwnerBusyError when held, OwnerOpsSaturatedError over the process limit. A recovery
   * revoke passes `exempt` so it never waits behind other owners (audit finding 1).
   */
  withOwnerLock<T>(owner: string, fn: (w: OwnerOpsWriter) => Promise<T>, opts?: { readonly exempt?: boolean }): Promise<T>;
  getOperation(operationId: string): Promise<OperationRecord | null>;
  listOpenOperations(limit: number): Promise<readonly OperationRecord[]>;
  /** `unpublished` to `awaiting_signatures` (compare-and-set). */
  publishOperation(operationId: string, updatedAt: string): Promise<OperationRecord>;
  /** Operation compare-and-set, the agent change (which may not apply) and the activity receipts: one transaction. */
  settleOperation(operationId: string, expected: OperationStatus, patch: OperationPatch, agentChange: AgentChange | null,
    activity: readonly ActivityInput[]): Promise<SettleResult>;
  /** Records hints (and moves awaiting_signatures to submitted); returns the operation. */
  addHints(operationId: string, hints: readonly OperationHint[], updatedAt: string): Promise<OperationRecord>;
  saveScan(operationId: string, expected: OperationStatus, scan: OperationScan, updatedAt: string): Promise<OperationRecord>;
  /** Sum of depositedMicro of every agent in the market that is not stopped, all strategies, preparing included. */
  marketUsageMicro(market: Market, excludeAgentId?: string): Promise<bigint>;
  /** The owner's agent with the highest generation, or null. */
  currentAgent(owner: string): Promise<AgentRecord | null>;
  /**
   * The fenced prepared-to-sending transition (deploy spec section 6): locks the agent row, checks the generation is
   * the owner's highest and the state allows the purpose, then writes the attempt's status and signature together.
   */
  beginSend(input: { readonly agentId: string; readonly decidedRevision: number; readonly purpose: AgentTxPurpose;
    readonly attemptKey: string; readonly signature: string; readonly updatedAt: string }): Promise<SendFence>;
  close(): Promise<void>;
}

export const MAX_LOCKED_PREPARES = 3;

/** The decision of beginSend from the locked row, shared by both implementations. */
export function sendFence(agent: AgentRecord | null, highestGeneration: number | null, purpose: AgentTxPurpose, decidedRevision: number): SendFence {
  if (!agent) return { ok: false, reason: 'unknown_agent' };
  if (agent.generation === undefined || highestGeneration === null || agent.generation !== highestGeneration) return { ok: false, reason: 'superseded' };
  if (agent.state === 'stopped' || agent.state === 'preparing') return { ok: false, reason: 'stopped' };
  if (isRiskAdding(purpose)) {
    if (agent.state !== 'running') return { ok: false, reason: 'not_running' };
    if ((agent.controlRevision ?? 0) !== decidedRevision) return { ok: false, reason: 'revision_changed' };
  }
  return { ok: true };
}

const byGenerationDesc = (a: AgentRecord, b: AgentRecord) =>
  (b.generation ?? -1) - (a.generation ?? -1) || (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0);

/** Memory implementation over the memory Store and execution store, for tests. Single-threaded, so each call is atomic. */
export function createMemoryOwnerOps(store: MemoryStore, execution: ExecutionStore): OwnerOpsStore {
  const held = new Set<string>();
  let active = 0;
  const allAgents = () => store.listAllAgents();
  const usage = (market: Market, exclude?: string) =>
    allAgents().filter((a) => a.market === market && a.state !== 'stopped' && a.agentId !== exclude).reduce((s, a) => s + a.depositedMicro, 0n);
  const highest = (owner: string) => {
    const gens = allAgents().filter((a) => a.owner === owner && a.generation !== undefined).map((a) => a.generation as number);
    return gens.length ? Math.max(...gens) : null;
  };
  const writer: OwnerOpsWriter = {
    async depositNeedsReview(owner) {
      return store.listOperations().some(op => op.kind === 'manual_deposit' && op.owner === owner &&
        op.observed?.depositNeedsReview === true && op.observed.depositBalanceReconciled !== true);
    },
    async orderNeedsReview(owner) {
      return store.listOperations().some(op => op.kind !== 'manual_deposit' && op.kind.startsWith('manual_') && op.owner === owner &&
        op.observed?.orderNeedsReview === true && op.observed.orderReconciled !== true);
    },
    async agentsOfOwner(owner) { return allAgents().filter((a) => a.owner === owner).sort(byGenerationDesc); },
    async openOperationsOfOwner(owner) {
      return store.listOperations().filter((o) => o.owner === owner && OPEN_OPERATION_STATUSES.includes(o.status));
    },
    async maxLastValidOfOlderAgents(owner, generation) {
      const older = allAgents().filter((a) => a.owner === owner && (a.generation === undefined || a.generation < generation));
      let max: bigint | null = null;
      for (const a of older) {
        for (const t of await execution.listAttempts({ agentId: a.agentId, statuses: ALL_ATTEMPT_STATUSES })) {
          const v = BigInt(t.lastValidBlockHeight);
          if (max === null || v > max) max = v;
        }
      }
      return max;
    },
    async insertDeployment(agent, operation, caps) {
      if (agent.generation === undefined) throw new TypeError('a deployment needs a generation');
      if ((highest(agent.owner) ?? 0) + 1 !== agent.generation) throw new StoreConflictError('agent_exists');
      const used = usage(agent.market);
      const after = used + agent.depositedMicro;
      if (after > caps.allStrategyCapMicro || (caps.strategyCapMicro !== null && after > caps.strategyCapMicro)) throw new CapReachedError();
      await store.insertAgent(agent);
      await store.insertOperation(operation);
    },
    async insertOwnerOperation(operation) { await store.insertOperation(operation); },
    async insertSwapOperation(operation, guard) {
      if (!swapPublishAllowed(await store.getAgent(guard.agentId), guard)) throw new StoreConflictError('state_changed');
      if (store.listOperations().some((o) => o.owner === operation.owner && OPEN_OPERATION_STATUSES.includes(o.status))) throw new OwnerBusyError();
      await store.insertOperation(operation);
    },
  };
  return {
    kind: 'memory',
    async withOwnerLock(owner, fn, opts) {
      if (held.has(owner)) throw new OwnerBusyError();
      const counted = !opts?.exempt;
      if (counted && active >= MAX_LOCKED_PREPARES) throw new OwnerOpsSaturatedError();
      held.add(owner);
      if (counted) active++;
      try { return await fn(writer); } finally { held.delete(owner); if (counted) active--; }
    },
    getOperation: (id) => store.getOperation(id),
    async listOpenOperations(limit) {
      return store.listOperations().filter((o) => OPEN_OPERATION_STATUSES.includes(o.status)).slice(0, limit);
    },
    async publishOperation(id, updatedAt) {
      const op = await store.getOperation(id);
      if (!op) throw new StoreConflictError('state_changed');
      return store.updateOperation(id, 'unpublished', { status: 'awaiting_signatures', transactions: op.transactions, updatedAt });
    },
    async settleOperation(id, expected, patch, change, activity) {
      const operation = await store.updateOperation(id, expected, patch);
      let agentApplied = false;
      if (change) {
        const a = await store.getAgent(change.agentId);
        if (a && change.fromStates.includes(a.state) && swapGuardHolds(change, a.carrySwap ?? null)) {
          await store.updateAgent(change.agentId, change.patch, a.state);
          agentApplied = true;
        }
      }
      for (const item of activity) await store.appendActivity(item);
      return { operation, agentApplied };
    },
    async addHints(id, hints, updatedAt) {
      const op = await store.getOperation(id);
      // Bytes of an unpublished operation never left the plane: a hint for it is refused (deploy spec section 2, step 12).
      if (!op || op.status === 'unpublished' || !OPEN_OPERATION_STATUSES.includes(op.status)) throw new StoreConflictError('state_changed');
      const status = op.status === 'awaiting_signatures' ? 'submitted' : op.status;
      return store.updateOperation(id, op.status, { status, transactions: op.transactions, updatedAt, hints });
    },
    async rememberDepositRefusal(id, evidence) {
      const op = await store.getOperation(id), tx = op?.transactions[0];
      if (!op || !BINDABLE.includes(op.kind) || op.status !== 'awaiting_signatures' || !tx || tx.depositRefusal) return;
      await store.updateOperation(id, op.status, { status: op.status, updatedAt: op.updatedAt, transactions: [{ ...tx, depositRefusal: evidence }] });
    },
    async bindDeposit(id, preparedHash, binding, at) {
      const op = await store.getOperation(id), tx = op?.transactions[0];
      // An agent action whose only hint is this very signature (the page posted it before submit) binds too: it is
      // the same identity, never a second one.
      const sameSignature = ['deploy', 'withdraw', 'revoke', 'swap_in', 'swap_out'].includes(op?.kind ?? '') && op?.status === 'submitted' &&
        !!op.hints?.length && op.hints.every((h) => h.signature === binding.signature);
      if (!op || !BINDABLE.includes(op.kind) || (op.status !== 'awaiting_signatures' && !sameSignature) || !tx ||
          tx.messageHash !== preparedHash || tx.depositBinding || (op.hints?.length && !sameSignature) ||
          Date.parse(op.expiresAt) <= Date.parse(at)) throw new StoreConflictError('state_changed');
      await store.updateOperation(id, op.status, { status: 'submitted', updatedAt: at,
        transactions: [{ ...tx, depositBinding: binding }], hints: [{ txId: tx.id, signature: binding.signature, status: 'pending' }] });
    },
    async saveScan(id, expected, scan, updatedAt) {
      const op = await store.getOperation(id);
      if (!op) throw new StoreConflictError('state_changed');
      return store.updateOperation(id, expected, { status: op.status, transactions: op.transactions, updatedAt, scan });
    },
    async marketUsageMicro(market, exclude) { return usage(market, exclude); },
    async currentAgent(owner) {
      const list = allAgents().filter((a) => a.owner === owner && a.generation !== undefined).sort(byGenerationDesc);
      return list[0] ?? null;
    },
    async beginSend({ agentId, decidedRevision, purpose, attemptKey, signature }) {
      const agent = await store.getAgent(agentId);
      const fence = sendFence(agent, agent ? highest(agent.owner) : null, purpose, decidedRevision);
      if (!fence.ok) return fence;
      const attempt = await execution.getAttempt(attemptKey);
      if (!attempt || attempt.agentId !== agentId || attempt.purpose !== purpose) return { ok: false, reason: 'unknown_agent' };
      await execution.updateAttempt(attemptKey, 'prepared', { status: 'sending', signature });
      return fence;
    },
    async close() {},
  };
}
