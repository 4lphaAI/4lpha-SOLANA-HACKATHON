// Owner operations service (docs/specs/deploy-builder.md v0.7): deploy, withdraw and revoke prepare, confirm with
// hints, the refresh that settles an operation from the chain, and the reconciler pass. The plane builds owner
// transactions; the owner's wallet signs and sends them. Nothing here signs, sends or resends.
import { createHash, randomUUID } from 'node:crypto';
import { mainTraderAddress, ownerUsdcAccount, ownerPhoenixUsdAccount, USDC_MINT, PHOENIX_USD } from '../../venue/phoenix/owner-ops/addresses.ts';
import { address, getBase58Decoder, getCompiledTransactionMessageDecoder, getPublicKeyFromAddress, isSignature, verifySignature, type Instruction } from '@solana/kit';
import { checkOwnerOpVariant, decodeOwnerOpWire } from '../../../packages/phoenix-manual/solflare-owner-op.ts';
import { checkSwapVariant, decodeSwapWire } from '../../../packages/phoenix-manual/solflare-swap.ts';
import { SWAP_ASSETS } from '../../venue/phoenix/owner-ops/swap-price.ts';
import { AppError } from '../../http/envelope.ts';
import { isMarket, type Market, type StrategyId } from '../../domain/markets.ts';
import { formatScaled, parseScaled, parseUInt } from '../../lib/decimal.ts';
import { ProvisionRefusedError, type AgentWalletProvisioner } from '../../signer/privy/provision.ts';
import { CapReachedError, OwnerBusyError, OwnerOpsSaturatedError, type AgentChange, type DeploymentCaps, type OwnerOpsStore } from '../../store/owner-ops.ts';
import {
  type ActivityInput, type AgentPatch, type AgentRecord, type AgentState, OPEN_OPERATION_STATUSES, type OperationHint, type OperationIntent,
  type OperationKind, type OperationPatch, type OperationRecord, type Store, StoreConflictError,
} from '../../store/types.ts';
import type { Permission } from '../../strategies/catalog.ts';
import { isStrategyEnabled } from '../../strategies/catalog.ts';
import type { FeatureFlags } from '../../config/env.ts';
import { planGridCustom, ticksToUsd, lotsToQty, type GridPlan } from '../../strategies/grid/plan.ts';
import { findGridPreset } from '../../strategies/grid/config.ts';
import { GRID_PLATFORM_CAP_MICRO } from '../../strategies/grid/config.ts';
import { DCA_PLATFORM_CAP_MICRO } from '../../strategies/futures-dca/config.ts';
import { approvedDcaDraft, SHAPE_FIELDS as DCA_SHAPE_FIELDS, type DcaNormalizedDraft } from '../../strategies/futures-dca/validate.ts';
import { PLATFORM_CAP_MICRO, MAX_AMOUNT_MICRO, MIN_AMOUNT_MICRO } from '../../strategies/neutral-carry/config.ts';
import { messageHashHex, unsignedWireBase64 } from '../transactions.ts';
import { admission, type AccountReader, type AccountSnapshot, type AdmissionFailure, type ChainAccount } from '../../venue/phoenix/owner-ops/account.ts';
import { BuildRefusal, finalMessage, formatUsdc, programsOf, templateOf, type FinalMessage } from '../../venue/phoenix/owner-ops/build.ts';
import type { DeployRpc, LandedTransaction } from './rpc.ts';
import type { ConfirmResult, OperationView, OwnerOperations, PreparedOperation, SubmitResult } from './types.ts';
import { SemanticCheckError, verifyOwnerMessage, type VerifyIntent } from '../../venue/phoenix/owner-ops/verify.ts';
import { initialSwapState } from '../../strategies/neutral-carry/swap-phase.ts';
import { createSwapOperations, isSwapKind, type OwnerSwapBuilder, type SwapReadiness } from './swap-ops.ts';

/** Deploy spec section 12 (proposed). */
export const MIN_SOL_TO_START_LAMPORTS = 5_000_000n;
const EXPIRES_DISPLAY_MS = 60_000;
const UNPUBLISHED_MAX_MS = 5 * 60_000;
const PAGE = 50;
const PAGES_PER_SWEEP = 20;
const MAX_HINTS_PER_TX = 5;
const STATUS_THROTTLE_MS = 2_000;
/** About a minute of slots before an expiry that looks landed is scanned again. */
const RECHECK_SLOTS = 150n;

/** What the validator answers for the re-validation (deploy spec section 2, step 5). */
export interface Revalidated {
  readonly ok: boolean;
  readonly normalized?: Readonly<Record<string, unknown>>;
  readonly permissions?: readonly Permission[];
  readonly errors?: readonly unknown[];
  /** Grid: the validator's mark (estimate.markPrice). */
  readonly markPrice?: string;
  /** Neutral Carry: whether the funding entry rule holds now (estimate.fundingRuleNow). */
  readonly fundingRuleNow?: 'enter' | 'stay_out';
}

export interface DeployServiceDeps {
  readonly ownerOps: OwnerOpsStore;
  readonly store: Store;
  readonly rpc: DeployRpc;
  readonly account: AccountReader;
  readonly provisioner: AgentWalletProvisioner | null;
  readonly flags: () => FeatureFlags;
  readonly ownerActionsEnabled: boolean;
  revalidate(body: Readonly<Record<string, unknown>>): Promise<Revalidated>;
  /** Grid: the venue market facts the planner needs. */
  gridFacts(market: Market): Promise<{ readonly tickSize: number; readonly baseLotsDecimals: number }>;
  /** requirePhoenixSession for Neutral Carry; throws AppError. */
  requireSession(owner: string, strategy: StrategyId): Promise<void>;
  endSession(owner: string): Promise<void>;
  /** A Neutral Carry stop while the owner's Phoenix session is lost answers 409 (ruled 2026-12-04). */
  readonly now: () => number;
  readonly log: (level: 'info' | 'warn' | 'error', event: string, fields?: Record<string, unknown>) => void;
  /** Test seam: verifyOwnerMessage by default. */
  verify?(messageBytes: Uint8Array, intent: VerifyIntent): Promise<void>;
  /**
   * Relays an owner-signed transaction once (submit only; the plane never signs). Absent: submit answers 501 and the
   * web keeps broadcasting exact messages itself.
   */
  broadcast?(wireBase64: string): Promise<void>;
  /** OWNER_SOLFLARE_ASSERTIONS exactly "1": submit may bind a Solflare-changed owner action (ruling 12). Off by default. */
  readonly ownerWalletAssertions?: boolean;
  /** Owner-signed swaps (docs/specs/owner-swaps.md): null until wired; the swap routes then answer 501. */
  readonly swaps?: { readonly builder: OwnerSwapBuilder; readonly readiness: SwapReadiness } | null;
  /** The owner transaction builders (createOwnerInstructionBuilders in production; stubs in tests). */
  readonly instructions: {
    start(owner: string, agentKey: string, depositMicro: bigint, swapsEnabled: boolean): Promise<Instruction[]>;
    withdraw(owner: string, withdrawMicro: bigint): Promise<Instruction[]>;
    revoke(owner: string): Promise<Instruction[]>;
  };
}

type DeployDraft =
  | { readonly strategyId: 'neutral-carry'; readonly market: Market; readonly preset: string; readonly params: { readonly bufferBps: number }; readonly amountMicro: string }
  // Smart Switch (docs/specs/regime-switch-worker.md section 9): Grid's start transaction (swaps off), no plan at deploy.
  | { readonly strategyId: 'regime'; readonly market: Market; readonly preset: string; readonly params: { readonly bufferBps: number }; readonly amountMicro: string }
  | { readonly strategyId: 'grid'; readonly market: Market; readonly preset: string | null; readonly range: { readonly lowerPrice: string; readonly upperPrice: string; readonly gridCount: number };
      readonly stops: { readonly lowerPrice: string; readonly upperPrice: string }; readonly params: { readonly leverage: number }; readonly amountMicro: string }
  // docs/specs/futures-dca.md section 9: exactly the normalized draft (validate.ts DcaNormalizedDraft); `preset` is its shape.
  | (DcaNormalizedDraft & { readonly preset: string });

const PRICE = /^\d{1,24}(?:\.\d{1,6})?$/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const invalid = (field: string, rule: string, message: string): never => {
  throw new AppError('validation_failed', message, 400, { errors: [{ field, rule, message }] });
};

function exactKeys(v: unknown, keys: readonly string[], field: string): Record<string, unknown> {
  if (!isRecord(v) || Object.keys(v).some((k) => !keys.includes(k)) || keys.some((k) => !(k in v))) invalid(field, 'type', 'Send the normalized draft from validation.');
  return v as Record<string, unknown>;
}

