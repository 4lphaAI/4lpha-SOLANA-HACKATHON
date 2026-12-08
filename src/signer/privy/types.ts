// The agent signer seam (docs/specs/signer-privy.md v0.3). Only src/signer/privy/ signs; only src/chain/sender.ts
// sends. This module holds types only, so the executor and the Phoenix inspector can share them without importing
// the Privy SDK or the Rise SDK.
import type { Market } from '../../domain/markets.ts';

import type { GridAction, GridObservation, PlaceOrder } from '../../strategies/grid/io.ts';
import type { DcaIntentPayload } from '../../strategies/futures-dca/io.ts';
import type { GridPlan } from '../../strategies/grid/plan.ts';

export type GridLimits = Pick<GridPlan, 'slots' | 'lotsPerLevel' | 'maxLongLots' | 'maxShortLots' | 'stopLowerTicks' | 'stopUpperTicks'>;
export type GridPlanSource = (agentId: string) => Promise<GridLimits | null>;
export interface GridChainView extends Pick<GridObservation, 'observedSlot' | 'orders' | 'positions' | 'stops' | 'bestBidTicks' | 'bestAskTicks'> {
  readonly owner: string;
  readonly delegate: string;
  readonly market: Market;
  readonly readAtMs: number;
}
export interface GridPrice {
  readonly markMicro: bigint;
  readonly oracleMicro: bigint;
  readonly asOfMs: number;
}
export type GridPlacementView = GridChainView & GridPrice;
export type GridCancelIds = Extract<GridAction, { kind: 'cancel_by_id' }>['orders'];

/** One Privy server wallet per owner (ruling 7): the agent key, set as the main account's position authority. */
export interface AgentWallet {
  readonly owner: string;
  readonly walletId: string;
  readonly address: string;
}

/**
 * What a signed agent transaction may do; checked by code before Privy is asked, and by Privy's policy.
 * Risk-adding purposes are refused under the kill switch (ruled 2026-12-03); risk-reducing ones never are.
 */
export type AgentTxPurpose =
  | 'grid_place'
  | 'grid_stop'
  | 'entry_order'
  | 'increase_order'
  | 'swap_in'
  | 'reduce_order'
  | 'exit_order'
  | 'swap_out'
  | 'cancel'
  | 'stop'
  // Futures DCA (docs/specs/futures-dca.md section 6): only an agent whose strategy is futures-dca signs these, and
  // such an agent signs nothing else.
  | 'dca_open'
  | 'dca_place'
  | 'dca_bracket'
  | 'dca_stop'
  | 'dca_exit'
  | 'dca_cancel';

export const RISK_ADDING_PURPOSES: readonly AgentTxPurpose[] = ['grid_place', 'entry_order', 'increase_order', 'swap_in', 'dca_open', 'dca_place'];
export const DCA_PURPOSES: readonly AgentTxPurpose[] = ['dca_open', 'dca_place', 'dca_bracket', 'dca_stop', 'dca_exit', 'dca_cancel'];
export const isDcaPurpose = (p: AgentTxPurpose): boolean => DCA_PURPOSES.includes(p);
export const isRiskAdding = (p: AgentTxPurpose): boolean => RISK_ADDING_PURPOSES.includes(p);
export const isSwapPurpose = (p: AgentTxPurpose): boolean => p === 'swap_in' || p === 'swap_out';

export type TradeSide = 'buy' | 'sell';

/** The decision a transaction carries out, with the limits the inspector checks against the decoded message. */
export interface AgentIntent {
  readonly intentId: string;
  /** The market every order, cancel and stop must be in; the signer requires the agent's own market. */
  readonly market: Market;
  /** Largest total base-lot size the order instructions in the message may carry. */
  readonly maxBaseLots: bigint;
  /** Every order must carry the ReduceOnly flag. */
  readonly reduceOnly: boolean;
  /**
   * Every order instruction trades this one side, at or better than the worst price (ticks): a sell at or above,
   * a buy at or below. Null: the message may hold no order.
   */
  readonly order: { readonly side: TradeSide; readonly worstPriceTicks: bigint } | null;
  /**
   * The one position stop the message may place, bound exactly: the side it trades when it fires (a short's stop
   * buys back), its trigger and its execution price, in ticks. Null: the message may hold no stop.
   */
  readonly stop: { readonly tradeSide: TradeSide; readonly triggerTicks: bigint; readonly executionTicks: bigint } | null;
  readonly gridOrders?: readonly PlaceOrder[];
  readonly gridCancel?: 'all' | readonly number[];
  readonly gridCreateStopAccount?: boolean;
  readonly cancelIds?: GridCancelIds;
  /** For swaps: the exact header the swap instruction must carry. */
  readonly swap?: { readonly direction: TradeSide; readonly amountInAtoms: bigint; readonly minOutAtoms: bigint };
  /** Futures DCA: the engine's action and its deployment; the DCA signer checks it against its own reads (spec 6). */
  readonly dca?: DcaIntentPayload;
}

