// Persistence seam. The HTTP layer and the workers see only this interface; Postgres in production,
// memory for tests and local development. One active agent per owner is enforced here (ruling 7).
import type { CarryStore } from './carry.ts';
import type { Market, StrategyId } from '../domain/markets.ts';

export type AgentState = 'preparing' | 'running' | 'paused' | 'held' | 'stopping' | 'stopped' | 'error';
export type HeldReason =
  | 'funding_exit'
  | 'cap_reached'
  | 'reconcile_pending'
  | 'delegate_missing'
  | 'foreign_positions'
  | 'kill_switch'
  | 'venue_unavailable'
  | 'swap_unavailable'
  | 'fee_budget_exhausted'
  | 'phoenix_session_lost'
  // Owner-signed swaps (docs/specs/owner-swaps.md section 5).
  | 'swap_in_pending'
  | 'swap_out_pending'
  | 'exit_needs_owner'
  | 'swap_receipt_mismatch'
  | 'spot_residual'
  | 'foreign_spot'
  /** The short fell below the spot while hedged (its stop fired, or Phoenix reduced it): press Stop. */
  | 'hedge_lost';
export type ActivityKind =
  | 'deployed'
  | 'opened'
  | 'rebalanced'
  | 'funding_paid'
  | 'exited'
  | 'grid_fill'
  | 'regime_switch'
  | 'paused'
  | 'resumed'
  | 'stopped'
  | 'withdrawn'
  | 'revoked'
  | 'held'
  | 'error'
  /** An owner-signed collateral swap landed (docs/specs/owner-swaps.md). */
  | 'swapped';
export type OperationKind = 'deploy' | 'withdraw' | 'revoke' | 'swap_in' | 'swap_out' | 'manual_order' | 'manual_cancel' | 'manual_close' | 'manual_deposit' | 'manual_withdraw';

/** Neutral Carry's owner-signed swap phase (docs/specs/owner-swaps.md section 4.1), separate from heldReason. */
export type CarrySwapPhase = 'awaiting_swap_in' | 'hedging' | 'hedged' | 'awaiting_swap_out' | 'closing' | 'done';

/** The persisted swap record on a Neutral Carry agent. Atoms of the market's spot asset, as decimal strings. */
export interface CarrySwapState {
  readonly generation: number;
  readonly phase: CarrySwapPhase;
  /** What the swap in verifiably bought. */
  readonly ownedSpotAtoms: string;
  /** The only amount used for hedge and exit sizing: never raised without a new verified receipt. */
  readonly remainingOwnedAtoms: string;
  /** Spot above the verified amount after an ambiguous receipt: shown, never hedged or sold by the plane. */
  readonly unattributedAtoms: string;
  /** Operations whose sale amount was debited (each once). */
  readonly debitedOperations: readonly string[];
  readonly receiptSignature: string | null;
  readonly receiptSlot: string | null;
  /** When the swap in landed (ISO), for the hedge alert. */
  readonly landedAt: string | null;
  readonly hedgeIncompleteSince: string | null;
  /** No swap in is prepared after this (ISO): 30 minutes after the deploy confirm. */
  readonly swapInDeadline: string | null;
  /** The receipt was ambiguous (section 3.5): stays visible after the hedge. */
  readonly receiptMismatch: boolean;
  readonly updatedAt: string;
}
/** `unpublished` is internal (deploy spec v0.6 section 2, step 12): its bytes are never returned. */
export type OperationStatus = 'unpublished' | 'awaiting_signatures' | 'submitted' | 'partially_landed' | 'confirmed' | 'failed' | 'expired';
export const OPEN_OPERATION_STATUSES: readonly OperationStatus[] = ['unpublished', 'awaiting_signatures', 'submitted'];

export interface AgentRecord {
  readonly agentId: string;
  readonly owner: string;
  readonly portfolioIndex: 0;
  readonly subaccountIndex: 0;
  readonly agentKey: string;
  readonly state: AgentState;
  readonly heldReason: HeldReason | null;
  readonly pausedFrom?: { state: AgentState; reason: HeldReason | null } | null;
  readonly resumeToken?: string | null;
  readonly strategyId: StrategyId;
  readonly market: Market;
  readonly preset: string;
  readonly params: Readonly<Record<string, number>>;
  /** The allocation the owner picked (deploy spec section 2): immutable after insert. */
  readonly depositedMicro: bigint;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly stoppedAt: string | null;
  readonly updatedAt: string;
  /** Deployment generation per owner (deploy spec v0.5 section 5); absent on rows made before it. */
  readonly generation?: number;
  /** Incremented by every state change (deploy spec section 6, beginSend). */
  readonly controlRevision?: number;
  /** The normalized draft the owner approved (deploy spec section 2). */
  readonly draft?: Readonly<Record<string, unknown>> | null;
  /** Grid: the fixed plan reviewed at signing, big integers as decimal strings (deploy spec section 2, step 6). */
  readonly plan?: Readonly<Record<string, unknown>> | null;
  /** Neutral Carry's owner-signed swap record (docs/specs/owner-swaps.md section 4.1); null for other strategies. */
  readonly carrySwap?: CarrySwapState | null;
}

