// Owner-signed swaps in the owner-operation machinery (docs/specs/owner-swaps.md v0.5 sections 3.1 to 3.5): the
// swap_in and swap_out prepare, their lifetime rules, discovery before expiry, and the receipt at settle. Phoenix
// builds each swap and the plane checks it (the builder seam, section 3.4); the owner's wallet signs and sends it.
// Nothing here signs, sends or resends.
import { randomUUID } from 'node:crypto';
import { AppError } from '../../http/envelope.ts';
import type { Market } from '../../domain/markets.ts';
import { OwnerBusyError, type AgentChange, type OwnerOpsWriter } from '../../store/owner-ops.ts';
import {
  type ActivityInput, type AgentRecord, type CarrySwapState, type OperationHint, type OperationIntent, type OperationKind,
  type OperationPatch, type OperationRecord, type SwapIntent, StoreConflictError,
} from '../../store/types.ts';
import { applySwapIn, applySwapOut, exitAmount, swapInOpen } from '../../strategies/neutral-carry/swap-phase.ts';
import { SWAP_ASSETS } from '../../venue/phoenix/owner-ops/swap-price.ts';
import { formatScaled } from '../../lib/decimal.ts';
import { messageHashHex, unsignedWireBase64 } from '../transactions.ts';
import type { AccountReader } from '../../venue/phoenix/owner-ops/account.ts';
import type { DeployRpc, LandedTransaction } from './rpc.ts';
import type { PreparedOperation } from './types.ts';

/** Section 3.1: Phoenix's last valid height must lie within this many blocks above the plane's confirmed height. */
export const LIFETIME_WINDOW_BLOCKS = 300n;
/** Section 3.2: the worker's heartbeat may be at most this old when swap-in bytes are released. */
export const WORKER_HEARTBEAT_MAX_MS = 30_000;
const EXPIRES_DISPLAY_MS = 60_000;
const DISCOVERY_PAGE = 50;

export const isSwapKind = (k: OperationKind): k is 'swap_in' | 'swap_out' => k === 'swap_in' || k === 'swap_out';

/** What the builder returns once Phoenix built the swap and every check of section 3.4 passed. */
export interface BuiltSwap {
  readonly messageBytes: Uint8Array;
  /** The message's lookup tables resolved at confirmed through the plane RPC. */
  readonly lookupTables: Readonly<Record<string, readonly string[]>>;
  readonly blockhash: string;
  readonly lastValidBlockHeight: bigint;
  readonly amountInAtoms: bigint;
  readonly minOutAtoms: bigint;
  readonly expectedOutAtoms: bigint | null;
  readonly fairOutAtoms: bigint;
  readonly upperBoundAtoms: bigint;
  readonly programs: readonly string[];
  readonly receiptAccount: string | null;
  readonly receiptKind: 'token' | 'lamports';
}

