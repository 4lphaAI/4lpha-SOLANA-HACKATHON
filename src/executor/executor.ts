// The agent executor (docs/specs/executor.md v0.1). One step for one agent becomes at most one transaction:
// build, simulate, journal, sign (the signer re-checks everything), mark `sending` with the signature, send once,
// wait, settle from the chain. It decides no size, price or stop level; callers give them and the signer's intent
// check is the last gate. Not wired to main.ts, a route or a worker yet.
import type { Instruction } from '@solana/kit';
import type { Market } from '../domain/markets.ts';
import { parseScaled } from '../lib/decimal.ts';
import { type ChainRpc, reconcileSignature, type Settlement, type WaitOptions, waitForSettlement } from '../chain/sender.ts';
import {
  compileV0Message,
  computeBudgetInstructions,
  messageHashHex,
  PLACEHOLDER_LIFETIME,
  TX_SIZE_LIMIT,
  unsignedWireBase64,
} from '../chain/transactions.ts';
import {
  type AgentIntent,
  type AgentSigner,
  type AgentTxPurpose,
  type AgentWallet,
  feeBoundLamports,
  isRiskAdding,
  MAX_COMPUTE_UNIT_LIMIT,
  MAX_COMPUTE_UNIT_PRICE,
  SignRefusedError,
  type TradeSide,
} from '../signer/privy/types.ts';
import { type ExecutionStore, ExecutionStoreConflict, type TxAttempt, UNSETTLED_STATUSES } from '../store/execution.ts';
import type { AgentRecord } from '../store/types.ts';
import { MAX_MARK_ORACLE_DEVIATION_BPS, MAX_PRICE_AGE_MS } from '../strategies/neutral-carry/config.ts';
import type { AgentBuilders, AgentMarket } from '../venue/phoenix/agent-builders.ts';
import type { ChainTraderState, TraderReader } from '../venue/phoenix/chain-trader.ts';
import type { AttemptOutcome, GridAction } from '../strategies/grid/io.ts';
import { MAX_MARK_AGE_MS, STOP_SLIPPAGE_BPS } from '../strategies/grid/config.ts';
import { checkGridPlacement } from '../signer/privy/grid.ts';
import type { GridChainView, GridPlacementView, GridPlanSource } from '../signer/privy/types.ts';
import type { SendFence } from '../store/owner-ops.ts';
import type { SwapSource } from './swap.ts';
import { type DcaAction, type DcaChainView, dcaPurposeOf } from '../strategies/futures-dca/io.ts';
import { DCA_READ_RETRY_MS } from '../strategies/futures-dca/config.ts';
import { isDcaPurpose } from '../signer/privy/types.ts';

/**
 * The fenced prepared-to-sending transition (docs/specs/deploy-builder.md v0.7 section 6): one database transaction
 * that locks the agent row, checks its generation and state for the purpose, and writes `sending` with the signature.
 */
export type BeginSend = (input: {
  readonly agentId: string;
  readonly decidedRevision: number;
  readonly purpose: AgentTxPurpose;
  readonly attemptKey: string;
  readonly signature: string;
  readonly updatedAt: string;
}) => Promise<SendFence>;

/** Proposed caps (executor spec section 2). */
export const MAX_SLIPPAGE_BPS = 300;
export const MAX_STOP_SLIPPAGE_BPS = 500;
/** A short's stop trigger may sit at most this far above the mark (proposed: +100 %). */
export const MAX_STOP_DISTANCE_BPS = 10_000;
/** Timeouts for each RPC and signer call, so a hung call cannot hold the agent's lock forever. */
export const RPC_TIMEOUT_MS = 15_000;
export const SIGNER_TIMEOUT_MS = 30_000;
const MAX_STOP_CANCELS_PER_TX = 4;
const BPS = 10_000n;

type Placed = NonNullable<Extract<AttemptOutcome, { kind: 'confirmed' }>['placed']>;
/** Grid's steps (docs/specs/grid.md section 8). */
export type GridStep =
  | { readonly kind: 'grid_stop'; readonly slippageBps: number }
  | (GridAction & { readonly slippageBps?: number });
export type Step = GridStep | CarryStep;
/** Neutral Carry's steps (docs/specs/executor.md). */
export type CarryStep =
  | { readonly kind: 'open_short'; readonly lots: bigint; readonly slippageBps: number; readonly stopTriggerMicro: bigint; readonly stopSlippageBps: number }
  | { readonly kind: 'increase_short'; readonly lots: bigint; readonly slippageBps: number }
  | { readonly kind: 'reduce_short'; readonly lots: bigint; readonly slippageBps: number }
  | { readonly kind: 'place_stop'; readonly stopTriggerMicro: bigint; readonly stopSlippageBps: number }
  | { readonly kind: 'cancel_orders' }
  | { readonly kind: 'cancel_stops' }
  | { readonly kind: 'swap'; readonly direction: TradeSide; readonly amountInAtoms: bigint }
  | { readonly kind: 'close_position'; readonly slippageBps: number };

export type Refusal =
  | 'not_found'
  | 'wallet_missing'
  | 'agent_not_active'
  | 'kill_switch'
  | 'trader_missing'
  | 'delegate_missing'
  | 'grid_unavailable'
  | 'price_unusable'
  | 'invalid_step'
  | 'position_exists'
  | 'no_position'
  | 'too_large'
  | 'swap_unavailable'
  | 'stop_missing'
  | 'busy'
  | 'signer_error'
  | 'signer_timeout'
  // Futures DCA (docs/specs/futures-dca.md sections 5.5 and 6)
  | 'strategy_disabled'
  | 'market_not_empty'
  | 'position_changed'
  | 'dca_unavailable'
  | `sign_${SignRefusedError['reason']}`
  // A DCA signer refusal with its detail (DcaRefusedError.dcaReason), relayed to the engine (spec 6, B3, B6)
  | `dca:${string}`
  | `fence_${Extract<SendFence, { ok: false }>['reason']}`;

export type StepOutcome =
  | {
      readonly status: 'confirmed'; readonly signature: string; readonly slot: bigint; readonly placed?: Placed;
      /** Futures DCA only: the confirmed transaction's index in its block, when it could be read. */
      readonly transactionIndex?: number;
    }
  | { readonly status: 'failed_on_chain'; readonly signature: string }
  | { readonly status: 'expired'; readonly signature: string }
  | { readonly status: 'reconcile_pending'; readonly signature: string | null }
  | { readonly status: 'skipped'; readonly reason: 'nothing_to_do' }
  | { readonly status: 'refused'; readonly reason: Refusal }
  | { readonly status: 'simulation_failed' };

export interface MarkSource {
  /** Phoenix market stats: decimal strings and an ISO timestamp. */
  read(market: Market): Promise<{ readonly markPrice: string; readonly oraclePrice: string; readonly asOf: string }>;
}