/** `depositedMicro` is deliberately absent: the allocation never changes after insert (deploy spec v0.5, B14). */
export type AgentPatch = Partial<Pick<AgentRecord, 'state' | 'heldReason' | 'startedAt' | 'stoppedAt' | 'pausedFrom' | 'resumeToken' | 'carrySwap'>>;

export interface ActivityInput {
  readonly receipt?: string;
  readonly agentId: string;
  readonly t: string;
  readonly kind: ActivityKind;
  readonly text: string;
  readonly signature: string | null;
}

export interface ActivityRecord extends ActivityInput {
  readonly seq: number;
}

export interface OperationTx {
  readonly depositRefusal?: { readonly hash: string; readonly count: number; readonly programs: string[]; readonly lengths: number[] };
  readonly depositBinding?: { readonly hash: string; readonly signature: string; readonly messageBase64: string };
  readonly id: string;
  /** SHA-256 of the prepared message bytes: confirm checks the landed transaction against it. */
  readonly messageHash: string;
  /** The blockhash's last valid block height (decimal string); null before the transaction is built. */
  readonly lastValidBlockHeight: string | null;
  readonly signature: string | null;
  readonly landed: boolean;
  readonly error: string | null;
  /** The landed slot (decimal string), once known. */
  readonly slot?: string | null;
}

export type OperationPatch = Pick<OperationRecord, 'status' | 'transactions' | 'updatedAt'> &
  Partial<Pick<OperationRecord, 'hints' | 'observed' | 'scan' | 'landedSignature'>>;

/** A signature posted by the web app: a hint, never proof (deploy spec section 4). */
export interface OperationHint {
  readonly txId: string;
  readonly signature: string;
  readonly status: 'pending' | 'rejected' | 'matched';
}

/** What the owner's transaction is meant to do; the semantic check and the outcomes read it. */
export interface OperationIntent {
  readonly agentKey: string;
  readonly positionAuthorityTarget: string | null;
  readonly depositMicro?: string;
  readonly withdrawMicro?: string;
  readonly swapsEnabled?: boolean | null;
  readonly amountMicro?: string;
  readonly generation: number;
  /** Owner-signed swaps (docs/specs/owner-swaps.md section 3): what was frozen at prepare. */
  readonly swap?: SwapIntent;
}

/** Atoms of the spot asset and micro-USDC as decimal strings; buy = USDC in, spot out; sell = spot in, USDC out. */
export interface SwapIntent {
  readonly direction: 'buy' | 'sell';
  readonly market: Market;
  readonly amountInAtoms: string;
  readonly minOutAtoms: string;
  readonly fairOutAtoms: string;
  readonly expectedOutAtoms: string | null;
  /** Fair x 10300 / 10000: a delta above it is not credited (section 3.5). */
  readonly upperBoundAtoms: string;
  readonly baselineSpotAtoms: string;
  readonly baselineQuoteMicro: string;
  readonly readSlot: string;
  /** The message's blockhash and the context slot S0 of the plane RPC's "valid" answer at prepare (section 3.1). */
  readonly blockhash: string;
  readonly validitySlot: string;
  /** Where the exact receipt is read in the landed transaction: a token account's delta, or an account's lamports. */
  readonly receiptAccount: string | null;
  readonly receiptKind: 'token' | 'lamports';
}

/** Stop or Pause while a swap operation is open (ruling 9): 409 swap_in_flight. */
export class SwapInFlightError extends Error {
  override readonly name = 'SwapInFlightError';
}

/** The discovery scan's progress (deploy spec section 4, step 2). */
export interface OperationScan {
  readonly preparedSeen?: string;
  readonly preparedFailed?: boolean;
  readonly boundSeen?: string;
  /** A bound order only: another landed message with the prepare's blockhash (docs/specs/solflare-orders.md R1). */
  readonly otherSeen?: string;
  readonly expirySlot: string;
  readonly cursor: string | null;
  /** Set once the scan restarted because the chain looked as if the transaction landed (audit finding 2). */
  readonly rechecked?: boolean;
}

/**
 * Chain state read at prepare (audit N4): confirm and the reconciler compare against it, so "the deposit
 * landed" or "the delegation landed" is never inferred from current state alone.
 */
