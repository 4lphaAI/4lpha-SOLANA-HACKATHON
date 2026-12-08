// Neutral Carry's owner-signed swap record (docs/specs/owner-swaps.md v0.5 sections 3.5 and 4.1): the phase
// transitions and the owned-atoms accounting. Pure: callers persist the result with a swap-guarded agent change.
// Every amount is in atoms of the market's spot asset; the record keeps them as decimal strings.
import type { CarrySwapPhase, CarrySwapState } from '../../store/types.ts';

/** Section 4.5 (proposed): no swap in is prepared later than this after the deploy confirm. */
export const SWAP_IN_DEADLINE_MS = 30 * 60_000;
/** Section 4.2 (proposed): an incomplete hedge is shown and alerted this long after the landing. */
export const HEDGE_ALERT_MS = 2 * 60_000;

export class SwapPhaseError extends Error {
  override readonly name = 'SwapPhaseError';
}

const big = (s: string) => BigInt(s);
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const nonNegative = (v: bigint, what: string) => {
  if (v < 0n) throw new SwapPhaseError(`${what} must not be negative`);
  return v;
};

/** The record a Neutral Carry deploy confirm writes: waiting for the owner's swap in. */
export function initialSwapState(generation: number, nowMs: number): CarrySwapState {
  const now = new Date(nowMs).toISOString();
  return {
    generation, phase: 'awaiting_swap_in', ownedSpotAtoms: '0', remainingOwnedAtoms: '0', unattributedAtoms: '0',
    debitedOperations: [], receiptSignature: null, receiptSlot: null, landedAt: null, hedgeIncompleteSince: null,
    swapInDeadline: new Date(nowMs + SWAP_IN_DEADLINE_MS).toISOString(), receiptMismatch: false, updatedAt: now,
  };
}

/** Whether a new swap in may still be prepared (section 3.2): in `awaiting_swap_in`, before the deadline. */
export function swapInOpen(s: CarrySwapState, nowMs: number): boolean {
  return s.phase === 'awaiting_swap_in' && s.swapInDeadline !== null && nowMs < Date.parse(s.swapInDeadline);
}

export interface SwapInReceipt {
  /** The exact transaction-local delta, or null when none could be attributed. */
  readonly exactAtoms: bigint | null;
  readonly minOutAtoms: bigint;
  /** Fair x 10300 / 10000: the upper bound for crediting a delta (section 3.5). */
  readonly upperBoundAtoms: bigint;
  /** The trader's spot from a read at or after the landing slot. */
  readonly currentSpotAtoms: bigint;
  readonly signature: string;
  readonly slot: bigint;
  readonly landedAtMs: number;
}

/**
 * Section 3.5: the swap in landed. Exact evidence within [min out, upper bound] is credited in full; anything else
 * credits min out only (the swap fails below it), records the spot above it as unattributed and marks the receipt
 * as mismatched. The phase becomes `hedging`.
 */
export function applySwapIn(s: CarrySwapState, r: SwapInReceipt, nowMs: number): CarrySwapState {
  if (s.phase !== 'awaiting_swap_in') throw new SwapPhaseError(`a swap in cannot settle in ${s.phase}`);
  if (r.minOutAtoms <= 0n) throw new SwapPhaseError('min out must be positive');
  const spot = nonNegative(r.currentSpotAtoms, 'current spot');
  // A bound below min out (prepare refuses it; Fable audit H2) credits min out as mismatched, never throws: a landed
  // swap must always settle.
  const exactOk = r.upperBoundAtoms >= r.minOutAtoms && r.exactAtoms !== null && r.exactAtoms >= r.minOutAtoms && r.exactAtoms <= r.upperBoundAtoms;
  const verified = exactOk ? (r.exactAtoms as bigint) : r.minOutAtoms;
  const remaining = min(verified, spot);
  const unattributed = exactOk ? 0n : (spot > verified ? spot - verified : 0n);
  return {
    ...s, phase: 'hedging', ownedSpotAtoms: String(verified), remainingOwnedAtoms: String(remaining), unattributedAtoms: String(unattributed),
    receiptSignature: r.signature, receiptSlot: String(r.slot), landedAt: new Date(r.landedAtMs).toISOString(),
    receiptMismatch: !exactOk, updatedAt: new Date(nowMs).toISOString(),
  };
}