export interface ExecutorDeps {
  readonly store: { readonly kind: 'memory' | 'postgres'; getAgent(agentId: string): Promise<AgentRecord | null> };
  readonly executionStore: ExecutionStore;
  readonly signer: AgentSigner;
  readonly builders: AgentBuilders;
  readonly traders: TraderReader;
  readonly chain: ChainRpc;
  readonly marks: MarkSource;
  readonly swaps: SwapSource;
  readonly grid?: {
    readonly plan: GridPlanSource;
    chain(owner: string, market: Market, minContextSlot: bigint): Promise<GridChainView>;
    read(owner: string, market: Market, minContextSlot: bigint): Promise<GridChainView>;
    placed(attempt: TxAttempt, owner: string, market: Market): Promise<Placed>;
    /** Worker transaction that persists the decision/ledger and the prepared row together. */
    prepare(attempt: TxAttempt, action: GridAction): Promise<void>;
  };
  /** Futures DCA (docs/specs/futures-dca.md section 6). Absent: every DCA step is refused (`dca_unavailable`). */
  readonly dca?: DcaExecutorDeps;
  readonly feePayer: string;
  /** Micro-lamports per compute unit, at most MAX_COMPUTE_UNIT_PRICE. */
  readonly computeUnitPrice: bigint;
  /**
   * Optional price per transaction purpose (Grid, operator 2026-12-08: routine placements and cancels go cheap, stops keep
   * the protective price), with the step itself (Futures DCA prices its routine refresh cancel apart from its protective
   * cancels, which share the `dca_cancel` purpose). Absent: computeUnitPrice for every purpose. Each value is capped like
   * computeUnitPrice.
   */
  readonly computeUnitPriceFor?: (purpose: AgentTxPurpose, step: Step | DcaAction) => bigint;
  readonly killSwitch: () => boolean;
  readonly now?: () => number;
  readonly wait?: WaitOptions;
  /** Call timeouts in ms (defaults RPC_TIMEOUT_MS and SIGNER_TIMEOUT_MS). */
  readonly timeouts?: { readonly rpcMs?: number; readonly signerMs?: number };
  /** Test seam only: the memory store loses the journal on restart, so production refuses it. */
  readonly allowMemoryStore?: boolean;
  /**
   * Optional send fence. When present, every prepared-to-sending transition goes through it, with the agent's
   * `controlRevision` read when the step started; without it the journal update is unchanged.
   */
  readonly beginSend?: BeginSend;
}

export interface DcaExecutorDeps {
  /** One atomic chain read of the owner's main account for the agent market (spec 5.1), at or after the slot. */
  chain(owner: string, market: Market, minContextSlot: bigint): Promise<DcaChainView>;
  /** Placed add identities correlated with the confirmed message (Grid's correlation, for `dca_place`). */
  placed(attempt: TxAttempt, owner: string, market: Market): Promise<Placed>;
  /** The confirmed transaction's index in its block (getBlock signatures), or null when unknown. */
  transactionIndex(signature: string, slot: bigint): Promise<number | null>;
  /** Optional: the worker persists its ledger and the prepared row in one transaction (spec 5, worker contract). */
  prepare?(attempt: TxAttempt, action: DcaAction): Promise<void>;
  /** The pause before a failed or lagging chain read is tried once more (default DCA_READ_RETRY_MS; tests pass 0). */
  readonly readRetryMs?: number;
}

/** Per-step context the DCA worker passes (spec 9, R27). */
export interface DcaStepContext {
  readonly deploymentId: string;
  /** The strategy flag, read live: a risk-adding step is re-checked right before it is sent. */
  readonly flagOn: () => boolean;
}

export interface FlattenResult {
  readonly done: boolean;
  /** What is still open when not done. Resting orders are not read from the chain (see the spec, section 7). */
  readonly open: { readonly position: boolean; readonly spot: boolean; readonly stops: boolean };
  readonly stoppedAt: Step['kind'] | null;
  readonly outcome: StepOutcome | null;
}

export interface AgentExecutor {
  runStep(agentId: string, step: Step): Promise<StepOutcome>;
  /** Settles the agent's unsettled attempts from the chain; returns true when none is left. */
  reconcile(agentId: string): Promise<boolean>;
  /** Close the position, swap spot to USDC, cancel stops; stops at the first step that does not confirm (N8). */
  flatten(agentId: string, opts: { readonly restingOrders: boolean; readonly slippageBps: number }): Promise<FlattenResult>;
  /** One Futures DCA engine action (docs/specs/futures-dca.md sections 5.5 and 6), for a futures-dca agent only. */
  runDcaStep(agentId: string, action: DcaAction, ctx: DcaStepContext): Promise<StepOutcome>;
}

const PURPOSE: Readonly<Record<Step['kind'], AgentTxPurpose>> = {
  place: 'grid_place', grid_stop: 'grid_stop', cancel_by_id: 'cancel',
  open_short: 'entry_order',
  increase_short: 'increase_order',
  reduce_short: 'reduce_order',
  place_stop: 'stop',
  cancel_orders: 'cancel',
  cancel_stops: 'cancel',
  swap: 'swap_in',
  close_position: 'exit_order',
};

const purposeOf = (s: Step): AgentTxPurpose => (s.kind === 'swap' ? (s.direction === 'buy' ? 'swap_in' : 'swap_out') : PURPOSE[s.kind]);

class StepRefused extends Error {
  readonly reason: Refusal;
  constructor(reason: Refusal) {
    super(reason);
    this.reason = reason;
  }
}
const refuse = (reason: Refusal): never => {
  throw new StepRefused(reason);
};

function bpsOk(v: number, max: number): bigint {
  if (!Number.isInteger(v) || v < 1 || v > max) refuse('invalid_step');
  return BigInt(v);
}