/** Strict parse of the normalized draft (Grid: exactly the approvedDraft shape). */
export function parseDeployDraft(body: unknown): DeployDraft {
  if (!isRecord(body)) return invalid('draft', 'type', 'Send the normalized draft from validation.');
  const amount = parseUInt(body.amountMicro);
  const amountOk = (a: bigint | null) => a !== null && a >= MIN_AMOUNT_MICRO && a <= MAX_AMOUNT_MICRO;
  if (body.strategyId === 'regime') {
    const d = exactKeys(body, ['strategyId', 'market', 'preset', 'params', 'amountMicro'], 'draft');
    const p = exactKeys(d.params, ['bufferBps'], 'params');
    if (!isMarket(d.market) || typeof d.preset !== 'string' || typeof p.bufferBps !== 'number' || !Number.isInteger(p.bufferBps) || !amountOk(amount)) {
      return invalid('draft', 'type', 'Send the normalized draft from validation.');
    }
    return { strategyId: 'regime', market: d.market, preset: d.preset, params: { bufferBps: p.bufferBps }, amountMicro: String(amount) };
  }
  if (body.strategyId === 'neutral-carry') {
    const d = exactKeys(body, ['strategyId', 'market', 'preset', 'params', 'amountMicro'], 'draft');
    const p = exactKeys(d.params, ['bufferBps'], 'params');
    if (!isMarket(d.market) || typeof d.preset !== 'string' || typeof p.bufferBps !== 'number' || !Number.isInteger(p.bufferBps) || !amountOk(amount)) {
      return invalid('draft', 'type', 'Send the normalized draft from validation.');
    }
    return { strategyId: 'neutral-carry', market: d.market, preset: d.preset, params: { bufferBps: p.bufferBps }, amountMicro: String(amount) };
  }
  if (body.strategyId === 'grid') {
    const d = exactKeys(body, ['strategyId', 'market', 'preset', 'range', 'stops', 'params', 'amountMicro'], 'draft');
    const r = exactKeys(d.range, ['lowerPrice', 'upperPrice', 'gridCount'], 'range');
    const s = exactKeys(d.stops, ['lowerPrice', 'upperPrice'], 'stops');
    const p = exactKeys(d.params, ['leverage'], 'params');
    const preset = d.preset === null ? null : findGridPreset(d.preset)?.id ?? undefined;
    if (!isMarket(d.market) || preset === undefined || !amountOk(amount) || typeof p.leverage !== 'number' ||
        typeof r.gridCount !== 'number' || !Number.isInteger(r.gridCount) ||
        ![r.lowerPrice, r.upperPrice, s.lowerPrice, s.upperPrice].every((x) => typeof x === 'string' && PRICE.test(x))) {
      return invalid('draft', 'type', 'Send the normalized draft from validation.');
    }
    return { strategyId: 'grid', market: d.market, preset,
      range: { lowerPrice: r.lowerPrice as string, upperPrice: r.upperPrice as string, gridCount: r.gridCount },
      stops: { lowerPrice: s.lowerPrice as string, upperPrice: s.upperPrice as string }, params: { leverage: p.leverage }, amountMicro: String(amount) };
  }
  if (body.strategyId === 'futures-dca') {
    const d = exactKeys(body, ['strategyId', 'market', 'side', 'shape', 'params', 'amountMicro'], 'draft');
    exactKeys(d.params, ['leverage', ...DCA_SHAPE_FIELDS], 'params');
    let draft: DcaNormalizedDraft;
    try { draft = approvedDcaDraft(d); } catch { return invalid('draft', 'type', 'Send the normalized draft from validation.'); }
    if (!amountOk(amount) || draft.amountMicro !== String(amount)) return invalid('draft', 'type', 'Send the normalized draft from validation.');
    return { ...draft, preset: draft.shape };
  }
  return invalid('strategyId', 'enum', 'Pick a strategy.');
}

/** The normalized Futures DCA draft without the deploy's `preset` alias (what the validator returns and accepts). */
function dcaNormalized(d: DcaNormalizedDraft & { readonly preset: string }): Record<string, unknown> {
  const { preset: _preset, ...rest } = d;
  return { ...rest, params: { ...rest.params } };
}

export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  if (isRecord(v)) return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}';
  return JSON.stringify(v);
}

export function identityHash(owner: string, generation: number, kind: OperationKind, request: unknown): string {
  return createHash('sha256').update(canonicalJson({ owner, generation, kind, request })).digest('hex');
}

export const planToJson = (plan: GridPlan): Record<string, unknown> =>
  JSON.parse(JSON.stringify(plan, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))) as Record<string, unknown>;

const short = (a: string) => a.slice(0, 4) + '...' + a.slice(-4);

/** Blockhash and fee payer of a compiled message; null when it cannot be decoded. */
function originOf(bytes: Uint8Array): string | null {
  try {
    const m = getCompiledTransactionMessageDecoder().decode(bytes);
    return m.lifetimeToken + ':' + m.staticAccounts[0];
  } catch {
    return null;
  }
}

function view(op: OperationRecord): OperationView {
  return {
    operationId: op.operationId,
    ...(op.kind === 'manual_deposit' && typeof op.prepared?.amountMicro === 'string' ?
      { deposit: { amountMicro: op.prepared.amountMicro, expiresAt: op.expiresAt } } : {}),
    kind: op.kind,
    status: op.status === 'unpublished' ? 'awaiting_signatures' : op.status,
    transactions: op.transactions.map((t) => ({ id: t.id, signature: t.signature, landed: t.landed, slot: t.slot ?? null, ...(t.error ? { error: t.error } : {}) })),
    hints: (op.hints ?? []).map((h) => ({ signature: h.signature, status: h.status })),
    observed: op.observed ?? null,
    updatedAt: op.updatedAt,
  };
}

function admissionError(f: AdmissionFailure, chain?: ChainAccount, snap?: AccountSnapshot): AppError {
  if (f === 'trader_not_activated') return new AppError('trader_not_activated');
  if (f === 'authority_mismatch') return new AppError('venue_unavailable');
  if (f === 'account_delegated') return new AppError('account_delegated');
  if (f === 'locked_grant') return new AppError('main_account_not_empty', 'Your Phoenix account holds locked collateral. It cannot be used for an agent yet.');
  // Only occupied take-profit or stop slots (for example left after an earlier agent's take profit): say so, since
  // nothing else shows as open. The check itself is unchanged.
  if (chain && snap && chain.conditionalOrders > 0 && !chain.nonZeroPositions && !chain.nonZeroSpot && !snap.orders && !snap.triggers && !snap.splines) {
    const n = chain.conditionalOrders;
    return new AppError('main_account_not_empty', `Your main Phoenix account still holds ${n} take-profit or stop ${n === 1 ? 'slot' : 'slots'} from an earlier agent or order, with no position open. Cancel ${n === 1 ? 'it' : 'them'} on phoenix.trade, then start again.`);
  }
  return new AppError('main_account_not_empty');
}

function buildError(e: unknown, kind: OperationKind = 'deploy'): never {
  if (e instanceof BuildRefusal) {
    if (e.reason === 'trader_not_activated') throw new AppError('trader_not_activated');
    if (e.reason === 'wallet_usdc') invalid('amountMicro', 'wallet_usdc', 'Your wallet does not hold enough USDC for this deposit.');
    if (e.reason === 'wallet_sol') invalid('wallet', 'wallet_sol', 'Your wallet needs a little more SOL to pay the network fee and account rent.');
    if (e.reason === 'too_large') throw new AppError('internal');
    invalid('transaction', 'simulation_failed', 'The transaction would fail on Solana right now. Nothing was stored.');
  }
  // A semantic check failure means the SDK built something the plane did not expect (for example a changed exchange
  // configuration): refuse until the pins are reviewed (deploy spec section 3.1).
  if (e instanceof SemanticCheckError) {
    const what = kind === 'deploy' ? 'Starting an agent' : kind === 'withdraw' ? 'Withdrawing through 4lpha' : 'Revoking through 4lpha';
    throw new AppError('venue_unavailable', `${what} is paused while 4lpha checks a Phoenix change. Your account stays usable on phoenix.trade.`);
  }
  throw e;
}