export interface OperationBaseline {
  readonly traderExists: boolean;
  readonly positionAuthority: string | null;
  /** Phoenix's quote collateral field, verbatim, before the operation. */
  readonly quoteCollateralRaw: string | null;
  /** The newest signature touching the trader account before the operation (null for a new trader). */
  readonly latestTraderSignature: string | null;
  readonly readAtSlot: string;
  readonly swapsDisabled?: boolean | null;
  /** The newest FINALIZED signature touching the trader account at prepare: discovery must reach it. */
  readonly boundary?: { readonly signature: string | null; readonly slot: string } | null;
}

export interface OperationRecord {
  readonly operationId: string;
  readonly kind: OperationKind;
  readonly agentId: string;
  readonly owner: string;
  readonly status: OperationStatus;
  /** The normalized draft or request this operation was prepared from, hashed (an identical repeat is idempotent). */
  readonly requestHash: string;
  readonly baseline: OperationBaseline;
  readonly transactions: readonly OperationTx[];
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** v0.5 fields; absent on operations made before them. */
  readonly identityHash?: string;
  readonly intent?: OperationIntent;
  /** The prepare response, returned unchanged to an identical retry. */
  readonly prepared?: Readonly<Record<string, unknown>> | null;
  readonly hints?: readonly OperationHint[];
  readonly observed?: Readonly<Record<string, unknown>> | null;
  readonly scan?: OperationScan | null;
  readonly landedSignature?: string | null;
}

export class StoreConflictError extends Error {
  override readonly name = 'StoreConflictError';
  readonly reason: 'agent_exists' | 'state_changed';
  constructor(reason: 'agent_exists' | 'state_changed') {
    super(reason);
    this.reason = reason;
  }
}

export interface ActivityPage {
  readonly items: readonly ActivityRecord[];
  readonly nextCursor: string | null;
}

export interface Store extends CarryStore {
  /** A challenge can create only one session, including after logout. Only hashes reach the store. */
  createOwnerSession(challenge: string, tokenHash: string, owner: string, expiresMs: number, nowMs: number): Promise<boolean>;
  sessionOwner(tokenHash: string, nowMs: number): Promise<string | null>;
  revokeOwnerSession(tokenHash: string): Promise<void>;
  readonly kind: 'memory' | 'postgres';
  /** Newest first: every agent not stopped, plus agents stopped at or after `stoppedSince`. */
  listAgentsByOwner(owner: string, stoppedSince: string): Promise<readonly AgentRecord[]>;
  /** Marketplace: agents running or held (an automatic hold keeps the run alive), per strategy and market. */
  runningCounts(): Promise<readonly { strategyId: StrategyId; market: Market; count: number; agentIds: string[] }[]>;
  getAgent(agentId: string): Promise<AgentRecord | null>;
  /** Throws StoreConflictError('agent_exists') when the owner already has an agent that is not stopped. */
  insertAgent(agent: AgentRecord): Promise<void>;
  /** Applies the patch only when the current state equals `expectedState` (when given); null if unknown. */
  updateAgent(agentId: string, patch: AgentPatch, expectedState?: AgentState): Promise<AgentRecord | null>;
  /**
   * Like updateAgent, in one transaction under the agent row lock, refused with SwapInFlightError while a swap
   * operation of the agent is open (docs/specs/owner-swaps.md ruling 9 and section 3.1).
   */
  updateAgentUnlessSwapOpen(agentId: string, patch: AgentPatch, expectedState: AgentState): Promise<AgentRecord | null>;
  /** Whether a swap operation of the agent is open (the worker waits before trimming on a spot drop). */
  hasOpenSwapOperation(agentId: string): Promise<boolean>;
  appendActivity(input: ActivityInput): Promise<ActivityRecord>;
  /** Newest first; `cursor` is an opaque value from a previous page. */
  listActivity(agentId: string, cursor: string | null, limit: number): Promise<ActivityPage>;
  getOperation(operationId: string): Promise<OperationRecord | null>;
  /** Creates an operation; throws StoreConflictError('state_changed') when the id exists. */
  insertOperation(op: OperationRecord): Promise<void>;
  /** Compare-and-set: applies the patch only when the current status equals `expectedStatus`. */
  updateOperation(operationId: string, expectedStatus: OperationStatus, patch: OperationPatch): Promise<OperationRecord>;
  /**
   * The 4lpha-wide cap: deposits of agents in `market` that are not stopped. A `preparing` agent counts only
   * as a short reservation (created at or after `reservedSince`), so abandoned prepares cannot fill the cap.
   */
  activeDepositsMicro(market: Market, reservedSince: string): Promise<bigint>;
  close(): Promise<void>;
}

export const isActiveState = (s: AgentState): boolean => s !== 'stopped';