/** A swap the builder refused (a failed check): answered as swap_unusable, nothing prepared. */
export class SwapRefusal extends Error {
  override readonly name = 'SwapRefusal';
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

export interface OwnerSwapBuilder {
  /** Ruling 6: the market's owner-signed fixtures are pinned and its checks pass. */
  ready(market: Market): boolean;
  /**
   * Asks Phoenix for the swap with the owner's session and runs every check of section 3.4. Throws SwapRefusal,
   * AppError('phoenix_session_missing') or AppError('venue_unavailable').
   */
  build(input: { readonly owner: string; readonly market: Market; readonly direction: 'buy' | 'sell'; readonly amountInAtoms: bigint }): Promise<BuiltSwap>;
}

/** Section 3.2: the facts checked before swap-in bytes are released. */
export interface SwapReadiness {
  killSwitch(): boolean;
  /** The entry rule on fresh funding data. */
  entryEligible(market: Market): Promise<boolean>;
  /** The expected short (from the fair spot out) fits the caps and the margin left after fees. */
  hedgeFits(market: Market, expectedSpotAtoms: bigint): Promise<boolean>;
  /** The operator-run worker's heartbeat for this agent and generation. */
  workerBeat(agentId: string): Promise<{ readonly generation: number; readonly atMs: number } | null>;
}

/** The pieces of the owner-operation service the swap operations reuse. */
export interface SwapCore {
  readonly rpc: DeployRpc;
  readonly account: AccountReader;
  readonly builder: OwnerSwapBuilder;
  readonly readiness: SwapReadiness;
  readonly now: () => number;
  readonly log: (level: 'info' | 'warn' | 'error', event: string, fields?: Record<string, unknown>) => void;
  getAgent(agentId: string): Promise<AgentRecord | null>;
  lock<T>(owner: string, fn: (w: OwnerOpsWriter) => Promise<T>): Promise<T>;
  /** Hints only, no discovery (inside the owner lock). */
  refreshHintsOnly(op: OperationRecord): Promise<OperationRecord>;
  settle(op: OperationRecord, patch: OperationPatch, change: AgentChange | null, activity: readonly ActivityInput[]): Promise<{ readonly operation: OperationRecord; readonly agentApplied: boolean }>;
  appendActivity(item: ActivityInput): Promise<void>;
  boundaryOf(trader: string): Promise<{ readonly signature: string | null; readonly slot: string }>;
  identityHash(owner: string, generation: number, kind: OperationKind, request: unknown): string;
}

const invalid = (field: string, rule: string, message: string): never => {
  throw new AppError('validation_failed', message, 400, { errors: [{ field, rule, message }] });
};

const atomsText = (atoms: bigint, market: Market) => `${formatScaled(atoms, SWAP_ASSETS[market].decimals)} ${market === 'SOL' ? 'SOL' : SWAP_ASSETS[market].symbol}`;
const usdcText = (micro: bigint) => `${formatScaled(micro, 6)} USDC`;

export function createSwapOperations(core: SwapCore) {
  const iso = () => new Date(core.now()).toISOString();
  const activityFor = (op: OperationRecord, kind: ActivityInput['kind'], text: string, signature: string | null): ActivityInput =>
    ({ agentId: op.agentId, t: iso(), kind, text, signature, receipt: `op:${op.operationId}:${kind}` });

  /** Section 3.1: still valid to hand out the same bytes. */
  async function stillValid(op: OperationRecord): Promise<boolean> {
    const t0 = op.transactions[0];
    const sw = op.intent?.swap;
    if (!t0?.lastValidBlockHeight || !sw) return false;
    if ((await core.rpc.blockHeight('confirmed')) > BigInt(t0.lastValidBlockHeight)) return false;
    return (await core.rpc.blockhashValid(sw.blockhash, 'confirmed')).valid;
  }

  /**
   * Section 3.1: the message can no longer land: the finalized height passed its last valid height AND the plane
   * RPC answers "not valid" at finalized in a context at or after S0. A node behind S0 (or any error): not proven.
   */
  async function cannotLand(op: OperationRecord): Promise<boolean> {
    const t0 = op.transactions[0];
    const sw = op.intent?.swap;
    if (!t0?.lastValidBlockHeight || !sw) return false;
    try {
      if ((await core.rpc.finalized()).height <= BigInt(t0.lastValidBlockHeight)) return false;
      const v = await core.rpc.blockhashValid(sw.blockhash, 'finalized', BigInt(sw.validitySlot));
      return !v.valid && v.contextSlot >= BigInt(sw.validitySlot);
    } catch {
      return false;
    }
  }

  /**
   * Section 3.1 (Astra round 2, M5): before expiry, scan the trader's newest finalized signatures down to the
   * boundary for an exact-hash match. Never declares expiry. Returns the match or null.
   */
  async function discover(op: OperationRecord): Promise<{ signature: string; tx: LandedTransaction } | null> {
    const t0 = op.transactions[0];
    const boundary = op.baseline.boundary;
    if (!t0 || !boundary) return null;
    // A Solflare-changed swap bound by submit: only that exact message and signature counts (the owner signed nothing else).
    const bound = t0.depositBinding ?? null;
    const expected = bound?.hash ?? t0.messageHash;
    const trader = (await core.account.chain(op.owner, { commitment: 'confirmed' })).traderAddress;
    const list = await core.rpc.signatures(trader, { limit: DISCOVERY_PAGE });
    for (const entry of list) {
      if (boundary.signature ? entry.signature === boundary.signature : entry.slot < BigInt(boundary.slot)) return null;
      const tx = await core.rpc.transaction(entry.signature);
      if (tx && messageHashHex(tx.messageBytes) === expected && (!bound || entry.signature === bound.signature)) return { signature: entry.signature, tx };
    }
    return null;
  }

  async function prepareSwap(owner: string, agentId: string): Promise<PreparedOperation> {
    return core.lock(owner, async (w) => {
      const agents = await w.agentsOfOwner(owner);
      const current = agents.find((a) => a.generation !== undefined) ?? null;
      if (!agents.some((a) => a.agentId === agentId)) throw new AppError('not_found', 'Unknown agent.');
      if (!current || current.agentId !== agentId) throw new AppError('agent_exists', 'This is not your current agent.');
      const s = current.carrySwap ?? null;
      const generation = current.generation as number;
      // Smart Switch's Arbitrage leg uses the same owner-signed swaps (docs/specs/regime-switch-worker.md section 7).
      if ((current.strategyId !== 'neutral-carry' && current.strategyId !== 'regime') || !s || s.generation !== generation) return invalid('agentId', 'no_swap', 'This agent has no swap to sign.');
      // The direction comes from the persisted phase, never from heldReason (section 3).
      const direction = s.phase === 'awaiting_swap_in' ? 'buy' : s.phase === 'awaiting_swap_out' ? 'sell' : null;
      if (direction === null) return invalid('agentId', 'no_swap', 'There is no swap to sign right now.');
      const kind = direction === 'buy' ? 'swap_in' : 'swap_out';
      const expectedState = direction === 'buy' ? 'held' : 'stopping';
      if (current.state !== expectedState) return invalid('agentId', 'no_swap', 'There is no swap to sign right now.');
      const identity = core.identityHash(owner, generation, kind, {});
      for (const op of await w.openOperationsOfOwner(owner)) await core.refreshHintsOnly(op);
      for (const op of await w.openOperationsOfOwner(owner)) {
        if (op.kind === kind && op.identityHash === identity && op.status !== 'unpublished' && await stillValid(op)) return op.prepared as unknown as PreparedOperation;
        throw new AppError('operation_pending');
      }

      const market = current.market;
      const asset = SWAP_ASSETS[market];
      if (!core.builder.ready(market)) throw new AppError('market_not_ready');
      const now = core.now();
      if (direction === 'buy') {
        if (core.readiness.killSwitch()) throw new AppError('strategy_disabled', 'New positions are paused by 4lpha right now. Stop the agent, then withdraw.');
        if (!swapInOpen(s, now)) throw new AppError('swap_in_expired');
        const beat = await core.readiness.workerBeat(agentId);
        if (!beat || beat.generation !== generation || now - beat.atMs > WORKER_HEARTBEAT_MAX_MS || beat.atMs > now + 5_000) throw new AppError('worker_not_ready');
        if (!(await core.readiness.entryEligible(market))) throw new AppError('entry_not_eligible');
      }
      const chain = await core.account.chain(owner, { commitment: 'confirmed' });
      if (!chain.exists) throw new AppError('trader_not_activated');
      if (chain.authority !== owner) throw new AppError('venue_unavailable');
      if (chain.positionAuthority !== current.agentKey) throw new AppError('account_delegated', 'The agent key no longer holds the trading permission.');
      const spot = chain.spotAtoms?.[String(asset.assetIndex)] ?? 0n;
      let amount: bigint;
      if (direction === 'buy') {
        if (spot !== 0n) throw new AppError('main_account_not_empty', 'Your main Phoenix account already holds this spot collateral.');
        // The worker must be able to hedge what lands (Fable audit M2): no foreign exposure, no other hold.
        if (current.heldReason !== 'swap_in_pending') invalid('agentId', 'agent_held', 'The agent is held for another reason. Resolve it before you sign the swap.');
        if (chain.nonZeroPositions !== 0 || chain.conditionalOrders !== 0) throw new AppError('main_account_not_empty', 'Close the positions and orders in your main Phoenix account before you sign the swap.');
        const snap = await core.account.snapshot(owner, chain.lastUpdateSlot);
        if (snap.orders !== 0 || snap.triggers !== 0 || snap.splines !== 0) throw new AppError('main_account_not_empty', 'Close the orders in your main Phoenix account before you sign the swap.');
        if (snap.cooldownEndsSlot !== null && snap.slot < snap.cooldownEndsSlot) {
          const minutes = Math.ceil(Number(snap.cooldownEndsSlot - snap.slot) * 0.4 / 60);
          throw new AppError('swap_cooldown', `Phoenix holds a fresh deposit for about ${minutes} more minutes before it can be swapped. Try again then.`);
        }
        const bufferBps = BigInt(current.params.bufferBps ?? -1);
        if (bufferBps < 1000n || bufferBps > 4000n) throw new AppError('internal');
        // Smart Switch: an earlier grid leg may have lost money, so size from what the account holds when it is less.
        const base = current.strategyId === 'regime' && chain.quoteMicro < current.depositedMicro ? chain.quoteMicro : current.depositedMicro;
        amount = (base * (10_000n - bufferBps)) / 10_000n;
        if (amount <= 0n || chain.quoteMicro < amount) invalid('agentId', 'quote', 'Your Phoenix account holds less USDC than the agent needs to swap.');
      } else {
        const exit = exitAmount(s, spot);
        if (exit.sellAtoms === 0n) {
          return invalid('agentId', exit.excessAtoms > 0n ? 'foreign_spot' : 'nothing_to_swap', exit.excessAtoms > 0n
            ? 'The spot collateral in your account was not bought by the agent. Sell it on phoenix.trade.'
            : 'There is no spot collateral to swap back.');
        }
        amount = exit.sellAtoms;
      }

      let built: BuiltSwap;
      try {
        built = await core.builder.build({ owner, market, direction, amountInAtoms: amount });
      } catch (e) {
        if (e instanceof SwapRefusal) {
          core.log('warn', 'owner_swap_refused', { reason: e.reason, market });
          throw new AppError('swap_unusable');
        }
        throw e;
      }
      if (built.amountInAtoms !== amount) throw new AppError('swap_unusable');
      if (direction === 'buy' && !(await core.readiness.hedgeFits(market, built.fairOutAtoms))) {
        throw new AppError('cap_reached', 'The hedge for this swap would not fit the caps or the margin right now. Try again later, or stop and withdraw.');
      }
      // Section 3.1 lifetime evidence on the plane RPC.
      const valid = await core.rpc.blockhashValid(built.blockhash, 'confirmed');
      const h0 = await core.rpc.blockHeight('confirmed');
      if (!valid.valid || built.lastValidBlockHeight < h0 || built.lastValidBlockHeight > h0 + LIFETIME_WINDOW_BLOCKS) throw new AppError('swap_unusable');
      const boundary = await core.boundaryOf(chain.traderAddress);

      const operationId = 'op_' + randomUUID();
      const txId = `${kind}-1`;
      const sym = market === 'SOL' ? 'SOL' : asset.symbol;
      const summary = direction === 'buy'
        ? [`Swaps ${usdcText(amount)} for at least ${atomsText(built.minOutAtoms, market)} inside your Phoenix account.`,
          `After it lands, 4lpha's agent opens a short of the same size. Until the short fills, the ${sym} is unhedged.`]
        : [`Swaps ${atomsText(amount, market)} for at least ${usdcText(built.minOutAtoms)} inside your Phoenix account.`,
          `After it lands, 4lpha's agent closes the short. Then you can withdraw.`];
      const messageBase64 = Buffer.from(built.messageBytes).toString('base64');
      const response: PreparedOperation = {
        operationId, kind, agentId, account: { portfolioIndex: 0, subaccountIndex: 0 }, agentKey: current.agentKey, permissions: [],
        transactions: [{ id: txId, base64: unsignedWireBase64(built.messageBytes), summary }],
        expected: {
          programs: [...built.programs], instructions: {}, feePayer: owner, signers: [owner], messageBase64,
          lookupTables: built.lookupTables,
          swap: { direction, market, asset: sym, amountInAtoms: String(amount), minOutAtoms: String(built.minOutAtoms), fairOutAtoms: String(built.fairOutAtoms) },
        },
        expiresAt: new Date(now + EXPIRES_DISPLAY_MS).toISOString(),
      };
      const swap: SwapIntent = {
        direction, market, amountInAtoms: String(amount), minOutAtoms: String(built.minOutAtoms), fairOutAtoms: String(built.fairOutAtoms),
        expectedOutAtoms: built.expectedOutAtoms === null ? null : String(built.expectedOutAtoms), upperBoundAtoms: String(built.upperBoundAtoms),
        baselineSpotAtoms: String(spot), baselineQuoteMicro: String(chain.quoteMicro), readSlot: String(chain.slot),
        blockhash: built.blockhash, validitySlot: String(valid.contextSlot), receiptAccount: built.receiptAccount, receiptKind: built.receiptKind,
      };
      const intent: OperationIntent = { agentKey: current.agentKey, positionAuthorityTarget: null, generation, swap };
      const t = iso();
      const op: OperationRecord = {
        operationId, kind, agentId, owner, status: 'awaiting_signatures', requestHash: identity, identityHash: identity,
        baseline: { traderExists: true, positionAuthority: chain.positionAuthority, quoteCollateralRaw: chain.quoteMicro.toString(),
          latestTraderSignature: boundary.signature, readAtSlot: chain.slot.toString(), swapsDisabled: chain.swapsDisabled, boundary },
        intent,
        transactions: [{ id: txId, messageHash: messageHashHex(built.messageBytes), lastValidBlockHeight: built.lastValidBlockHeight.toString(),
          signature: null, landed: false, error: null, slot: null }],
        expiresAt: response.expiresAt, createdAt: t, updatedAt: t,
        prepared: response as unknown as Record<string, unknown>, hints: [], observed: null, scan: null, landedSignature: null,
      };
      // Section 3.1: publication is atomic with control (the agent row lock that Stop, Pause and the timeout take).
      try {
        await w.insertSwapOperation(op, {
          agentId, generation, states: [expectedState], controlRevision: current.controlRevision ?? 0, phase: s.phase,
          deadlineMs: direction === 'buy' && s.swapInDeadline ? Date.parse(s.swapInDeadline) : null, nowMs: core.now(),
        });
      } catch (e) {
        if (e instanceof StoreConflictError) throw new AppError('operation_pending', 'Your agent changed while the swap was prepared. Try again.');
        if (e instanceof OwnerBusyError) throw new AppError('operation_pending');
        throw e;
      }
      return response;
    });
  }

  /** Section 3.5: the exact receipt from the landed transaction itself, or null. */
  function receiptDelta(sw: SwapIntent, tx: LandedTransaction): bigint | null {
    if (!sw.receiptAccount) return null;
    const delta = sw.receiptKind === 'token' ? tx.tokenAccountDelta(sw.receiptAccount) : tx.lamportDelta(sw.receiptAccount);
    if (delta === null) return null;
    // Buy: spot arrives (positive); sell: spot leaves (negative). Anything else is not attributable.
    if (sw.direction === 'buy') return delta > 0n ? delta : null;
    return delta < 0n ? -delta : null;
  }

  /** Sections 3.4 and 3.5: settles a landed swap (found by exact message hash at finalized). */
  async function settleLanded(op: OperationRecord, signature: string, tx: LandedTransaction, hints: readonly OperationHint[]): Promise<OperationRecord> {
    const t0 = op.transactions[0]!;
    const transactions = [{ ...t0, signature, landed: !tx.failed, slot: tx.slot.toString(), error: tx.failed ? 'failed_on_chain' : null }];
    const sw = op.intent?.swap;
    if (tx.failed) return (await core.settle(op, { status: 'failed', transactions, updatedAt: iso(), hints, landedSignature: signature }, null, [])).operation;
    if (!sw || !op.intent) {
      core.log('warn', 'owner_operation_without_intent', { operationId: op.operationId });
      return op;
    }
    let spot: bigint;
    try {
      const chain = await core.account.chain(op.owner, { commitment: 'finalized', minContextSlot: tx.slot });
      spot = chain.spotAtoms?.[String(SWAP_ASSETS[sw.market].assetIndex)] ?? 0n;
    } catch {
      return op; // the receipt needs a read at or after the landing slot: retry on the next sweep
    }
    const now = core.now();
    const delta = receiptDelta(sw, tx);
    const agent = await core.getAgent(op.agentId);
    const s: CarrySwapState | null = agent?.carrySwap ?? null;
    const observed = { spotAtoms: spot.toString(), receiptAtoms: delta === null ? null : delta.toString() };
    const done: OperationPatch = { status: 'confirmed', transactions, updatedAt: iso(), hints, observed, landedSignature: signature };
    const expectedPhase = sw.direction === 'buy' ? 'awaiting_swap_in' : 'awaiting_swap_out';
    const expectedState = sw.direction === 'buy' ? 'held' : 'stopping';
    const late = () => activityFor(op, 'error', sw.direction === 'buy'
      ? `A swap you signed earlier landed after the agent stopped. Your account holds ${atomsText(spot, sw.market)}, unhedged. Swap it back on phoenix.trade before you withdraw.`
      : 'A swap back you signed earlier landed after the agent stopped.', signature);
    if (!agent || !s || s.generation !== op.intent.generation || s.phase !== expectedPhase || agent.state !== expectedState) {
      // A late swap after a revoke or a stop: recorded as landed, the agent state is not touched (section 3.1).
      core.log('warn', 'owner_swap_landed_late', { operationId: op.operationId });
      return (await core.settle(op, done, null, [late()])).operation;
    }
    /** The agent changed between the read and the settle: the swap is recorded, the activity says it landed late. */
    const settled = async (change: AgentChange, items: readonly ActivityInput[]) => {
      const r = await core.settle(op, done, change, items);
      if (!r.agentApplied) {
        core.log('warn', 'owner_swap_landed_late', { operationId: op.operationId });
        await core.appendActivity({ ...late(), receipt: `op:${op.operationId}:late` });
      }
      return r.operation;
    };
    if (sw.direction === 'buy') {
      const next = applySwapIn(s, {
        exactAtoms: delta, minOutAtoms: BigInt(sw.minOutAtoms), upperBoundAtoms: BigInt(sw.upperBoundAtoms), currentSpotAtoms: spot,
        signature, slot: tx.slot, landedAtMs: tx.blockTimeMs ?? now,
      }, now);
      const items = [activityFor(op, 'swapped', `Swapped ${usdcText(BigInt(sw.amountInAtoms))} for ${atomsText(BigInt(next.ownedSpotAtoms), sw.market)} of spot collateral. The agent now opens the short.`, signature)];
      if (next.receiptMismatch) {
        core.log('error', 'owner_swap_receipt_mismatch', { operationId: op.operationId });
        items.push(activityFor(op, 'error', `The swap landed, but its amount could not be verified exactly. Only ${atomsText(BigInt(next.ownedSpotAtoms), sw.market)} is hedged; ${atomsText(BigInt(next.unattributedAtoms), sw.market)} is shown as unattributed.`, signature));
      }
      return settled({ agentId: op.agentId, fromStates: ['held'], patch: { state: 'running', heldReason: null, carrySwap: next },
        swapGuard: { generation: s.generation, fromPhases: ['awaiting_swap_in'] } }, items);
    }
    const next = applySwapOut(s, { operationId: op.operationId, soldAtoms: delta, currentSpotAtoms: spot }, now);
    const items = [activityFor(op, 'swapped', `Swapped ${atomsText(BigInt(sw.amountInAtoms), sw.market)} back to USDC.${next.phase === 'closing' ? ' The agent now closes the short.' : ''}`, signature)];
    if (next.phase !== 'closing') items.push(activityFor(op, 'error', `${atomsText(spot, sw.market)} is still in your account after the swap back.`, signature));
    return settled({ agentId: op.agentId, fromStates: ['stopping'], patch: { carrySwap: next, heldReason: next.phase === 'closing' ? null : 'spot_residual' },
      swapGuard: { generation: s.generation, fromPhases: ['awaiting_swap_out'] } }, items);
  }

  return { prepareSwap, stillValid, cannotLand, discover, settleLanded };
}

export type SwapOperations = ReturnType<typeof createSwapOperations>;