export function createOwnerOperations(d: DeployServiceDeps): OwnerOperations & { refresh(op: OperationRecord): Promise<OperationRecord> } {
  const verify = d.verify ?? verifyOwnerMessage;
  const ix = d.instructions;
  const iso = () => new Date(d.now()).toISOString();
  const lastStatusRefresh = new Map<string, number>();
  // Owner-signed swaps (docs/specs/owner-swaps.md): the swap operations reuse this service's lock, settle and refresh.
  const swapOps = d.swaps ? createSwapOperations({
    rpc: d.rpc, account: d.account, builder: d.swaps.builder, readiness: d.swaps.readiness, now: d.now, log: d.log,
    getAgent: (id) => d.store.getAgent(id),
    lock: (owner, fn) => lock(owner, fn),
    refreshHintsOnly: (op) => refresh(op, { discovery: false }),
    settle: (op, patch, change, activity) => settleResult(op, patch, change, activity),
    appendActivity: async (item) => { await d.store.appendActivity(item); },
    boundaryOf: (trader) => boundaryOf(trader, false),
    identityHash,
  }) : null;

  async function lock<T>(owner: string, fn: Parameters<OwnerOpsStore['withOwnerLock']>[1] extends (w: infer W) => Promise<unknown> ? (w: W) => Promise<T> : never,
    opts?: { readonly exempt?: boolean }): Promise<T> {
    try {
      return await d.ownerOps.withOwnerLock(owner, fn, opts);
    } catch (e) {
      if (e instanceof AppError) throw e;
      if (e instanceof OwnerBusyError) throw new AppError('operation_pending');
      if (e instanceof OwnerOpsSaturatedError) throw new AppError('venue_unavailable', 'Too many requests are in progress. Try again shortly.');
      // An RPC, Phoenix or store failure inside a prepare fails closed as 503, never 500 (audit finding 5).
      d.log('warn', 'owner_prepare_failed', { detail: e instanceof Error ? e.name : 'unknown' });
      throw new AppError('venue_unavailable');
    }
  }

  async function stillValid(op: OperationRecord): Promise<boolean> {
    const lv = op.transactions[0]?.lastValidBlockHeight;
    if (lv === null || lv === undefined) return false;
    return (await d.rpc.blockHeight('confirmed')) <= BigInt(lv);
  }

  /** True while the transaction could still land: the finalized height has not passed its last valid height (section 5, D20). */
  async function canStillLand(op: OperationRecord): Promise<boolean> {
    const lv = op.transactions[0]?.lastValidBlockHeight;
    if (lv === null || lv === undefined) return false;
    return (await d.rpc.finalized()).height <= BigInt(lv);
  }

  async function traderAddress(owner: string): Promise<string> {
    return mainTraderAddress(owner);
  }

  async function settle(op: OperationRecord, patch: OperationPatch, change: AgentChange | null, activity: readonly ActivityInput[]): Promise<OperationRecord> {
    return (await settleResult(op, patch, change, activity)).operation;
  }

  /** As settle, and whether the agent change applied (owner-signed swaps word their activity by it). */
  async function settleResult(op: OperationRecord, patch: OperationPatch, change: AgentChange | null, activity: readonly ActivityInput[]) {
    try {
      const r = await d.ownerOps.settleOperation(op.operationId, op.status, patch, change, activity);
      if (r.agentApplied && change?.patch.state === 'stopped') await d.endSession(op.owner).catch(() => undefined);
      return r;
    } catch (e) {
      if (e instanceof StoreConflictError) return { operation: (await d.ownerOps.getOperation(op.operationId)) ?? op, agentApplied: false };
      throw e;
    }
  }

  const activityFor = (op: OperationRecord, kind: ActivityInput['kind'], text: string, signature: string | null): ActivityInput =>
    ({ agentId: op.agentId, t: iso(), kind, text, signature, receipt: `op:${op.operationId}:${kind}` });

  /** Settles an operation whose transaction was found at finalized with an exact message hash (deploy spec section 4). */
  async function settleLanded(op: OperationRecord, signature: string, tx: LandedTransaction, hints: readonly OperationHint[]): Promise<OperationRecord> {
    // A swap never settles through the generic branches (never as a revoke; owner-swaps section 3.1).
    if (isSwapKind(op.kind)) {
      if (!swapOps) return op;
      return swapOps.settleLanded(op, signature, tx, hints);
    }
    const t0 = op.transactions[0]!;
    const transactions = [{ ...t0, signature, landed: !tx.failed, slot: tx.slot.toString(), error: tx.failed ? 'failed_on_chain' : null }];
    const intent = op.intent;
    if (tx.failed) {
      const change: AgentChange | null = op.kind === 'deploy' ? { agentId: op.agentId, fromStates: ['preparing'], patch: { state: 'stopped', stoppedAt: iso() } } : null;
      return settle(op, { status: 'failed', transactions, updatedAt: iso(), hints, landedSignature: signature }, change, []);
    }
    if (op.kind.startsWith('manual_')) {
      if (op.kind === 'manual_withdraw') {
        const amount = op.prepared?.amountMicro;
        if (typeof amount !== 'string' || tx.ownerTokenDelta(op.owner, USDC_MINT, await ownerUsdcAccount(op.owner), true) !== BigInt(amount) ||
            tx.ownerTokenDelta(op.owner, PHOENIX_USD, await ownerPhoenixUsdAccount(op.owner), true) !== 0n) {
          return settle(op, { status: 'failed', transactions: [{ ...transactions[0]!, error: 'withdraw_effect_unverified' }],
            updatedAt: iso(), hints, landedSignature: signature, observed: { orderNeedsReview: true } }, null, []);
        }
      }
      if (op.kind === 'manual_deposit') {
        const amount = op.prepared?.amountMicro;
        const source = t0.depositBinding ? await ownerUsdcAccount(op.owner) : undefined;
        if (typeof amount !== 'string' || tx.ownerTokenDelta(op.owner, USDC_MINT, source) !== -BigInt(amount)) {
          if (!t0.depositBinding) return op; // Legacy operation.
          return settle(op, { status: 'failed', transactions: [{ ...transactions[0]!, error: 'deposit_effect_unverified' }],
            updatedAt: iso(), hints, landedSignature: signature, observed: { depositNeedsReview: true } }, null, []);
        }
      }
      return settle(op, {status:'confirmed', transactions, updatedAt:iso(), hints, landedSignature:signature}, null, []);
    }
    if (!intent) {
      // An operation without its intent cannot be judged: leave it for an operator (audit finding 4).
      d.log('warn', 'owner_operation_without_intent', { operationId: op.operationId });
      return op;
    }
    let observed: Record<string, unknown> = {};
    let current: ChainAccount | null = null;
    let snap: AccountSnapshot | null = null;
    try {
      current = await d.account.chain(op.owner, { commitment: 'finalized', minContextSlot: tx.slot });
      observed = { positionAuthority: current.positionAuthority, readAtSlot: current.slot.toString() };
      snap = await d.account.snapshot(op.owner, current.lastUpdateSlot);
      observed = { ...observed, exposure: { orders: snap.orders, triggers: snap.triggers, positions: current.nonZeroPositions } };
    } catch {
      if (op.kind === 'deploy') return op; // admission needs both reads: retry on the next sweep
      observed = { ...observed, exposure: 'unknown' };
    }
    const delta = tx.ownerTokenDelta(op.owner, USDC_MINT);
    if (op.kind === 'deploy' && intent) {
      const deposit = BigInt(intent.depositMicro ?? '0');
      const moneyOk = delta !== null && delta === -deposit;
      const fail = current && snap ? admission(current, snap, { owner: op.owner, form: 'handoff', expectedPositionAuthority: intent.agentKey,
        swapsEnabledTarget: intent.swapsEnabled ?? false, amountMicro: BigInt(intent.amountMicro ?? '0') }) : 'main_account_not_empty';
      if (moneyOk && fail === null) {
        // Neutral Carry waits for the owner's swap in (docs/specs/owner-swaps.md section 2); Grid runs at once.
        const agentRow = await d.store.getAgent(op.agentId);
        if (!agentRow) return op; // retry on the next sweep
        const carry = agentRow.strategyId === 'neutral-carry';
        const patch: AgentPatch = carry
          ? { state: 'held', heldReason: 'swap_in_pending', startedAt: iso(), carrySwap: initialSwapState(intent.generation, d.now()) }
          : { state: 'running', startedAt: iso() };
        const done = deposit > 0n
          ? `Deployed: deposited ${formatUsdc(deposit)} USDC and gave the agent key trading permission in your main Phoenix account.`
          : 'Deployed: gave the agent key trading permission in your main Phoenix account.';
        return settle(op, { status: 'confirmed', transactions, updatedAt: iso(), hints,
          observed: { ...observed, openingQuoteMicro: current!.quoteMicro.toString() }, landedSignature: signature },
          { agentId: op.agentId, fromStates: ['preparing'], patch, ...(carry ? { swapGuard: { generation: intent.generation, fromPhases: [null] } } : {}) },
          [activityFor(op, 'deployed', carry ? `${done} Next: sign the swap into spot collateral.` : done, signature)]);
      }
      const revokedAlready = current?.positionAuthority === op.owner;
      const reason = !moneyOk ? 'the deposit amount on chain differs from the approved one'
        : fail === 'swap_preference' ? 'the swap setting differs from the approved one'
          : fail === 'account_delegated' ? (revokedAlready ? 'you already took the trading permission back' : 'another key now holds the trading permission')
            : 'the account holds something the agent did not open';
      const way = revokedAlready ? 'Withdraw to move your USDC back to your wallet.' : 'Withdraw (which also revokes) if the account is flat, else revoke, then close on phoenix.trade.';
      return settle(op, { status: 'confirmed', transactions, updatedAt: iso(), hints, observed, landedSignature: signature },
        { agentId: op.agentId, fromStates: ['preparing'], patch: { state: 'stopped', stoppedAt: iso() } },
        [activityFor(op, 'error', `The start landed, but ${reason}. The agent did not start. ${way}`, signature)]);
    }
    if (op.kind === 'withdraw' && intent) {
      const amount = BigInt(intent.withdrawMicro ?? '0');
      const items = [
        activityFor(op, 'withdrawn', `Withdrew ${formatUsdc(amount)} USDC to your wallet.`, signature),
        activityFor(op, 'revoked', 'Trading permission returned to your wallet.', signature),
      ];
      if (delta === null || delta !== amount) items.push(activityFor(op, 'error', 'The wallet balance change differs from the withdrawal amount. Check your wallet.', signature));
      return settle(op, { status: 'confirmed', transactions, updatedAt: iso(), hints, observed, landedSignature: signature }, null, items);
    }
    // revoke: the agent stops from whatever state it is in.
    // Every non-stopped state: a worker may move the agent between this read and the settle transaction.
    const agent = await d.store.getAgent(op.agentId);
    const from: AgentState[] = agent && agent.state !== 'stopped' ? ['preparing', 'running', 'paused', 'held', 'stopping', 'error'] : [];
    // An owner-signed swap record ends with the revoke: a swap landing later must not act on it (owner-swaps 3.1).
    const swapDone = agent?.carrySwap && agent.carrySwap.phase !== 'done' ? { carrySwap: { ...agent.carrySwap, phase: 'done' as const, updatedAt: iso() } } : {};
    return settle(op, { status: 'confirmed', transactions, updatedAt: iso(), hints, observed, landedSignature: signature },
      from.length ? { agentId: op.agentId, fromStates: from, patch: { state: 'stopped', ...(agent?.stoppedAt ? {} : { stoppedAt: iso() }), ...swapDone } } : null,
      [activityFor(op, 'revoked', 'Trading permission returned to your wallet.', signature)]);
  }

  async function settleExpired(op: OperationRecord, note: string | null): Promise<OperationRecord> {
    const change: AgentChange | null = op.kind === 'deploy' ? { agentId: op.agentId, fromStates: ['preparing'], patch: { state: 'stopped', stoppedAt: iso() } } : null;
    const activity = note ? [activityFor(op, 'error', note, null)] : [];
    return settle(op, { status: 'expired', transactions: op.transactions, updatedAt: iso() }, change, activity);
  }

  async function refresh(input: OperationRecord, opts: { readonly discovery?: boolean } = {}): Promise<OperationRecord> {
    let op = input;
    if (!OPEN_OPERATION_STATUSES.includes(op.status)) return op;
    if (op.status === 'unpublished') {
      return d.now() - Date.parse(op.createdAt) > UNPUBLISHED_MAX_MS ? settleExpired(op, null) : op;
    }
    const t0 = op.transactions[0];
    if (!t0) return op;
    const binding = t0.depositBinding;
    const expectedHash = binding?.hash ?? t0.messageHash;
    const augmented = !!binding && binding.hash !== t0.messageHash;
    // A Solflare-changed order: another landed message with the same blockhash and fee payer belongs to the same prepare.
    const boundOrder = augmented && op.kind !== 'manual_deposit' && op.kind.startsWith('manual_');
    const boundOrigin = boundOrder ? originOf(Buffer.from(binding!.messageBase64, 'base64')) : null;
    // 1. Hints.
    let hints = [...(op.hints ?? [])];
    let changed = false;
    for (let i = 0; i < hints.length; i++) {
      const h = hints[i]!;
      if (h.status !== 'pending') continue;
      // For an augmented deposit the finalized scan must also rule out an independently landed original.
      if (augmented) continue;
      const tx = await d.rpc.transaction(h.signature);
      if (!tx) continue;
      if (messageHashHex(tx.messageBytes) !== expectedHash || (binding && h.signature !== binding.signature)) {
        hints[i] = { ...h, status: 'rejected' };
        changed = true;
        continue;
      }
      hints[i] = { ...h, status: 'matched' };
      return settleLanded(op, h.signature, tx, hints);
    }
    if (changed) op = await d.ownerOps.addHints(op.operationId, hints, iso());
    hints = [...(op.hints ?? [])];
    // Inside an owner lock only hints are checked: discovery is the reconciler's (audit finding 1).
    if (opts.discovery === false) return op;
    // Owner-signed swaps (section 3.1): discovery before expiry; the expiry scan below only once the message
    // provably cannot land.
    if (isSwapKind(op.kind)) {
      if (!swapOps) return op;
      if (!(await swapOps.cannotLand(op))) {
        const hit = await swapOps.discover(op);
        return hit ? settleLanded(op, hit.signature, hit.tx, hints) : op;
      }
    }
    // 2. Discovery after validity.
    if (t0.lastValidBlockHeight === null) return op;
    const fin = await d.rpc.finalized();
    if (fin.height <= BigInt(t0.lastValidBlockHeight)) return op;
    const boundary = op.baseline.boundary;
    if (!boundary) return op;
    let scan = op.scan ?? null;
    // A second pass intentionally targets a future finalized slot. Wait until this RPC can serve it.
    if (scan && fin.slot < BigInt(scan.expirySlot)) return op;
    if (!scan) {
      scan = { expirySlot: fin.slot.toString(), cursor: null };
      op = await d.ownerOps.saveScan(op.operationId, op.status, scan, iso());
    }
    const trader = await traderAddress(op.owner);
    for (let page = 0; page < PAGES_PER_SWEEP; page++) {
      const list = await d.rpc.signatures(trader, { limit: PAGE, minContextSlot: BigInt(scan.expirySlot), ...(scan.cursor ? { before: scan.cursor } : {}) });
      if (list.length === 0) return op; // short history before the boundary: unresolved
      for (const entry of list) {
        const reached = boundary.signature ? entry.signature === boundary.signature : entry.slot < BigInt(boundary.slot);
        if (reached) {
          if (augmented && binding) {
            const landed = await d.rpc.transaction(binding.signature);
            if (landed && messageHashHex(landed.messageBytes) !== expectedHash) return op;
            if (!landed && scan.boundSeen) return op;
            if (boundOrder && (scan.preparedSeen || scan.otherSeen)) {
              // More than one message of one order prepare may have filled: never a clean settlement.
              const seen = scan.preparedSeen ?? scan.otherSeen!;
              return settle(op, { status: 'failed', updatedAt: iso(), landedSignature: seen,
                transactions: [{ ...t0, signature: seen, landed: true, error: 'order_variant_observed' }],
                observed: { orderNeedsReview: true, preparedSignature: scan.preparedSeen ?? null,
                  otherSignature: scan.otherSeen ?? null, boundSignature: landed ? binding.signature : null },
              }, null, []);
            }
            if (scan.preparedSeen) {
              return settle(op, { status: 'failed', updatedAt: iso(), landedSignature: scan.preparedSeen,
                transactions: [{ ...t0, signature: scan.preparedSeen, landed: !scan.preparedFailed, error: 'deposit_variant_observed' }],
                observed: { depositNeedsReview: true, preparedSignature: scan.preparedSeen, boundSignature: landed ? binding.signature : null },
              }, null, []);
            }
            if (landed) return settleLanded(op, binding.signature, landed, [{ txId: t0.id, signature: binding.signature, status: 'matched' }]);
          }
          // A provider's signature index can lag: when the chain looks as if it landed, scan again later (audit finding 2).
          if (!scan.rechecked && await expiryLooksLanded(op)) {
            const later = (await d.rpc.finalized()).slot + RECHECK_SLOTS;
            return d.ownerOps.saveScan(op.operationId, op.status, { expirySlot: later.toString(), cursor: null, rechecked: true }, iso());
          }
          return settleExpired(op, await deployDelegationNote(op));
        }
        const tx = await d.rpc.transaction(entry.signature);
        if (!tx) return op; // a body the node cannot return: unresolved, cursor kept
        const foundHash = messageHashHex(tx.messageBytes);
        if (augmented && foundHash === t0.messageHash) scan = { ...scan, preparedSeen: entry.signature, preparedFailed: tx.failed };
        else if (boundOrder && foundHash !== expectedHash && !tx.failed && originOf(tx.messageBytes) === boundOrigin)
          scan = { ...scan, otherSeen: entry.signature };
        if (foundHash === expectedHash) {
          if (!augmented) return settleLanded(op, entry.signature, tx, hints);
          if (binding?.signature !== entry.signature) return op;
          scan = { ...scan, boundSeen: entry.signature };
        }
      }
      scan = { ...scan, cursor: list[list.length - 1]!.signature };
      op = await d.ownerOps.saveScan(op.operationId, op.status, scan, iso());
      if (list.length < PAGE) return op; // a short page before the boundary: unresolved
    }
    return op;
  }

  /** Whether the finalized account shows the operation's effect although no exact transaction was found yet. */
  async function expiryLooksLanded(op: OperationRecord): Promise<boolean> {
    const intent = op.intent;
    if (!intent) return true;
    // A swap's effect cannot be told from balances alone: always scan once more before declaring it expired.
    if (isSwapKind(op.kind)) return true;
    try {
      const c = await d.account.chain(op.owner, { commitment: 'finalized' });
      const before = BigInt(op.baseline.quoteCollateralRaw ?? '0');
      if (op.kind === 'deploy') {
        const deposit = BigInt(intent.depositMicro ?? '0');
        return c.positionAuthority === intent.agentKey || (deposit > 0n && c.quoteMicro >= before + deposit);
      }
      if (op.kind === 'withdraw') return c.quoteMicro <= before - BigInt(intent.withdrawMicro ?? '0');
      return c.positionAuthority === op.owner && op.baseline.positionAuthority !== op.owner;
    } catch {
      return true; // unknown: scan again later rather than settle
    }
  }

  /** An expired deploy whose agent key is delegated anyway (a delegation not attributed to this operation). */
  async function deployDelegationNote(op: OperationRecord): Promise<string | null> {
    if (op.kind !== 'deploy' || !op.intent) return null;
    try {
      const c = await d.account.chain(op.owner, { commitment: 'finalized' });
      if (c.positionAuthority === op.intent.agentKey) return 'Your account lets the agent key trade, but the approved start could not be matched on chain. Revoke it from the dashboard.';
    } catch { /* the note is best effort */ }
    return null;
  }

  /** A refresh that cannot read the chain leaves the operation as stored (it is retried by the reconciler). */
  async function refreshOrKeep(op: OperationRecord): Promise<OperationRecord> {
    try {
      return await refresh(op);
    } catch (e) {
      d.log('warn', 'owner_operation_refresh_failed', { operationId: op.operationId, detail: e instanceof Error ? e.name : 'unknown' });
      return (await d.ownerOps.getOperation(op.operationId)) ?? op;
    }
  }

  function prepared(op: { operationId: string; kind: OperationKind; agentId: string; agentKey: string; owner: string; permissions: readonly Permission[];
    txId: string; fm: FinalMessage; summary: readonly string[]; expected: Record<string, unknown>; amountLabel?: bigint }): PreparedOperation {
    return {
      operationId: op.operationId,
      kind: op.kind,
      agentId: op.agentId,
      account: { portfolioIndex: 0, subaccountIndex: 0 },
      agentKey: op.agentKey,
      permissions: op.permissions,
      transactions: [{ id: op.txId, base64: unsignedWireBase64(op.fm.messageBytes), summary: op.summary }],
      expected: {
        ...op.expected,
        programs: programsOf(op.fm.messageBytes),
        instructions: { [op.txId]: templateOf(op.fm.messageBytes, { owner: op.owner, agentKey: op.agentKey, ...(op.amountLabel !== undefined ? { amountMicro: op.amountLabel } : {}) }) },
        feePayer: op.owner,
        signers: [op.owner],
        messageBase64: Buffer.from(op.fm.messageBytes).toString('base64'),
      },
      expiresAt: new Date(d.now() + EXPIRES_DISPLAY_MS).toISOString(),
    };
  }

  function operationRecord(o: { operationId: string; kind: OperationKind; agentId: string; owner: string; status: OperationRecord['status'];
    identity: string; baseline: OperationRecord['baseline']; intent: OperationIntent; fm: FinalMessage; txId: string; response: PreparedOperation }): OperationRecord {
    const t = iso();
    return {
      operationId: o.operationId, kind: o.kind, agentId: o.agentId, owner: o.owner, status: o.status,
      requestHash: o.identity, identityHash: o.identity, baseline: o.baseline, intent: o.intent,
      transactions: [{ id: o.txId, messageHash: o.fm.messageHash, lastValidBlockHeight: o.fm.lastValidBlockHeight.toString(), signature: null, landed: false, error: null, slot: null }],
      expiresAt: o.response.expiresAt, createdAt: t, updatedAt: t,
      prepared: o.response as unknown as Record<string, unknown>, hints: [], observed: null, scan: null, landedSignature: null,
    };
  }

  async function publish(op: OperationRecord, strategy: StrategyId): Promise<PreparedOperation> {
    await d.requireSession(op.owner, strategy).catch(async (e: unknown) => {
      if (e instanceof AppError && e.code === 'phoenix_session_missing') {
        await settle(op, { status: 'failed', transactions: op.transactions, updatedAt: iso() },
          { agentId: op.agentId, fromStates: ['preparing'], patch: { state: 'stopped', stoppedAt: iso() } }, []);
      }
      throw e;
    });
    if (!(await stillValid(op))) {
      await settleExpired(op, null);
      throw new AppError('expired', 'This start expired before it was ready. Start again.');
    }
    await d.ownerOps.publishOperation(op.operationId, iso());
    return op.prepared as unknown as PreparedOperation;
  }

  function caps(strategy: StrategyId, market: Market): DeploymentCaps {
    return { allStrategyCapMicro: PLATFORM_CAP_MICRO[market],
      strategyCapMicro: strategy === 'grid' ? GRID_PLATFORM_CAP_MICRO[market] : strategy === 'futures-dca' ? DCA_PLATFORM_CAP_MICRO[market] : null };
  }

  async function ownerSol(owner: string, depositMicro: bigint): Promise<void> {
    if (depositMicro > 0n) {
      const ata = await ownerUsdcAccount(owner);
      const bal = await d.rpc.tokenAccountBalance(ata);
      if (bal === null || bal < depositMicro) invalid('amountMicro', 'wallet_usdc', 'Your wallet does not hold enough USDC for this deposit.');
    }
    if ((await d.rpc.lamports(owner)) < MIN_SOL_TO_START_LAMPORTS) {
      invalid('wallet', 'wallet_sol', 'Your wallet needs at least 0.005 SOL for the network fee and account rent.');
    }
  }

  async function boundaryOf(trader: string, allowSlotOnly: boolean): Promise<{ readonly signature: string | null; readonly slot: string }> {
    try {
      const b = await d.account.boundary(trader);
      if (b) return { signature: b.signature, slot: b.slot.toString() };
    } catch (e) {
      if (!allowSlotOnly) throw e;
    }
    if (!allowSlotOnly) throw new AppError('venue_unavailable');
    const fin = await d.rpc.finalized();
    return { signature: null, slot: fin.slot.toString() };
  }

  return {
    refresh,

    async prepareSwap(owner, agentId) {
      if (!swapOps) throw new AppError('not_implemented');
      return swapOps.prepareSwap(owner, agentId);
    },

    async prepareDeploy(owner, body) {
      if (!d.ownerActionsEnabled || !d.provisioner) throw new AppError('not_implemented');
      const draft = parseDeployDraft(body);
      if (!isStrategyEnabled(draft.strategyId, d.flags())) throw new AppError('strategy_disabled');
      const provisioner = d.provisioner;
      const swapsEnabled = draft.strategyId === 'neutral-carry';
      return lock(owner, async (w) => {
        // Step 2: settle the owner's open operations first.
        for (const op of await w.openOperationsOfOwner(owner)) await refresh(op, { discovery: false });
        for (const op of await w.openOperationsOfOwner(owner)) {
          if (op.kind !== 'deploy') throw new AppError('operation_pending');
          const gen = op.intent?.generation ?? -1;
          if (op.identityHash !== identityHash(owner, gen, 'deploy', draft)) throw new AppError('agent_exists', 'A deploy is already waiting for your signature.');
          if (op.status === 'unpublished') return publish(op, draft.strategyId);
          if (await stillValid(op)) return op.prepared as unknown as PreparedOperation;
          throw new AppError('venue_unavailable', 'Your previous start is still being checked on Solana. Try again shortly.');
        }
        // Step 3.
        const agents = await w.agentsOfOwner(owner);
        if (agents.some((a) => a.state !== 'stopped')) throw new AppError('agent_exists');
        const generation = Math.max(0, ...agents.map((a) => a.generation ?? 0)) + 1;
        const maxLv = await w.maxLastValidOfOlderAgents(owner, generation);
        if (maxLv !== null && (await d.rpc.finalized()).height <= maxLv) {
          throw new AppError('operation_pending', 'Your previous agent is still settling. Try again in a minute.');
        }
        // Step 4: admission, prepare form.
        const chain = await d.account.chain(owner, { commitment: 'confirmed' });
        if (!chain.exists) throw new AppError('trader_not_activated');
        const snap = await d.account.snapshot(owner, chain.lastUpdateSlot);
        const fail = admission(chain, snap, { owner, form: 'prepare', expectedPositionAuthority: owner });
        if (fail) throw admissionError(fail, chain, snap);
        // Step 5: validate again.
        const req: Record<string, unknown> = draft.strategyId === 'grid'
          ? { strategyId: 'grid', market: draft.market, range: draft.range, stops: draft.stops, amountMicro: draft.amountMicro }
          : draft.strategyId === 'futures-dca' ? dcaNormalized(draft) : { ...draft };
        const v = await d.revalidate(req);
        if (!v.ok || !v.normalized) throw new AppError('validation_failed', 'The plan no longer passes its checks. Review it again.', 400, { errors: v.errors ?? [] });
        const n = v.normalized;
        const same = draft.strategyId === 'grid'
          ? canonicalJson({ market: n.market, range: n.range, stops: n.stops, params: n.params, amountMicro: n.amountMicro }) ===
            canonicalJson({ market: draft.market, range: draft.range, stops: draft.stops, params: draft.params, amountMicro: draft.amountMicro })
          : draft.strategyId === 'futures-dca' ? canonicalJson(n) === canonicalJson(dcaNormalized(draft))
          : canonicalJson(n) === canonicalJson(draft);
        if (!same) invalid('draft', 'changed', 'The plan changed since you reviewed it. Review it again.');
        // Neutral Carry swaps in right after the start and the swap is refused unless the entry rule holds: refuse the
        // start too, before any deposit (Arbitrage UI, 2026-12-06; fails closed).
        if (draft.strategyId === 'neutral-carry' && v.fundingRuleNow !== 'enter') {
          throw new AppError('entry_not_eligible', 'Funding does not meet the entry rule right now, so the agent would not enter. Nothing was prepared. Try again when it does.');
        }
        // Step 6: Grid order size.
        let plan: GridPlan | null = null;
        if (draft.strategyId === 'grid') {
          if (!v.markPrice) throw new AppError('venue_unavailable');
          const facts = await d.gridFacts(draft.market);
          const r = planGridCustom({ ...facts, ...draft.range, ...draft.params, markPrice: v.markPrice, amountMicro: BigInt(draft.amountMicro),
            stopLowerPrice: draft.stops.lowerPrice, stopUpperPrice: draft.stops.upperPrice });
          if (!r.ok) invalid('draft', 'changed', 'The plan changed since you reviewed it. Review it again.');
          plan = (r as { ok: true; plan: GridPlan }).plan;
          for (const [ticks, usd] of [[plan.lowerTicks, draft.range.lowerPrice], [plan.upperTicks, draft.range.upperPrice],
            [plan.stopLowerTicks, draft.stops.lowerPrice], [plan.stopUpperTicks, draft.stops.upperPrice]] as const) {
            const approved = parseScaled(usd, 6);
            if (approved === null || ticksToUsd(plan, ticks) !== formatScaled(approved, 6)) {
              invalid('draft', 'changed', 'The plan changed since you reviewed it. Review it again.');
            }
          }
        }
        // Step 7: amounts.
        const amount = BigInt(draft.amountMicro);
        const depositMicro = amount > chain.quoteMicro ? amount - chain.quoteMicro : 0n;
        await ownerSol(owner, depositMicro);
        // Step 8: agent key.
        let wallet;
        try {
          wallet = await provisioner.ensureAgentWallet(owner);
        } catch (e) {
          if (e instanceof ProvisionRefusedError) throw new AppError('venue_unavailable', 'The agent key service is not available right now.');
          throw e;
        }
        if (wallet.address === owner) throw new AppError('internal');
        // Step 9: Neutral Carry pre-check.
        // Smart Switch needs the session too: its Arbitrage leg's swaps are built for the owner's Phoenix session.
        if (draft.strategyId === 'neutral-carry' || draft.strategyId === 'regime') await d.requireSession(owner, draft.strategyId);
        const boundary = await boundaryOf(chain.traderAddress, false);
        // Step 10: build, check, simulate.
        let fm: FinalMessage;
        try {
          fm = await finalMessage(d.rpc, owner, await ix.start(owner, wallet.address, depositMicro, swapsEnabled));
          await verify(fm.messageBytes, { kind: 'deploy', owner, agentKey: wallet.address, depositMicro, swapsEnabled, unitLimit: fm.unitLimit, unitPriceMicroLamports: fm.unitPrice });
        } catch (e) {
          return buildError(e);
        }
        const agentId = 'ag_' + randomUUID();
        const operationId = 'op_' + randomUUID();
        const identity = identityHash(owner, generation, 'deploy', draft);
        const summary = [
          depositMicro > 0n ? `Deposits ${formatUsdc(depositMicro)} USDC into your main Phoenix account.` : `Uses ${formatUsdc(amount)} USDC already in your main Phoenix account. Nothing is deposited.`,
          swapsEnabled
            ? `Lets 4lpha's agent key ${short(wallet.address)} trade and swap collateral in that account. It cannot withdraw.`
            : `Lets 4lpha's agent key ${short(wallet.address)} trade in that account, with collateral swaps turned off. It cannot withdraw.`,
          'Do not trade by hand in this account while the agent runs.',
          ...(plan ? [`Each grid order is ${lotsToQty(plan, plan.lotsPerLevel)} ${draft.market}. If the price walks to a stop, the loss is about ${formatUsdc(plan.worstLossMicro)} USDC.`] : []),
          ...(draft.strategyId === 'futures-dca' ? ['A take profit starts the next round; a stop loss closes everything and ends the agent. Deposits or withdrawals while it runs hold it for review.'] : []),
        ];
        const response = prepared({ operationId, kind: 'deploy', agentId, agentKey: wallet.address, owner, permissions: v.permissions ?? [], txId: 'start-1', fm, summary,
          expected: { depositMicro: depositMicro.toString(), positionAuthority: wallet.address, swapsEnabled }, amountLabel: depositMicro });
        const t = iso();
        const agent: AgentRecord = {
          agentId, owner, portfolioIndex: 0, subaccountIndex: 0, agentKey: wallet.address, state: 'preparing', heldReason: null,
          strategyId: draft.strategyId, market: draft.market, preset: draft.preset ?? 'custom',
          params: draft.strategyId === 'grid' ? { leverage: draft.params.leverage }
            : draft.strategyId === 'futures-dca' ? { ...draft.params } : { bufferBps: draft.params.bufferBps },
          depositedMicro: amount, createdAt: t, startedAt: null, stoppedAt: null, updatedAt: t,
          generation, controlRevision: 0,
          draft: draft.strategyId === 'futures-dca' ? dcaNormalized(draft) : draft as unknown as Record<string, unknown>, plan: plan ? planToJson(plan) : null,
        };
        const op = operationRecord({ operationId, kind: 'deploy', agentId, owner, status: draft.strategyId === 'neutral-carry' ? 'unpublished' : 'awaiting_signatures',
          identity, baseline: { traderExists: true, positionAuthority: chain.positionAuthority, quoteCollateralRaw: chain.quoteMicro.toString(),
            latestTraderSignature: boundary.signature, readAtSlot: chain.slot.toString(), swapsDisabled: chain.swapsDisabled, boundary },
          intent: { agentKey: wallet.address, positionAuthorityTarget: wallet.address, depositMicro: depositMicro.toString(), swapsEnabled,
            amountMicro: amount.toString(), generation }, fm, txId: 'start-1', response });
        // Step 11: atomic insert with the cap check.
        try {
          await w.insertDeployment(agent, op, caps(draft.strategyId, draft.market));
        } catch (e) {
          if (e instanceof CapReachedError) throw new AppError('cap_reached');
          if (e instanceof StoreConflictError) throw new AppError('agent_exists');
          throw e;
        }
        // Step 12: publication.
        if (draft.strategyId === 'neutral-carry') return publish(op, 'neutral-carry');
        return response;
      });
    },

    async prepareWithdraw(owner, agentId, body) {
      if (!isRecord(body)) invalid('body', 'type', 'Send a JSON object.');
      const b = body as Record<string, unknown>;
      if (Object.keys(b).some((k) => k !== 'amountMicro' && k !== 'revoke')) invalid('body', 'unknown', 'Unknown field.');
      if (b.revoke !== undefined && b.revoke !== true) invalid('revoke', 'enum', 'A withdrawal always returns the trading permission to your wallet.');
      const explicit = b.amountMicro === undefined ? null : parseUInt(b.amountMicro);
      if (b.amountMicro !== undefined && (explicit === null || explicit <= 0n)) invalid('amountMicro', 'min', 'Enter a positive amount.');
      return lock(owner, async (w) => {
        const agents = await w.agentsOfOwner(owner);
        const current = agents.find((a) => a.generation !== undefined) ?? null;
        if (!agents.some((a) => a.agentId === agentId)) throw new AppError('not_found', 'Unknown agent.');
        if (!current || current.agentId !== agentId) throw new AppError('agent_exists', 'This is not your current agent.');
        const request = { amountMicro: explicit === null ? 'all' : explicit.toString(), revoke: true };
        const identity = identityHash(owner, current.generation ?? 0, 'withdraw', request);
        for (const op of await w.openOperationsOfOwner(owner)) await refresh(op, { discovery: false });
        for (const op of await w.openOperationsOfOwner(owner)) {
          if (op.kind === 'withdraw' && op.identityHash === identity && await stillValid(op)) return op.prepared as unknown as PreparedOperation;
          throw new AppError('operation_pending');
        }
        if (agents.some((a) => a.state !== 'stopped')) throw new AppError('agent_not_stopped');
        const chain = await d.account.chain(owner, { commitment: 'confirmed' });
        if (!chain.exists) throw new AppError('trader_not_activated');
        if (chain.authority !== owner) throw new AppError('venue_unavailable');
        const snap = await d.account.snapshot(owner, chain.lastUpdateSlot);
        if (chain.nonZeroPositions || chain.nonZeroSpot || snap.orders || snap.triggers || snap.splines) {
          throw new AppError('main_account_not_empty', 'Close everything in your main Phoenix account first.');
        }
        if (snap.cooldownEndsSlot !== null && snap.slot < snap.cooldownEndsSlot) {
          const seconds = Number(snap.cooldownEndsSlot - snap.slot) * 0.4;
          throw new AppError('operation_pending', `Phoenix holds a fresh deposit for about ${Math.ceil(seconds / 60)} more minutes before it can be withdrawn.`);
        }
        if (snap.withdrawableMicro === null) throw new AppError('venue_unavailable');
        if (snap.withdrawableMicro === 0n) invalid('amountMicro', 'nothing_to_withdraw', 'There is nothing to withdraw. Use revoke to take the trading permission back.');
        if (explicit !== null && explicit > snap.withdrawableMicro) invalid('amountMicro', 'max', `At most ${formatUsdc(snap.withdrawableMicro)} USDC can be withdrawn now.`);
        const amount = explicit ?? snap.withdrawableMicro;
        const boundary = await boundaryOf(chain.traderAddress, false);
        let fm: FinalMessage;
        try {
          fm = await finalMessage(d.rpc, owner, await ix.withdraw(owner, amount));
          await verify(fm.messageBytes, { kind: 'withdraw', owner, withdrawMicro: amount, unitLimit: fm.unitLimit, unitPriceMicroLamports: fm.unitPrice });
        } catch (e) {
          return buildError(e, 'withdraw');
        }
        const operationId = 'op_' + randomUUID();
        const summary = [
          `Withdraws ${formatUsdc(amount)} USDC from your main Phoenix account to your wallet${explicit === null ? ', everything Phoenix allows now, including USDC outside the agent\'s amount' : ''}.`,
          'Returns the trading permission to your wallet, from any key that holds it.',
        ];
        const response = prepared({ operationId, kind: 'withdraw', agentId, agentKey: current.agentKey, owner, permissions: [], txId: 'withdraw-1', fm, summary,
          expected: { withdrawMicro: amount.toString(), positionAuthority: owner }, amountLabel: amount });
        await w.insertOwnerOperation(operationRecord({ operationId, kind: 'withdraw', agentId, owner, status: 'awaiting_signatures', identity,
          baseline: { traderExists: true, positionAuthority: chain.positionAuthority, quoteCollateralRaw: chain.quoteMicro.toString(),
            latestTraderSignature: boundary.signature, readAtSlot: chain.slot.toString(), swapsDisabled: chain.swapsDisabled, boundary },
          intent: { agentKey: current.agentKey, positionAuthorityTarget: owner, withdrawMicro: amount.toString(), generation: current.generation ?? 0 },
          fm, txId: 'withdraw-1', response }));
        return response;
      });
    },

    async prepareRevoke(owner, agentId) {
      return lock(owner, async (w) => {
        const agents = await w.agentsOfOwner(owner);
        const current = agents.find((a) => a.generation !== undefined) ?? null;
        if (!agents.some((a) => a.agentId === agentId)) throw new AppError('not_found', 'Unknown agent.');
        if (!current || current.agentId !== agentId) throw new AppError('agent_exists', 'This is not your current agent.');
        const identity = identityHash(owner, current.generation ?? 0, 'revoke', {});
        // Open operations as stored: no hint fetch or discovery inside the lock (deploy spec section 5, D20).
        // An open owner-signed swap never blocks a revoke (owner-swaps ruling 9); the summary warns about it.
        let swapOpen = false;
        for (const op of await w.openOperationsOfOwner(owner)) {
          if (op.kind === 'revoke' && op.identityHash === identity && op.status !== 'unpublished' && await stillValid(op)) return op.prepared as unknown as PreparedOperation;
          if (isSwapKind(op.kind)) { swapOpen = true; continue; }
          if (await canStillLand(op)) throw new AppError('operation_pending', 'Try again in a minute.');
        }
        const chain = await d.account.chain(owner, { commitment: 'confirmed' });
        if (!chain.exists) throw new AppError('trader_not_activated');
        if (chain.positionAuthority === owner) invalid('agentId', 'not_delegated', 'Your account is not delegated to the agent key.');
        if (chain.positionAuthority !== current.agentKey) throw new AppError('account_delegated');
        let exposureKnown = true;
        let open = chain.nonZeroPositions > 0 || chain.conditionalOrders > 0;
        try {
          const snap = await d.account.snapshot(owner, chain.lastUpdateSlot);
          open = open || snap.orders > 0 || snap.triggers > 0;
        } catch {
          exposureKnown = false;
        }
        const boundary = await boundaryOf(chain.traderAddress, true);
        let fm: FinalMessage;
        try {
          fm = await finalMessage(d.rpc, owner, await ix.revoke(owner));
          await verify(fm.messageBytes, { kind: 'revoke', owner, unitLimit: fm.unitLimit, unitPriceMicroLamports: fm.unitPrice });
        } catch (e) {
          return buildError(e, 'revoke');
        }
        const operationId = 'op_' + randomUUID();
        const summary = [
          `Takes the trading permission back from the agent key ${short(current.agentKey)}.`,
          ...(swapOpen ? ['A swap you signed earlier may still land in the next minute or two. It does not restart the agent.'] : []),
          ...(!exposureKnown ? ['Phoenix could not report your open orders right now. Anything open stays open: check phoenix.trade.']
            : open ? ['Your open positions, orders and stops stay open (with their on-chain stops), and the agent stops managing them. Close them on phoenix.trade.'] : []),
        ];
        const response = prepared({ operationId, kind: 'revoke', agentId, agentKey: current.agentKey, owner, permissions: [], txId: 'revoke-1', fm, summary,
          expected: { positionAuthority: owner } });
        await w.insertOwnerOperation(operationRecord({ operationId, kind: 'revoke', agentId, owner, status: 'awaiting_signatures', identity,
          baseline: { traderExists: true, positionAuthority: chain.positionAuthority, quoteCollateralRaw: chain.quoteMicro.toString(),
            latestTraderSignature: boundary.signature, readAtSlot: chain.slot.toString(), swapsDisabled: chain.swapsDisabled, boundary },
          intent: { agentKey: current.agentKey, positionAuthorityTarget: owner, generation: current.generation ?? 0 }, fm, txId: 'revoke-1', response }));
        return response;
      }, { exempt: true });
    },

    async confirm(owner, kind, agentId, operationId, signatures): Promise<ConfirmResult> {
      const op = await d.ownerOps.getOperation(operationId);
      if (!op || op.owner !== owner || (agentId !== null && op.agentId !== agentId)) throw new AppError('not_found');
      if (kind === 'swap' ? !isSwapKind(op.kind) : op.kind !== kind) invalid('operationId', 'kind', 'This operation belongs to another action.');
      if (op.status === 'unpublished') invalid('operationId', 'unpublished', 'This operation is not ready to sign.');
      if (!Array.isArray(signatures) || signatures.length === 0 || signatures.length > MAX_HINTS_PER_TX) invalid('signatures', 'type', 'Send the signature of the signed transaction.');
      const t0 = op.transactions[0]!;
      if (op.kind === 'manual_withdraw' || (op.kind === 'manual_deposit' && op.prepared?.bindDeposit === true) ||
          (op.kind !== 'manual_deposit' && op.kind.startsWith('manual_') && op.prepared?.bindOrder === true)) {
        // Only submit may bind signature and hash. Hints from another caller have no authority.
        const current = await refreshOrKeep(op);
        return { operation: view(current), agent: { agentId: '', state: 'stopped', heldReason: null } };
      }
      if (t0.depositBinding) {
        // An owner action bound by submit (ruling 12): its bound signature is already the only hint.
        const current = await refreshOrKeep(op);
        const agent = await d.store.getAgent(current.agentId);
        return { operation: view(current), agent: { agentId: current.agentId, state: agent?.state ?? 'stopped', heldReason: agent?.heldReason ?? null } };
      }
      let hints = [...(op.hints ?? [])];
      for (const s of signatures as unknown[]) {
        if (!isRecord(s) || s.id !== t0.id || typeof s.signature !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(s.signature) || !isSignature(s.signature)) {
          invalid('signatures', 'type', 'Send the signature of the signed transaction.');
        }
        const sig = (s as { signature: string }).signature;
        if (!hints.some((h) => h.signature === sig)) {
          if (hints.length >= MAX_HINTS_PER_TX) invalid('signatures', 'max', 'Too many signatures for this operation.');
          hints = [...hints, { txId: t0.id, signature: sig, status: 'pending' }];
        }
      }
      let current = op;
      if (OPEN_OPERATION_STATUSES.includes(op.status) && hints.length !== (op.hints ?? []).length) {
        current = await d.ownerOps.addHints(op.operationId, hints, iso());
      }
      current = await refreshOrKeep(current);
      const agent = await d.store.getAgent(current.agentId);
      return { operation: view(current), agent: { agentId: current.agentId, state: agent?.state ?? 'stopped', heldReason: agent?.heldReason ?? null } };
    },

    /**
     * Ruling 12: one path for an owner action (deploy, withdraw, revoke) the web sends here instead of broadcasting
     * it. Verifies the owner's signature. A message that differs from the reviewed one must be Solflare's checked
     * change (packages/phoenix-manual/solflare-owner-op.ts) of the stored plane-built bytes and pass a simulation.
     * Then the atomic bind, then the sole broadcast. A timeout after the bind stays pending and is never resent under
     * another identity; the reconciler settles a changed message after its finalized scan.
     */
    async submit(owner, operationId, wire): Promise<SubmitResult> {
      if (!d.broadcast) throw new AppError('not_implemented');
      const op = await d.ownerOps.getOperation(operationId);
      if (!op || op.owner !== owner) throw new AppError('not_found');
      // Owner-signed swaps (Arbitrage) take the same path: a Solflare-changed swap is checked, bound and relayed once.
      const swap = isSwapKind(op.kind);
      if (op.kind !== 'deploy' && op.kind !== 'withdraw' && op.kind !== 'revoke' && !swap) invalid('operationId', 'kind', 'This operation is not an agent action.');
      const t0 = op.transactions[0]!;
      let signed: { tx: ReturnType<typeof decodeOwnerOpWire>['tx']; m: ReturnType<typeof decodeOwnerOpWire>['m']; wire: string };
      let signature: string, hash: string;
      try {
        signed = swap ? decodeSwapWire(wire, owner, true) : decodeOwnerOpWire(wire, owner, true);
        const sig = signed.tx.signatures[address(owner)]!;
        if (!await verifySignature(await getPublicKeyFromAddress(address(owner)), sig, signed.tx.messageBytes)) throw new Error('signature');
        signature = getBase58Decoder().decode(sig);
        hash = messageHashHex(new Uint8Array(signed.tx.messageBytes));
      } catch {
        return invalid('wire', 'format', 'Send the transaction your wallet signed.');
      }
      const messageBase64 = Buffer.from(signed.tx.messageBytes).toString('base64');
      if (t0.depositBinding) {
        if (t0.depositBinding.hash === hash && t0.depositBinding.signature === signature) return { signature, operation: view(await refreshOrKeep(op)) };
        throw new AppError('operation_pending', 'A different version is already bound to this action.');
      }
      // The page may post this signature as a hint before submit (its status poll starts once the wallet signed). That
      // hint is this same identity; any other signature means another version may already be on its way.
      const otherHint = (op.hints ?? []).some((h) => h.signature !== signature);
      if (!(op.status === 'awaiting_signatures' || (op.status === 'submitted' && !otherHint)) || otherHint) {
        throw new AppError('operation_pending', 'This action was already sent. Wait for it to settle.');
      }
      if (op.kind === 'deploy' && (!d.ownerActionsEnabled || d.flags().killSwitch)) throw new AppError('strategy_disabled');
      if (d.now() >= Date.parse(op.expiresAt) || t0.lastValidBlockHeight === null ||
          (await d.rpc.blockHeight('confirmed')) > BigInt(t0.lastValidBlockHeight)) throw new AppError('expired');
      if (hash !== t0.messageHash) {
        if (d.ownerWalletAssertions !== true) throw new AppError('validation_failed', 'This server does not accept a wallet-changed transaction. Nothing was sent.');
        const prepared = op.prepared as { transactions?: readonly { base64?: unknown }[] } | null | undefined;
        const stored = prepared?.transactions?.length === 1 ? prepared.transactions[0]?.base64 : null;
        try {
          if (typeof stored !== 'string') throw new Error('baseline');
          if (swap) {
            // The plane-built swap (lookup tables) and the market of its intent: only Lighthouse assertions may be added.
            const original = decodeSwapWire(stored, owner, false);
            const market = op.intent?.swap?.market;
            if (messageHashHex(original.messageBytes) !== t0.messageHash || !market || !(market in SWAP_ASSETS)) throw new Error('baseline');
            // The tables' contents as the plane read them at prepare (stored with the prepared swap), never the wallet's.
            const tables = (op.prepared as { expected?: { lookupTables?: unknown } } | null | undefined)?.expected?.lookupTables;
            if (!tables || typeof tables !== 'object' || Array.isArray(tables)) throw new Error('baseline');
            await checkSwapVariant(original.messageBytes, new Uint8Array(signed.tx.messageBytes), owner, SWAP_ASSETS[market as keyof typeof SWAP_ASSETS].mint,
              tables as Readonly<Record<string, readonly string[]>>);
          } else {
            const original = decodeOwnerOpWire(stored, owner, false);
            if (messageHashHex(new Uint8Array(original.tx.messageBytes)) !== t0.messageHash) throw new Error('baseline');
            await checkOwnerOpVariant(original, signed as ReturnType<typeof decodeOwnerOpWire>, owner);
          }
        } catch {
          const m = signed.m;
          await d.ownerOps.rememberDepositRefusal(op.operationId, { hash, count: m.instructions.length,
            lengths: m.instructions.slice(0, 64).map((ix) => ix.data?.length ?? 0),
            programs: [...new Set(m.instructions.map((ix) => m.staticAccounts[ix.programAddressIndex]!))].slice(0, 32) }).catch(() => undefined);
          throw new AppError('validation_failed', 'Your wallet changed this transaction in a way 4lpha does not accept. Nothing was sent.');
        }
        const sim = await d.rpc.simulate(signed.wire);
        if (!sim.ok) throw new AppError('validation_failed', 'The transaction your wallet returned fails its simulation. Nothing was sent.');
      }
      try {
        await d.ownerOps.bindDeposit(op.operationId, t0.messageHash, { hash, signature, messageBase64 }, iso());
      } catch {
        throw new AppError('operation_pending', 'This action changed while it was being sent. Check its status.');
      }
      try {
        await d.broadcast(signed.wire);
      } catch {
        /* pending until finalized or expired */
      }
      return { signature, operation: view((await d.ownerOps.getOperation(op.operationId)) ?? op) };
    },

    async status(owner, operationId) {
      const op = await d.ownerOps.getOperation(operationId);
      if (!op || op.owner !== owner) throw new AppError('not_found');
      const last = lastStatusRefresh.get(operationId) ?? 0;
      if (d.now() - last < STATUS_THROTTLE_MS) return view(op);
      if (lastStatusRefresh.size > 1000) for (const [k, t] of lastStatusRefresh) if (d.now() - t >= STATUS_THROTTLE_MS) lastStatusRefresh.delete(k);
      lastStatusRefresh.set(operationId, d.now());
      return view(await refreshOrKeep(op));
    },

    async reconcileOnce() {
      let n = 0;
      for (const op of await d.ownerOps.listOpenOperations(100)) {
        try {
          const after = await refresh(op);
          if (after.status !== op.status) n++;
        } catch (e) {
          d.log('warn', 'owner_operation_refresh_failed', { operationId: op.operationId, detail: e instanceof Error ? e.name : 'unknown' });
        }
      }
      return n;
    },
  };
}
