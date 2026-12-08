import type { ActivityInput, AgentPatch, AgentRecord } from './types.ts';
import type { RunValuation } from './run-valuation.ts';

// JSON-safe decimal strings keep exact base units across Postgres and memory.
export interface FillClaim {
  signature: string;
  slot: string;
  requested: string;
  observedDelta: string;
  beforeOwn: string;
  since: number;
  verified?: string;
  final?: boolean;
}
export interface CarryIntent {
  kind: 'open_short' | 'increase_short' | 'reduce_short' | 'swap_buy' | 'swap_sell' | 'place_stop' | 'cancel_stops';
  requested: string;
  beforeQ: string;
  beforeS: string;
  beforeOwn: string;
  // Journal watermark before runStep. One worker owns the agent.
  previousAttempts: string[];
  previousSlot: string;
  expectedStop?: { triggerTicks: string; executionTicks: string };
  since: number;
}
export interface CarryCheckpoint {
  valuation?: RunValuation | null;
  valuationContaminated?: boolean;
  /**
   * Set with every latch since 2026-12-07 (neutral-carry-live.ts). None: predates the pending-fill fix. 2: set before
   * 2026-12-08, before the swap-landing fix. 3: set since; never lifted.
   */
  valuationLatchVersion?: number;
  outsideCash: string;
  ownQ: string;
  ownS: string;
  observedQ: string;
  observedS: string;
  stopPresent: boolean;
  ownedStop?: string | null;
  /** Confirmed placement whose read-back showed no valid buy-back stop. */
  unrecognizedStopSignature?: string | null;
  autoSaleDetected?: boolean;
  slot: string;
  enteredAtMs: number | null;
  lastExitAtMs: number | null;
  lastEvaluableAtMs: number | null;
  lastBandCheckAtMs: number | null;
  lastRebalanceAtMs: number | null;
  nonUrgent: number[];
  lastReadyAtMs: number | null;
  exit: string | null;
  unwind: boolean;
  failures: number[];
  retryAt: number;
  latched: boolean;
  invalid: { kind: string; count: number } | null;
  intent: CarryIntent | null;
  increase: FillClaim | null;
  reductions: FillClaim[];
  trimSale: boolean;
  rebalance: { completesOn: 'align' | 'buy' | 'trim'; urgent: boolean } | null;
  cleanup: boolean;
  activity: (ActivityInput & { receipt: string }) | null;
}
export function initialCheckpoint(outsideCash: bigint): CarryCheckpoint {
  return {
    outsideCash: String(outsideCash), ownQ: '0', ownS: '0', observedQ: '0', observedS: '0', stopPresent: false, ownedStop: null, unrecognizedStopSignature: null, autoSaleDetected: false, slot: '0',
    enteredAtMs: null, lastExitAtMs: null, lastEvaluableAtMs: null, lastBandCheckAtMs: null, lastRebalanceAtMs: null,
    nonUrgent: [], lastReadyAtMs: null, exit: null, unwind: false, failures: [], retryAt: 0, latched: false,
    invalid: null, intent: null, increase: null, reductions: [], trimSale: false, rebalance: null, cleanup: false, activity: null,
  };
}
export interface CarryLock {
  check(): Promise<void>;
  release(): Promise<void>;
}
export interface CarryStore {
  /** The operator-run worker's heartbeat (docs/specs/owner-swaps.md section 4.2). */
  beatCarry(agentId: string, generation: number, atMs: number): Promise<void>;
  carryBeat(agentId: string): Promise<{ readonly generation: number; readonly atMs: number } | null>;
  lockCarry(id: string): Promise<CarryLock | null>;
  getCarry(id: string): Promise<CarryCheckpoint | null>;
  commitCarry(expected: AgentRecord, patch: AgentPatch, checkpoint: CarryCheckpoint): Promise<AgentRecord>;
}