/** Section 3.5: every drop in spot (an auto-sale or anything else) clamps the owned amount; it never rises. */
export function clampToSpot(s: CarrySwapState, currentSpotAtoms: bigint, nowMs: number): CarrySwapState {
  const spot = nonNegative(currentSpotAtoms, 'current spot');
  const remaining = min(big(s.remainingOwnedAtoms), spot);
  const unattributed = min(big(s.unattributedAtoms), spot > remaining ? spot - remaining : 0n);
  if (String(remaining) === s.remainingOwnedAtoms && String(unattributed) === s.unattributedAtoms) return s;
  return { ...s, remainingOwnedAtoms: String(remaining), unattributedAtoms: String(unattributed), updatedAt: new Date(nowMs).toISOString() };
}

export interface SwapOutReceipt {
  readonly operationId: string;
  /** The exact transaction-local sale amount, or null when none could be attributed. */
  readonly soldAtoms: bigint | null;
  /** The trader's spot from a fresh read at or after the landing slot. */
  readonly currentSpotAtoms: bigint;
}

/**
 * Section 3.5: the owner's sale landed. Its exact amount is debited once per operation (a replay debits nothing),
 * then the owned amount clamps to the current spot. Only exactly zero spot moves the phase to `closing`; any
 * residual stays in `awaiting_swap_out`.
 */
export function applySwapOut(s: CarrySwapState, r: SwapOutReceipt, nowMs: number): CarrySwapState {
  if (s.phase !== 'awaiting_swap_out') throw new SwapPhaseError(`a swap out cannot settle in ${s.phase}`);
  let next = s;
  if (!s.debitedOperations.includes(r.operationId)) {
    const sold = r.soldAtoms === null ? 0n : nonNegative(r.soldAtoms, 'sold atoms');
    const remaining = big(s.remainingOwnedAtoms);
    next = {
      ...s, remainingOwnedAtoms: String(sold >= remaining ? 0n : remaining - sold),
      debitedOperations: [...s.debitedOperations, r.operationId], updatedAt: new Date(nowMs).toISOString(),
    };
  }
  next = clampToSpot(next, r.currentSpotAtoms, nowMs);
  return r.currentSpotAtoms === 0n ? { ...next, phase: 'closing', updatedAt: new Date(nowMs).toISOString() } : next;
}

/** Section 4.4: Stop accepted. With spot, wait for the owner's sale; without, close at once. */
export function afterStop(s: CarrySwapState, currentSpotAtoms: bigint, nowMs: number): CarrySwapState {
  const allowed: readonly CarrySwapPhase[] = ['hedging', 'hedged'];
  if (!allowed.includes(s.phase)) throw new SwapPhaseError(`Stop cannot move the swap phase from ${s.phase}`);
  const clamped = clampToSpot(s, currentSpotAtoms, nowMs);
  return { ...clamped, phase: currentSpotAtoms === 0n ? 'closing' : 'awaiting_swap_out', updatedAt: new Date(nowMs).toISOString() };
}

/** Atoms of the spot asset in one perp base lot. */
export function atomsPerLot(assetDecimals: number, baseLotDecimals: number): bigint {
  if (!Number.isInteger(assetDecimals) || !Number.isInteger(baseLotDecimals) || baseLotDecimals > assetDecimals || baseLotDecimals < 0) {
    throw new SwapPhaseError('a base lot must be a whole number of atoms');
  }
  return 10n ** BigInt(assetDecimals - baseLotDecimals);
}

/** Section 4.2: the hedge target in lots, from the remaining owned atoms capped by the current spot. */
export function hedgeTargetLots(s: CarrySwapState, currentSpotAtoms: bigint, perLot: bigint): bigint {
  if (perLot <= 0n) throw new SwapPhaseError('atoms per lot must be positive');
  return min(big(s.remainingOwnedAtoms), nonNegative(currentSpotAtoms, 'current spot')) / perLot;
}

/**
 * Section 3.5 exit amount: a swap out sells at most the remaining owned atoms; any spot above them is shown as
 * excess (unattributed or foreign) and is never sold by the plane.
 */
export function exitAmount(s: CarrySwapState, currentSpotAtoms: bigint): { readonly sellAtoms: bigint; readonly excessAtoms: bigint } {
  const spot = nonNegative(currentSpotAtoms, 'current spot');
  const sell = min(spot, big(s.remainingOwnedAtoms));
  return { sellAtoms: sell, excessAtoms: spot - sell };
}

/** Section 4.2: when the hedge has been incomplete for longer than the alert time, the time to show; else null. */
export function hedgeIncompleteSince(s: CarrySwapState, residualLots: bigint, nowMs: number): string | null {
  if (s.phase !== 'hedging' || residualLots <= 0n || s.landedAt === null) return null;
  return nowMs - Date.parse(s.landedAt) > HEDGE_ALERT_MS ? s.landedAt : null;
}