function lotsOk(v: bigint): bigint {
  if (v <= 0n || v >= 1n << 63n) refuse('invalid_step');
  return v;
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

class CallTimeout extends Error {}

/** Rejects with CallTimeout after `ms`; the underlying call is not cancelled, its late result is ignored. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new CallTimeout('timeout')), ms); });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

interface Plan {
  readonly instructions: readonly Instruction[];
  readonly intent: AgentIntent;
}

export function createAgentExecutor(deps: ExecutorDeps): AgentExecutor {
  if ((deps.store.kind === 'memory' || deps.executionStore.kind === 'memory') && deps.allowMemoryStore !== true) {
    throw new Error('the executor refuses the memory store (its journal would not survive a restart)');
  }
  if (deps.computeUnitPrice < 0n || deps.computeUnitPrice > MAX_COMPUTE_UNIT_PRICE) throw new RangeError('compute unit price above the cap');
  const now = deps.now ?? Date.now;
  const rpcMs = deps.timeouts?.rpcMs ?? RPC_TIMEOUT_MS;
  const signerMs = deps.timeouts?.signerMs ?? SIGNER_TIMEOUT_MS;
  // Every chain call has a timeout, so a hung RPC cannot hold the agent's lock (audit C5). The reconcile and wait
  // helpers turn a timeout into "unknown" or "pending", never into "expired".
  const raw = deps.chain;
  const chain: ChainRpc = {
    latestBlockhash: () => withTimeout(raw.latestBlockhash(), rpcMs),
    isBlockhashValid: (b) => withTimeout(raw.isBlockhashValid(b), rpcMs),
    finalized: () => withTimeout(raw.finalized(), rpcMs),
    simulate: (w) => withTimeout(raw.simulate(w), rpcMs),
    send: (w) => withTimeout(raw.send(w), rpcMs),
    signatureStatus: (sig, h) => withTimeout(raw.signatureStatus(sig, h), rpcMs),
    transactionFound: (sig) => withTimeout(raw.transactionFound(sig), rpcMs),
    lookupTables: (a) => withTimeout(raw.lookupTables(a), rpcMs),
  };
  const locks = new Map<string, Promise<unknown>>();
  /** The slot of the agent's last confirmed transaction: later reads never answer from a node behind it. */
  const lastSlot = new Map<string, bigint>();
  const readTrader = async (agentId: string, owner: string) => {
    if (!lastSlot.has(agentId)) {
      // After a restart, seed from the journal so the first read is not answered by a node behind it.
      const seeded = await deps.executionStore.maxSettledSlot(agentId);
      if (seeded !== null && seeded > (lastSlot.get(agentId) ?? 0n)) lastSlot.set(agentId, seeded);
    }
    const slot = lastSlot.get(agentId);
    return withTimeout(deps.traders.read(owner, slot === undefined ? {} : { minContextSlot: slot }), rpcMs);
  };
  const stopsInMarket = (t: ChainTraderState, m: AgentMarket): number[] =>
    t.occupiedConditionalOrderIndices.filter((i) => t.stops.get(i) === m.assetId);
  let seq = 0;

  /** One step per agent at a time inside this process. */
  async function locked<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(agentId) ?? Promise.resolve();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const chained = prev.then(() => gate);
    locks.set(agentId, chained);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(agentId) === chained) locks.delete(agentId);
    }
  }

  async function settleAttempt(a: TxAttempt): Promise<TxAttempt> {
    if (a.status === 'prepared') {
      // No signature is journaled, and the signature is journaled before any send: it was never sent.
      return deps.executionStore.updateAttempt(a.attemptKey, 'prepared', { status: 'abandoned' });
    }
    if (!a.signature) return a;
    const r = await reconcileSignature(chain, a.signature, BigInt(a.lastValidBlockHeight));
    return applySettlement(a, r);
  }

  async function applySettlement(a: TxAttempt, r: Settlement): Promise<TxAttempt> {
    switch (r.status) {
      case 'confirmed':
      case 'failed_on_chain': {
        if (r.slot > (lastSlot.get(a.agentId) ?? 0n)) lastSlot.set(a.agentId, r.slot);
        const update = { status: r.status, slot: r.slot.toString() };
        if (r.status === 'confirmed' && a.purpose === 'grid_place' && deps.grid) {
          const agent = await deps.store.getAgent(a.agentId);
          const ids = agent ? await withTimeout(deps.grid.placed({ ...a, ...update }, agent.owner, agent.market), rpcMs).catch(() => []) : [];
          const placed = ids.map(id => ({ clientOrderId: String(id.clientOrderId), orderSeq: String(id.orderSeq) }));
          return deps.executionStore.updateAttempt(a.attemptKey, a.status, { ...update, placed });
        }
        if (r.status === 'confirmed' && isDcaPurpose(a.purpose) && deps.dca) {
          // Futures DCA: keep the confirmed transaction's index (the null-signature join, spec 4.1) and, for a
          // placement, the placed identities. A failed read leaves them absent; the confirmation itself stands.
          const dca = deps.dca;
          const sig = a.signature;
          const index = sig ? await withTimeout(dca.transactionIndex(sig, r.slot), rpcMs).catch(() => null) : null;
          let placed: TxAttempt['placed'];
          if (a.purpose === 'dca_place') {
            const agent = await deps.store.getAgent(a.agentId);
            const ids = agent ? await withTimeout(dca.placed({ ...a, ...update }, agent.owner, agent.market), rpcMs).catch(() => []) : [];
            placed = ids.map(id => ({ clientOrderId: String(id.clientOrderId), orderSeq: String(id.orderSeq) }));
          }
          return deps.executionStore.updateAttempt(a.attemptKey, a.status, {
            ...update, ...(index !== null && Number.isInteger(index) && index >= 0 ? { transactionIndex: index } : {}), ...(placed ? { placed } : {}),
          });
        }
        return deps.executionStore.updateAttempt(a.attemptKey, a.status, update);
      }
      case 'expired':
        return deps.executionStore.updateAttempt(a.attemptKey, a.status, { status: 'expired' });
      case 'unknown':
        return a.status === 'unknown' ? a : deps.executionStore.updateAttempt(a.attemptKey, a.status, { status: 'unknown' });
      case 'pending':
        return a;
    }
  }

  async function reconcileUnlocked(agentId: string): Promise<boolean> {
    const open = await deps.executionStore.listAttempts({ agentId, statuses: ['prepared', ...UNSETTLED_STATUSES] });
    let clear = true;
    for (const a of open) {
      const after = await settleAttempt(a);
      if (UNSETTLED_STATUSES.includes(after.status)) clear = false;
    }
    return clear;
  }

  function checkState(agent: AgentRecord, purpose: AgentTxPurpose): void {
    if (isRiskAdding(purpose)) {
      if (agent.state !== 'running') refuse('agent_not_active');
      if (deps.killSwitch()) refuse('kill_switch');
    } else if (agent.state === 'stopped' || agent.state === 'preparing') {
      refuse('agent_not_active');
    }
  }

  async function readPrice(market: Market, maxAge = MAX_PRICE_AGE_MS, requireOracle = true) {
    let s: Awaited<ReturnType<MarkSource['read']>>;
    try {
      s = await withTimeout(deps.marks.read(market), rpcMs);
    } catch {
      return refuse('price_unusable');
    }
    const asOf = Date.parse(s.asOf);
    const mark = parseScaled(s.markPrice, 6);
    const oracle = requireOracle ? parseScaled(s.oraclePrice, 6) : null;
    if (!Number.isFinite(asOf) || now() - asOf > maxAge || asOf - now() > 60_000) refuse('price_unusable');
    if (mark === null || mark <= 0n) return refuse('price_unusable');
    if (requireOracle) {
      if (oracle === null || oracle <= 0n) return refuse('price_unusable');
      const deviation = mark > oracle ? mark - oracle : oracle - mark;
      if (deviation * BPS > BigInt(MAX_MARK_ORACLE_DEVIATION_BPS) * oracle) refuse('price_unusable');
    }
    return { markMicro: mark, oracleMicro: oracle ?? 0n, asOfMs: asOf };
  }

  const markMicro = async (market: Market) => (await readPrice(market)).markMicro;

  const positionOf = (t: ChainTraderState, m: AgentMarket): bigint => t.positions.get(m.assetId) ?? 0n;

  async function plan(step: Step, agent: AgentRecord, trader: ChainTraderState, m: AgentMarket): Promise<Plan | null> {
    const b = deps.builders;
    const parties = { owner: agent.owner, agent: agent.agentKey };
    const base = (over: Partial<AgentIntent>): AgentIntent => ({
      intentId: 'actionId' in step ? step.actionId : `${agent.agentId}:${step.kind}:${now()}:${++seq}`,
      market: m.symbol, maxBaseLots: 0n, reduceOnly: true, order: null, stop: null, ...over,
    });
    const pos = positionOf(trader, m);
    const stopTicks = async (triggerMicro: bigint, slipBps: number, mark: bigint) => {
      const slip = bpsOk(slipBps, MAX_STOP_SLIPPAGE_BPS);
      if (triggerMicro <= mark) refuse('invalid_step'); // a short's stop sits above the market
      if (triggerMicro > (mark * (BPS + BigInt(MAX_STOP_DISTANCE_BPS))) / BPS) refuse('invalid_step');
      return { trigger: b.priceToTicks(m, triggerMicro, 'buy'), execution: b.priceToTicks(m, ceilDiv(triggerMicro * (BPS + slip), BPS), 'buy') };
    };
    const createCond = async (): Promise<Instruction[]> =>
      trader.conditionalOrdersExists ? [] : [await b.createConditionalOrdersAccount({ ...parties, feePayer: deps.feePayer })];

    const gridRead = async () => {
      if (!deps.grid) return refuse('invalid_step');
      const floor = lastSlot.get(agent.agentId) ?? 0n;
      const read = step.kind === 'place' ? deps.grid.read : deps.grid.chain;
      const view = await withTimeout(read(agent.owner, m.symbol, floor), rpcMs).catch(() => refuse('grid_unavailable'));
      if (view.observedSlot < floor || view.owner !== agent.owner || view.market !== m.symbol || view.delegate !== agent.agentKey) refuse('invalid_step');
      return view;
    };
    switch (step.kind) {
      case 'place': {
        const limits = await deps.grid?.plan(agent.agentId);
        if (!limits) return refuse('invalid_step');
        const price = await readPrice(m.symbol, MAX_MARK_AGE_MS);
        const state = { ...await gridRead(), ...price };
        checkGridPlacement(step.orders, limits, state, agent.owner, agent.agentKey, m.symbol, now());
        return { instructions: await Promise.all(step.orders.map(order => b.postOnly({ ...parties, symbol: m.symbol, order }))),
          intent: base({ gridOrders: step.orders, reduceOnly: false, maxBaseLots: step.orders.reduce((n, o) => n + o.lots, 0n) }) };
      }
      case 'cancel_by_id':
        return { instructions: [await b.cancelById({ ...parties, symbol: m.symbol, orders: step.orders })], intent: base({ cancelIds: step.orders }) };
      case 'open_short': {
        if (pos !== 0n) refuse('position_exists');
        const lots = lotsOk(step.lots);
        const mark = await markMicro(m.symbol);
        const limit = b.priceToTicks(m, (mark * (BPS - bpsOk(step.slippageBps, MAX_SLIPPAGE_BPS))) / BPS, 'sell');
        const stop = await stopTicks(step.stopTriggerMicro, step.stopSlippageBps, mark);
        return {
          instructions: [
            ...(await createCond()),
            await b.marketOrder({ ...parties, symbol: m.symbol, side: 'sell', lots, limitTicks: limit, reduceOnly: false }),
            await b.positionStop({ ...parties, feePayer: deps.feePayer, symbol: m.symbol, positionSide: 'short', triggerTicks: stop.trigger, executionTicks: stop.execution }),
          ],
          intent: base({
            maxBaseLots: lots, reduceOnly: false, order: { side: 'sell', worstPriceTicks: limit },
            stop: { tradeSide: 'buy', triggerTicks: stop.trigger, executionTicks: stop.execution },
          }),
        };
      }
      case 'increase_short': {
        if (pos >= 0n) refuse('no_position');
        if (stopsInMarket(trader, m).length === 0) refuse('stop_missing'); // the 100 % stop must already cover it
        const lots = lotsOk(step.lots);
        const mark = await markMicro(m.symbol);
        const limit = b.priceToTicks(m, (mark * (BPS - bpsOk(step.slippageBps, MAX_SLIPPAGE_BPS))) / BPS, 'sell');
        return {
          instructions: [await b.marketOrder({ ...parties, symbol: m.symbol, side: 'sell', lots, limitTicks: limit, reduceOnly: false })],
          intent: base({ maxBaseLots: lots, reduceOnly: false, order: { side: 'sell', worstPriceTicks: limit } }),
        };
      }
      case 'reduce_short': {
        if (pos >= 0n) refuse('no_position');
        const lots = lotsOk(step.lots);
        if (lots > -pos) refuse('invalid_step');
        const mark = await markMicro(m.symbol);
        const limit = b.priceToTicks(m, ceilDiv(mark * (BPS + bpsOk(step.slippageBps, MAX_SLIPPAGE_BPS)), BPS), 'buy');
        return {
          instructions: [await b.marketOrder({ ...parties, symbol: m.symbol, side: 'buy', lots, limitTicks: limit, reduceOnly: true })],
          intent: base({ maxBaseLots: lots, order: { side: 'buy', worstPriceTicks: limit } }),
        };
      }
      case 'grid_stop':
      case 'close_position': {
        const gridStop = step.kind === 'grid_stop';
        const prefix = gridStop ? [await b.cancelAllOrders({ ...parties, symbol: m.symbol })] : [];
        const size = gridStop ? (await gridRead()).positions.find(p => p.symbol === m.symbol)?.lots ?? 0n : pos;
        if (size === 0n) return gridStop ? { instructions: prefix, intent: base({}) } : null;
        const short = size < 0n;
        const lots = lotsOk(short ? -size : size);
        let mark: bigint;
        try {
          mark = await markMicro(m.symbol);
        } catch (error) {
          if (gridStop && error instanceof StepRefused && error.reason === 'price_unusable') return { instructions: prefix, intent: base({}) };
          throw error;
        }
        const slip = bpsOk(step.slippageBps ?? 100, MAX_SLIPPAGE_BPS);
        const limit = short
          ? b.priceToTicks(m, ceilDiv(mark * (BPS + slip), BPS), 'buy')
          : b.priceToTicks(m, (mark * (BPS - slip)) / BPS, 'sell');
        return {
          instructions: [...prefix, await b.marketOrder({ ...parties, symbol: m.symbol, side: short ? 'buy' : 'sell', lots, limitTicks: limit, reduceOnly: true })],
          intent: base({ maxBaseLots: lots, order: { side: short ? 'buy' : 'sell', worstPriceTicks: limit } }),
        };
      }
      case 'place_stop': {
        if ('triggerTicks' in step) {
          const view = await gridRead();
          const size = view.positions.find(p => p.symbol === m.symbol)?.lots ?? 0n;
          if (!size || (size > 0n ? 'sell' : 'buy') !== step.side) return refuse('no_position');
          const limits = await deps.grid?.plan(agent.agentId);
          const buy = step.side === 'buy';
          const { markMicro: mark, asOfMs } = await readPrice(m.symbol, MAX_MARK_AGE_MS, false);
          if (asOfMs > now() + 5_000) return refuse('price_unusable'); // 5 s clock skew allowed (Fable re-check problem A)
          const tickMicro = BigInt(m.tickSize) * 10n ** BigInt(m.baseLotsDecimals);
          const trigger = step.triggerTicks;
          const execution = step.executionTicks;
          if (!limits || trigger !== (buy ? limits.stopUpperTicks : limits.stopLowerTicks) || execution <= 0n ||
              (buy ? trigger * tickMicro <= mark || execution < trigger ||
                execution > ceilDiv(trigger * (BPS + STOP_SLIPPAGE_BPS), BPS)
              : trigger * tickMicro >= mark || execution > trigger || execution < trigger * (BPS - STOP_SLIPPAGE_BPS) / BPS)) return refuse('invalid_step');
          return { instructions: [...await createCond(), await b.positionStop({ ...parties, feePayer: deps.feePayer, symbol: m.symbol,
            positionSide: buy ? 'short' : 'long', triggerTicks: trigger, executionTicks: execution })],
            intent: base({ maxBaseLots: size > 0n ? size : -size, gridCreateStopAccount: !trader.conditionalOrdersExists,
              stop: { tradeSide: step.side, triggerTicks: trigger, executionTicks: execution } }) };
        }
        if (pos >= 0n) refuse('no_position');
        const mark = await markMicro(m.symbol);
        const stop = await stopTicks(step.stopTriggerMicro, step.stopSlippageBps, mark);
        return {
          instructions: [
            ...(await createCond()),
            await b.positionStop({ ...parties, feePayer: deps.feePayer, symbol: m.symbol, positionSide: 'short', triggerTicks: stop.trigger, executionTicks: stop.execution }),
          ],
          intent: base({ maxBaseLots: -pos, stop: { tradeSide: 'buy', triggerTicks: stop.trigger, executionTicks: stop.execution } }),
        };
      }
      case 'cancel_orders':
        return { instructions: [await b.cancelAllOrders({ ...parties, symbol: m.symbol })], intent: base(agent.strategyId === 'grid' ? { gridCancel: 'all' } : {}) };
      case 'cancel_stops': {
        // Only this market's stops; another market's stop (the owner's own) is left alone.
        const indices = stopsInMarket(trader, m).slice(0, MAX_STOP_CANCELS_PER_TX);
        if (indices.length === 0) return null;
        const ixs: Instruction[] = [];
        for (const index of indices) ixs.push(await b.cancelStop({ ...parties, symbol: m.symbol, index }));
        return { instructions: ixs, intent: base(agent.strategyId === 'grid' ? { gridCancel: indices } : {}) };
      }
      case 'swap':
        return refuse('swap_unavailable'); // handled before planning; unreachable while no source exists
    }
  }

  async function execute(agent: AgentRecord, wallet: AgentWallet, step: Step | DcaAction, purpose: AgentTxPurpose, p: Plan,
    dcaCtx?: DcaStepContext): Promise<StepOutcome> {
    const price = deps.computeUnitPriceFor ? deps.computeUnitPriceFor(purpose, step) : deps.computeUnitPrice;
    if (price < 0n || price > MAX_COMPUTE_UNIT_PRICE) return { status: 'refused', reason: 'invalid_step' };
    // Simulate with a placeholder blockhash to size the compute limit; a failure sends and journals nothing.
    const probe = compileV0Message(deps.feePayer, [...computeBudgetInstructions(MAX_COMPUTE_UNIT_LIMIT, price), ...p.instructions], PLACEHOLDER_LIFETIME);
    if (probe.size > TX_SIZE_LIMIT) return { status: 'refused', reason: 'too_large' };
    let sim: Awaited<ReturnType<ChainRpc['simulate']>>;
    try {
      sim = await chain.simulate(unsignedWireBase64(probe.messageBytes));
    } catch {
      return { status: 'simulation_failed' };
    }
    if (!sim.ok || sim.unitsConsumed === null) return { status: 'simulation_failed' };
    // Headroom over the simulation: gate G9 (2026-12-05) saw a placement exceed simulated units x 1.2 + 20,000 on chain
    // (the book changed before landing; the first order of an inactive trader also activates it, about 137,000 CU).
    const unitLimit = Math.min(MAX_COMPUTE_UNIT_LIMIT, Math.ceil(sim.unitsConsumed * 1.5) + 50_000);
    const lifetime = await chain.latestBlockhash();
    const compiled = compileV0Message(deps.feePayer, [...computeBudgetInstructions(unitLimit, price), ...p.instructions], lifetime);
    if (compiled.size > TX_SIZE_LIMIT) return { status: 'refused', reason: 'too_large' };
    const attemptKey = messageHashHex(compiled.messageBytes);
    const t = new Date(now()).toISOString();
    try {
      const attempt: TxAttempt = {
        attemptKey, agentId: agent.agentId, purpose, intentId: p.intent.intentId, step: step.kind,
        blockhash: lifetime.blockhash, lastValidBlockHeight: lifetime.lastValidBlockHeight.toString(),
        feeBoundLamports: feeBoundLamports(2, unitLimit, price).toString(),
        signature: null, status: 'prepared', slot: null, error: null, createdAt: t, updatedAt: t,
      };
      if (dcaCtx) {
        // Futures DCA: the worker may persist its ledger with the prepared row (spec 5, worker contract).
        if (deps.dca?.prepare) await deps.dca.prepare(attempt, step as DcaAction);
        else await deps.executionStore.insertAttempt(attempt);
      } else if ('actionId' in step && deps.grid) await deps.grid.prepare(attempt, step as GridAction);
      else await deps.executionStore.insertAttempt(attempt);
    } catch (err) {
      // Another process holds an open attempt for this agent, or the same message was journaled already.
      if (err instanceof ExecutionStoreConflict) return { status: 'refused', reason: 'busy' };
      throw err;
    }
    let signed: Awaited<ReturnType<AgentSigner['signAgentTransaction']>>;
    try {
      let gridState: GridPlacementView | undefined;
      if (purpose === 'grid_place' && deps.grid) {
        const quote = await readPrice(agent.market, MAX_MARK_AGE_MS);
        gridState = { ...await withTimeout(deps.grid.read(agent.owner, agent.market, lastSlot.get(agent.agentId) ?? 0n), rpcMs), ...quote };
      }
      signed = await withTimeout(
        deps.signer.signAgentTransaction({ agentId: agent.agentId, wallet, purpose, intent: p.intent, message: compiled.messageBytes, attemptKey, ...(gridState ? { gridState } : {}) }),
        signerMs,
      );
    } catch (err) {
      // A late signature is never sent: only this call's result could reach the send below.
      const dcaDetail = err instanceof SignRefusedError && 'dcaReason' in err && typeof err.dcaReason === 'string' ? err.dcaReason : null;
      const reason: Refusal = dcaDetail !== null ? `dca:${dcaDetail}` : err instanceof SignRefusedError ? `sign_${err.reason}` : err instanceof StepRefused ? err.reason : err instanceof CallTimeout ? 'signer_timeout' : 'signer_error';
      try {
        await deps.executionStore.updateAttempt(attemptKey, 'prepared', { status: 'refused', error: reason });
      } catch (e) {
        if (!(e instanceof ExecutionStoreConflict)) throw e; // another process already settled it
      }
      return { status: 'refused', reason };
    }
    if (dcaCtx && isRiskAdding(purpose) && (!dcaCtx.flagOn() || deps.killSwitch())) {
      // Futures DCA (R27): the flag and the kill switch are read again right before a risk-adding send. The signature
      // is not journaled yet, so the signed bytes are discarded and never broadcast.
      const reason: Refusal = dcaCtx.flagOn() ? 'kill_switch' : 'strategy_disabled';
      try {
        await deps.executionStore.updateAttempt(attemptKey, 'prepared', { status: 'abandoned', error: reason });
      } catch (e) {
        if (!(e instanceof ExecutionStoreConflict)) throw e;
      }
      return { status: 'refused', reason };
    }
    // The signature is journaled BEFORE the send, so a crash can always be settled from the chain.
    let sending: TxAttempt;
    try {
      if (deps.beginSend) {
        // A timeout here leaves the commit unknown: nothing is sent, and the reconciler settles the row (CallTimeout).
        const fence = await withTimeout(deps.beginSend({ agentId: agent.agentId, decidedRevision: agent.controlRevision ?? 0, purpose,
          attemptKey, signature: signed.signature, updatedAt: new Date(now()).toISOString() }), rpcMs);
        if (!fence.ok) {
          // A control or a newer deployment won: the signed bytes are discarded, never broadcast.
          try {
            await deps.executionStore.updateAttempt(attemptKey, 'prepared', { status: 'abandoned', error: 'fence_' + fence.reason });
          } catch (e) {
            if (!(e instanceof ExecutionStoreConflict)) throw e;
          }
          return { status: 'refused', reason: `fence_${fence.reason}` };
        }
        const row = await deps.executionStore.getAttempt(attemptKey);
        if (!row || row.status !== 'sending' || row.signature !== signed.signature) return { status: 'refused', reason: 'busy' };
        sending = row;
      } else {
        sending = await deps.executionStore.updateAttempt(attemptKey, 'prepared', { status: 'sending', signature: signed.signature });
      }
    } catch (err) {
      // Another process abandoned this attempt before it was sent (audit NEW-2): send nothing.
      if (err instanceof ExecutionStoreConflict) return { status: 'refused', reason: 'busy' };
      throw err;
    }
    try {
      await chain.send(Buffer.from(signed.wire).toString('base64'));
    } catch {
      // The RPC may or may not have forwarded it: the chain decides below.
    }
    const r = await waitForSettlement(chain, signed.signature, lifetime.lastValidBlockHeight, deps.wait);
    const after = await applySettlement(sending, r);
    switch (after.status) {
      case 'confirmed':
        return { status: 'confirmed', signature: signed.signature, slot: BigInt(after.slot ?? '0'),
          ...(after.placed ? { placed: after.placed.map(p => ({ clientOrderId: BigInt(p.clientOrderId), orderSeq: BigInt(p.orderSeq) })) } : {}),
          ...(dcaCtx && after.transactionIndex !== undefined ? { transactionIndex: after.transactionIndex } : {}) };
      case 'failed_on_chain':
        return { status: 'failed_on_chain', signature: signed.signature };
      case 'expired':
        return { status: 'expired', signature: signed.signature };
      default:
        return { status: 'reconcile_pending', signature: signed.signature };
    }
  }

  async function runStepUnlocked(agentId: string, step: Step): Promise<StepOutcome> {
    try {
      const agent = await deps.store.getAgent(agentId);
      if (!agent) return refuse('not_found');
      if ('actionId' in step && (agent.strategyId !== 'grid' || !step.actionId || !deps.grid)) return refuse('invalid_step');
      if (step.kind === 'grid_stop' && agent.strategyId !== 'grid') return refuse('invalid_step');
      if (agent.strategyId === 'grid' && step.kind === 'place_stop' && !('triggerTicks' in step)) return refuse('invalid_step');
      if (agent.strategyId === 'grid' && !['place', 'cancel_by_id', 'grid_stop', 'cancel_orders', 'cancel_stops', 'place_stop'].includes(step.kind)) return refuse('invalid_step');
      const wallet = await deps.executionStore.getAgentWallet(agent.owner);
      if (!wallet || wallet.address !== agent.agentKey) return refuse('wallet_missing');
      const purpose = purposeOf(step);
      checkState(agent, purpose);
      if (!(await reconcileUnlocked(agentId))) return { status: 'reconcile_pending', signature: null };
      const trader = await readTrader(agentId, agent.owner);
      if (!trader.exists || trader.authority !== agent.owner) return refuse('trader_missing');
      if (trader.positionAuthority !== agent.agentKey) return refuse('delegate_missing');
      if (step.kind === 'swap') {
        if (!deps.swaps.available) return refuse('swap_unavailable');
        return refuse('swap_unavailable'); // a live swap source is not built yet (executor spec section 6)
      }
      const m = await deps.builders.market(agent.market);
      const p = await plan(step, agent, trader, m);
      if (p === null) return { status: 'skipped', reason: 'nothing_to_do' };
      return await execute(agent, wallet, step, purpose, p);
    } catch (err) {
      if (err instanceof SignRefusedError) return { status: 'refused', reason: `sign_${err.reason}` };
      if (err instanceof RangeError) return { status: 'refused', reason: 'invalid_step' };
      if (err instanceof StepRefused) return { status: 'refused', reason: err.reason };
      if (err instanceof CallTimeout) return { status: 'refused', reason: 'busy' };
      throw err;
    }
  }

  /**
   * Futures DCA: the transaction for one engine action (docs/specs/futures-dca.md sections 5.5 and 6). It decides no
   * size, price or trigger: the engine gives them and the DCA signer re-checks them on its own reads. The chain view
   * only guards what the action assumes (an empty market for the open, the exact position for an exit).
   */
  async function planDca(action: DcaAction, agent: AgentRecord, m: AgentMarket, ctx: DcaStepContext): Promise<Plan> {
    const b = deps.builders;
    const dcaDeps = deps.dca;
    if (!dcaDeps) return refuse('dca_unavailable');
    const parties = { owner: agent.owner, agent: agent.agentKey };
    const floor = lastSlot.get(agent.agentId) ?? 0n;
    // A failed or lagging read is tried once more after a short pause before the step is refused (operator, 2026-12-07)
    const readOnce = () => withTimeout(dcaDeps.chain(agent.owner, m.symbol, floor), rpcMs)
      .then((v) => (v.observedSlot < floor ? null : v), () => null);
    let view = await readOnce();
    if (!view) {
      const pause = dcaDeps.readRetryMs ?? DCA_READ_RETRY_MS;
      if (pause > 0) await new Promise((r) => setTimeout(r, pause));
      view = await readOnce();
    }
    if (!view) return refuse('dca_unavailable');
    const payload = { deploymentId: ctx.deploymentId, agentId: agent.agentId, action };
    const intent = (over: Partial<AgentIntent>): AgentIntent => ({
      intentId: action.actionId, market: m.symbol, maxBaseLots: 0n, reduceOnly: true, order: null, stop: null, dca: payload, ...over,
    });
    const pos = view.position.lots;
    const abs = pos < 0n ? -pos : pos;
    const ticks = (v: bigint): bigint => (v > 0n && v < 1n << 63n ? v : refuse('invalid_step'));
    // The DCA view is the one atomic read this step relies on; a lagging node makes the simulation fail, never a send.
    const createCond = async (): Promise<Instruction[]> =>
      view.conditionalAccountExists ? [] : [await b.createConditionalOrdersAccount({ ...parties, feePayer: deps.feePayer })];
    const live = (o: { lastValidSlot: bigint | null }) => o.lastValidSlot === null || o.lastValidSlot >= view.observedSlot;
    const samePosition = (sequence: number) => {
      if (pos === 0n) refuse('no_position');
      if (view.position.sequence !== sequence) refuse('position_changed');
    };
    switch (action.kind) {
      case 'dca_open': {
        // The base is never sent without its bracket, and never into a market that is not empty (spec 6).
        const marketOrders = view.orders.some((o) => o.symbol === m.symbol && live(o));
        const activeLeg = view.conditionals.some((c) => c.greater.active || c.less.active);
        if (pos !== 0n) refuse('position_exists');
        if (marketOrders || activeLeg) refuse('market_not_empty');
        const lots = lotsOk(action.baseLots);
        const limit = ticks(action.limitTicks);
        const positionSide = action.side === 'buy' ? 'long' : 'short';
        return {
          instructions: [
            ...(await createCond()),
            await b.marketOrder({ ...parties, symbol: m.symbol, side: action.side, lots, limitTicks: limit, reduceOnly: false }),
            await b.positionBracket({ ...parties, feePayer: deps.feePayer, symbol: m.symbol, positionSide,
              takeProfit: { triggerTicks: ticks(action.bracket.takeProfit.triggerTicks), executionTicks: ticks(action.bracket.takeProfit.executionTicks) },
              stopLoss: { triggerTicks: ticks(action.bracket.stopLoss.triggerTicks), executionTicks: ticks(action.bracket.stopLoss.executionTicks) } }),
          ],
          intent: intent({ maxBaseLots: lots, reduceOnly: false, order: { side: action.side, worstPriceTicks: limit } }),
        };
      }
      case 'dca_place': {
        if (pos === 0n) refuse('no_position');
        if (action.orders.length === 0) refuse('invalid_step');
        const side = action.orders[0]!.side;
        // Adds only ever grow the open position: a long's adds buy, a short's sell.
        if ((pos > 0n ? 'buy' : 'sell') !== side || action.orders.some((o) => o.side !== side)) refuse('invalid_step');
        let total = 0n;
        let worst = 0n;
        for (const o of action.orders) {
          lotsOk(o.lots);
          ticks(o.priceTicks);
          if (o.lastValidSlot <= view.observedSlot) refuse('invalid_step');
          total += o.lots;
          if (worst === 0n || (side === 'buy' ? o.priceTicks > worst : o.priceTicks < worst)) worst = o.priceTicks;
        }
        return {
          instructions: await Promise.all(action.orders.map((order) => b.postOnly({ ...parties, symbol: m.symbol, order }))),
          intent: intent({ maxBaseLots: total, reduceOnly: false, order: { side, worstPriceTicks: worst } }),
        };
      }
      case 'rebracket': {
        if (pos === 0n) refuse('no_position');
        const ixs: Instruction[] = [...(await createCond())];
        if (action.cancelIndex !== null) {
          if (!view.conditionals.some((c) => c.index === action.cancelIndex)) refuse('invalid_step');
          ixs.push(await b.cancelStop({ ...parties, symbol: m.symbol, index: action.cancelIndex }));
        }
        ixs.push(await b.positionBracket({ ...parties, feePayer: deps.feePayer, symbol: m.symbol, positionSide: pos > 0n ? 'long' : 'short',
          takeProfit: { triggerTicks: ticks(action.bracket.takeProfit.triggerTicks), executionTicks: ticks(action.bracket.takeProfit.executionTicks) },
          stopLoss: { triggerTicks: ticks(action.bracket.stopLoss.triggerTicks), executionTicks: ticks(action.bracket.stopLoss.executionTicks) } }));
        return { instructions: ixs, intent: intent({ maxBaseLots: abs }) };
      }
      case 'dca_stop': {
        samePosition(action.positionSequence);
        const long = pos > 0n;
        const trigger = ticks(action.triggerTicks);
        const execution = ticks(action.executionTicks);
        return {
          instructions: [...(await createCond()), await b.positionStop({ ...parties, feePayer: deps.feePayer, symbol: m.symbol,
            positionSide: long ? 'long' : 'short', triggerTicks: trigger, executionTicks: execution })],
          intent: intent({ maxBaseLots: abs, stop: { tradeSide: long ? 'sell' : 'buy', triggerTicks: trigger, executionTicks: execution } }),
        };
      }
      case 'dca_exit': {
        // Exactly one reduce-only IOC for the full chain size (numBaseLots = minBaseLotsToFill, R66); no cancel.
        samePosition(action.positionSequence);
        if (lotsOk(action.lots) !== abs) refuse('position_changed');
        const side = pos > 0n ? 'sell' : 'buy';
        let limit: bigint;
        if (action.worstPriceTicks !== null) limit = ticks(action.worstPriceTicks);
        else {
          // The executor's close guard: mark at most 5 minutes old, within 2 % of the oracle, 100 bps.
          const mark = await markMicro(m.symbol);
          const slip = 100n;
          limit = side === 'buy' ? b.priceToTicks(m, ceilDiv(mark * (BPS + slip), BPS), 'buy') : b.priceToTicks(m, (mark * (BPS - slip)) / BPS, 'sell');
        }
        return {
          instructions: [await b.marketOrder({ ...parties, symbol: m.symbol, side, lots: abs, limitTicks: limit, reduceOnly: true })],
          intent: intent({ maxBaseLots: abs, order: { side, worstPriceTicks: limit } }),
        };
      }
      case 'cancel_adds': {
        if (action.mode === 'all') return { instructions: [await b.cancelAllOrders({ ...parties, symbol: m.symbol })], intent: intent({}) };
        if (action.orders.length === 0) refuse('invalid_step');
        return { instructions: [await b.cancelById({ ...parties, symbol: m.symbol, orders: action.orders })], intent: intent({ cancelIds: action.orders }) };
      }
      case 'cancel_legs': {
        if (action.indices.length === 0 || action.indices.length > MAX_STOP_CANCELS_PER_TX) refuse('invalid_step');
        const ixs: Instruction[] = [];
        for (const { index, sequenceNumber } of action.indices) {
          // The index must still hold the conditional the engine means (its own sequence number, R41).
          if (!view.conditionals.some((c) => c.index === index && c.sequenceNumber === sequenceNumber)) refuse('position_changed');
          ixs.push(await b.cancelStop({ ...parties, symbol: m.symbol, index }));
        }
        return { instructions: ixs, intent: intent({}) };
      }
    }
  }

  async function runDcaStepUnlocked(agentId: string, action: DcaAction, ctx: DcaStepContext): Promise<StepOutcome> {
    try {
      const agent = await deps.store.getAgent(agentId);
      if (!agent) return refuse('not_found');
      // Strategy isolation (spec 6, R21): DCA actions only for a futures-dca agent.
      if (agent.strategyId !== 'futures-dca' || !action.actionId || !ctx.deploymentId) return refuse('invalid_step');
      if (!deps.dca) return refuse('dca_unavailable');
      const wallet = await deps.executionStore.getAgentWallet(agent.owner);
      if (!wallet || wallet.address !== agent.agentKey) return refuse('wallet_missing');
      const purpose = dcaPurposeOf(action.kind);
      checkState(agent, purpose);
      if (isRiskAdding(purpose) && !ctx.flagOn()) return refuse('strategy_disabled');
      if (!(await reconcileUnlocked(agentId))) return { status: 'reconcile_pending', signature: null };
      const trader = await readTrader(agentId, agent.owner);
      if (!trader.exists || trader.authority !== agent.owner) return refuse('trader_missing');
      if (trader.positionAuthority !== agent.agentKey) return refuse('delegate_missing');
      const m = await deps.builders.market(agent.market);
      const p = await planDca(action, agent, m, ctx);
      return await execute(agent, wallet, action, purpose, p, ctx);
    } catch (err) {
      if (err instanceof SignRefusedError) return { status: 'refused', reason: `sign_${err.reason}` };
      if (err instanceof RangeError) return { status: 'refused', reason: 'invalid_step' };
      if (err instanceof StepRefused) return { status: 'refused', reason: err.reason };
      if (err instanceof CallTimeout) return { status: 'refused', reason: 'busy' };
      throw err;
    }
  }

  return {
    runDcaStep: (agentId, action, ctx) => locked(agentId, () => runDcaStepUnlocked(agentId, action, ctx)),
    runStep: (agentId, step) => locked(agentId, () => runStepUnlocked(agentId, step)),
    reconcile: (agentId) => locked(agentId, () => reconcileUnlocked(agentId)),
    flatten: (agentId, opts) =>
      locked(agentId, () => flattenUnlocked(agentId, opts).catch((err: unknown) => {
        // A timed-out read: nothing is known, so report everything as possibly open.
        if (err instanceof CallTimeout) return { done: false, open: { position: true, spot: true, stops: true }, stoppedAt: null, outcome: { status: 'refused', reason: 'busy' } } as FlattenResult;
        throw err;
      })),
  };

  async function flattenUnlocked(agentId: string, opts: { readonly restingOrders: boolean; readonly slippageBps: number }): Promise<FlattenResult> {
    const agent = await deps.store.getAgent(agentId);
    if (!agent) return { done: false, open: { position: false, spot: false, stops: false }, stoppedAt: null, outcome: { status: 'refused', reason: 'not_found' } };
    const read = async () => {
      const t = await readTrader(agentId, agent.owner);
      const m = await deps.builders.market(agent.market);
      if (agent.strategyId === 'grid') {
        if (!deps.grid) throw new CallTimeout();
        const view = await withTimeout(deps.grid.chain(agent.owner, m.symbol, lastSlot.get(agentId) ?? 0n), rpcMs);
        if (view.owner !== agent.owner || view.delegate !== agent.agentKey || view.market !== m.symbol) throw new CallTimeout();
        return { position: view.positions.some(p => p.symbol === m.symbol && p.lots !== 0n), spot: false,
          orders: view.orders.some(o => o.symbol === m.symbol && (o.lastValidSlot === null || o.lastValidSlot >= view.observedSlot)),
          stops: stopsInMarket(t, m).length > 0 };
      }
      return { position: positionOf(t, m) !== 0n, spot: t.spotCollateral.size > 0, stops: stopsInMarket(t, m).length > 0 };
    };
    const sequence: Step[] = agent.strategyId === 'grid' ? [
      { kind: 'grid_stop', slippageBps: opts.slippageBps },
      { kind: 'cancel_stops' },
    ] : [
      ...(opts.restingOrders ? [{ kind: 'cancel_orders' } as const] : []),
      { kind: 'close_position', slippageBps: opts.slippageBps },
      { kind: 'cancel_stops' },
    ];
    let open = await read();
    // Keep the hedge: no swap step exists yet, so with spot held, closing the short would leave the spot
    // unhedged. Refuse whatever the swap source says until the swap step is built (audit D2).
    if (open.spot) {
      return { done: false, open, stoppedAt: 'swap', outcome: { status: 'refused', reason: 'swap_unavailable' } };
    }
    for (const step of sequence) {
      const outcome = await runStepUnlocked(agentId, step);
      if (outcome.status !== 'confirmed' && outcome.status !== 'skipped') {
        return { done: false, open: await read(), stoppedAt: step.kind, outcome };
      }
      open = await read();
      // A confirmed close that left the position open (a partial or voided fill): keep the stops (audit D1).
      if ((step.kind === 'close_position' && open.position) || (step.kind === 'grid_stop' && (open.position || open.orders))) return { done: false, open, stoppedAt: step.kind, outcome };
    }
    const done = !open.position && !open.spot && !open.stops;
    return { done, open, stoppedAt: done ? null : 'cancel_stops', outcome: null };
  }
}