export interface AgentSignRequest {
  readonly gridState?: GridPlacementView;
  readonly agentId: string;
  readonly wallet: AgentWallet;
  readonly purpose: AgentTxPurpose;
  readonly intent: AgentIntent;
  /** Compiled transaction message bytes, fee payer = the 4lpha fee payer. */
  readonly message: Uint8Array;
  /**
   * SHA-256 of `message` (hex), the journal key and Privy's idempotency key: one key can only ever mean one
   * message. The signer recomputes it and refuses a mismatch.
   */
  readonly attemptKey: string;
}

export interface SignedAgentTx {
  /** Fully signed wire transaction (fee payer and agent). */
  readonly wire: Uint8Array;
  /** The transaction signature (the fee payer's, first signer), base58. */
  readonly signature: string;
  /** Programs found in the message, returned to the caller (not journaled yet). */
  readonly programs: readonly string[];
}

export type SignRefusal =
  | 'attempt_key_mismatch'
  | 'attempt_not_recorded'
  | 'wallet_mismatch'
  | 'wallet_misconfigured'
  | 'grid_mismatch'
  | 'exposure_breach'
  | 'market_mismatch'
  | 'fee_bound_mismatch'
  | 'swap_disabled'
  | 'lookup_table_not_allowed'
  | 'agent_not_active'
  | 'kill_switch'
  | 'message_invalid'
  | 'lookup_table_unresolved'
  | 'signer_set'
  | 'stale_blockhash'
  | 'program_not_allowed'
  | 'compute_budget_exceeded'
  | 'instruction_not_allowed'
  | 'foreign_account'
  | 'exceeds_size'
  | 'not_reduce_only'
  | 'price_out_of_bounds'
  | 'swap_mismatch'
  | 'fee_budget'
  | 'response_mismatch'
  | 'policy_rejected'
  | 'privy_unavailable'
  // Futures DCA: the detailed reason is DcaRefusedError.dcaReason (src/signer/privy/dca.ts).
  | 'dca_refused';

export class SignRefusedError extends Error {
  override readonly name = 'SignRefusedError';
  readonly reason: SignRefusal;
  constructor(reason: SignRefusal) {
    super(reason);
    this.reason = reason;
  }
}

/** A decoded instruction with every account resolved (lookup tables included). */
export interface ResolvedInstruction {
  readonly programAddress: string;
  readonly accounts: readonly { readonly address: string; readonly signer: boolean; readonly writable: boolean }[];
  readonly data: Uint8Array;
}

/** The message as the inspector sees it: resolved instructions plus the facts the signer already checked. */
export interface InspectableMessage {
  readonly feePayer: string;
  readonly signers: readonly string[];
  readonly instructions: readonly ResolvedInstruction[];
}

export interface InspectionInput {
  readonly grid?: { readonly limits: GridLimits; readonly state: GridPlacementView };
  readonly owner: string;
  readonly agent: string;
  readonly feePayer: string;
  readonly purpose: AgentTxPurpose;
  readonly intent: AgentIntent;
  readonly message: InspectableMessage;
}

export interface InspectionResult {
  readonly programs: readonly string[];
  readonly computeUnitLimit: number | null;
  readonly computeUnitPrice: bigint | null;
}

/**
 * The Phoenix-specific checks (signer spec section 3, checks 6 to 11). Implemented in src/venue/phoenix/inspect.ts;
 * it derives the trader, conditional orders and orderbook addresses itself and throws SignRefusedError.
 */
export interface TransactionInspector {
  inspect(input: InspectionInput): Promise<InspectionResult>;
}

export interface AgentSigner {
  /** Returns the owner's agent wallet, creating it once (idempotent per owner). Called only from deploy prepare. */
  ensureAgentWallet(owner: string): Promise<AgentWallet>;
  /** Pre-sign checks, then the agent signature through Privy, then the fee payer's co-signature. Never sends. */
  signAgentTransaction(req: AgentSignRequest): Promise<SignedAgentTx>;
}

/** Compute caps (signer spec check 7). The price cap is proposed. */
export const MAX_COMPUTE_UNIT_LIMIT = 1_400_000;
export const MAX_COMPUTE_UNIT_PRICE = 500_000n;
/** Lamports per signature (Solana base fee). */
export const LAMPORTS_PER_SIGNATURE = 5_000n;

/** Upper bound of what the fee payer pays for one transaction: base fees plus limit x price. */
export function feeBoundLamports(signatures: number, unitLimit: number | null, unitPrice: bigint | null): bigint {
  const priority = unitLimit !== null && unitPrice !== null ? (BigInt(unitLimit) * unitPrice + 999_999n) / 1_000_000n : 0n;
  return LAMPORTS_PER_SIGNATURE * BigInt(signatures) + priority;
}
