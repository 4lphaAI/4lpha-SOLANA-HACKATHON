// Futures DCA runtime assembly (docs/specs/futures-dca.md sections 5 to 7): the one place where the worker's sources,
// the executor and the DCA signer checks are put together. Live (dca-live-sources.ts) and the offline end-to-end
// tests build it from the same function; they differ only in the network edges they hand in (Phoenix reads, the
// chain RPC, Privy, the fee payer). FULL-CHAIN ITEM: nothing here decides a number; it only routes.
import type { ChainRpc, WaitOptions } from '../../src/chain/sender.ts';
import type { Market } from '../../src/domain/markets.ts';
import { dcaJournalOutcome, dcaStepOutcome } from '../../src/executor/dca-outcome.ts';
import { createAgentExecutor, type AgentExecutor, type BeginSend, type MarkSource } from '../../src/executor/executor.ts';
import { unavailableSwapSource } from '../../src/executor/swap.ts';
import { createDcaSignerChecks, type DcaDeployment, type DcaInspect, type DcaMarkBucket, type DcaSignerChecks, type DcaSignerReads } from '../../src/signer/privy/dca.ts';
import type { FeePayer } from '../../src/signer/privy/fee-payer.ts';
import type { PrivyApi } from '../../src/signer/privy/privy-client.ts';
import { createPrivyAgentSigner, type PrivySignerConfig } from '../../src/signer/privy/signer.ts';
import type { TransactionInspector } from '../../src/signer/privy/types.ts';
import type { DcaSignerStore } from '../../src/store/dca-signer.ts';
import type { DcaFrame, DcaJournalOutcome } from '../../src/store/dca-execution.ts';
import type { ExecutionStore, TxAttempt } from '../../src/store/execution.ts';
import type { AgentRecord, AgentState } from '../../src/store/types.ts';
import { checkDcaCaps } from '../../src/strategies/futures-dca/caps.ts';
import { DCA_PLATFORM_CAP_MICRO, dcaUnitPrice } from '../../src/strategies/futures-dca/config.ts';
import { PROTECTIVE_UNIT_PRICE } from '../../src/strategies/grid/config.ts';
import type {
  DcaAction, DcaChainView, DcaMark, DcaOrderRecord, DcaPositionRecord, DcaTrade, DcaWants,
} from '../../src/strategies/futures-dca/io.ts';
import { planRound } from '../../src/strategies/futures-dca/plan.ts';
import type { AgentBuilders } from '../../src/venue/phoenix/agent-builders.ts';
import type { TraderReader } from '../../src/venue/phoenix/chain-trader.ts';
import type { VenueMarket } from '../../src/venue/phoenix/types.ts';
import type { DcaRuntimeSources } from './dca-worker.ts';
import { WorkerRefusal } from './grid-plan.ts';

/** The Phoenix reads of one deployment (owner and market fixed). Each call returns complete evidence or throws. */
export interface DcaVenue {
  /** One atomic chain read at or after `minSlot`, with the trader's position authority at that slot. */
  chain(minSlot: bigint): Promise<DcaChainView & { readonly delegate: string }>;
  mark(): Promise<DcaMark>;
  /** Native mark buckets overlapping [fromMs, toMs) (the signer's B6 proof). */
  markHistory(fromMs: number, toMs: number): Promise<readonly DcaMarkBucket[]>;
  /** Trade history v2 after the cursor (the worker), with the keys of rows that would not parse. */
  tradesAfter(cursor: string | null): Promise<{ readonly rows: readonly DcaTrade[]; readonly complete: boolean; readonly cursor: string | null; readonly unparsed: readonly string[] }>;
  /** Every trade at or after `sinceSlot`, paged to completion (the signer). */
  tradesSince(sinceSlot: bigint): Promise<readonly DcaTrade[]>;
  positions(q: { readonly positionIds: readonly string[]; readonly sinceSlot: bigint | null }): Promise<readonly DcaPositionRecord[]>;
  orderRows(q: {
    readonly instructions: readonly { readonly slot: bigint; readonly slotIndex: number | null; readonly instructionIndex: number }[];
    readonly orderSeqs: readonly bigint[];
    readonly clientOrderIds: readonly bigint[];
  }): Promise<readonly DcaOrderRecord[]>;
  /** Scoped collateral history after the deploy coordinates (spec 3.7). */
  externalFlow(): Promise<boolean>;
  /** Phoenix's market facts for caps and maintenance (status, open interest, tiers). */
  venueMarket(): Promise<VenueMarket>;
}

export interface DcaRuntimeEdges {
  readonly venue: DcaVenue;
  readonly deployment: DcaDeployment;
  /** The agent's Privy wallet address (the position authority) and its Privy wallet id. */
  readonly agentKey: string;
  readonly walletId: string;
  readonly executorChain: ChainRpc;
  readonly builders: AgentBuilders;
  readonly traders: TraderReader;
  readonly marks: MarkSource;
  /** Placed add identities and the confirmed transaction's block index (dca-confirmation.ts). */
  readonly confirmation: {
    placed(attempt: TxAttempt, owner: string, market: Market): Promise<readonly { readonly clientOrderId: bigint; readonly orderSeq: bigint }[]>;
    transactionIndex(signature: string, slot: bigint): Promise<number | null>;
  };
  readonly privy: PrivyApi;
  readonly feePayer: FeePayer;
  readonly signerConfig: PrivySignerConfig;
  /** The legacy inspector: never consulted for a DCA purpose, required by the signer's shape. */
  readonly legacyInspector: TransactionInspector;
  readonly inspect: DcaInspect;
  readonly executionStore: ExecutionStore;
  readonly signerStore: DcaSignerStore;
  /** The agent's state as the plane sees it (from the worker's frame in standalone mode). */
  readonly agentState: () => AgentState;
  /** The operator's or owner's stop request (a durable owner stop for the signer, spec 6). */
  readonly ownerStop: () => boolean;
  /** Allocations of other active agents in this market (caps exclude this agent, R4). */
  readonly otherAllocationsMicro: () => Promise<bigint>;
  readonly killSwitch: () => boolean;
  readonly flagOn: () => boolean;
  /**
   * Hosted agent mode: the plane's agent row as last read (its generation and control revision feed the send fence),
   * and the fence itself (owner-ops beginSend, as the Grid agent worker). Absent in standalone mode.
   */
  readonly row?: () => AgentRecord | null;
  readonly beginSend?: BeginSend;
  /** Test seam only: the file journal is write-through over a memory store (as the Grid worker). */
  readonly allowMemoryStore: boolean;
  readonly computeUnitPrice?: bigint;
  readonly wait?: WaitOptions;
  readonly timeouts?: { readonly rpcMs?: number; readonly signerMs?: number };
  readonly now?: () => number;
}

export interface DcaRuntime {
  readonly sources: DcaRuntimeSources;
  readonly checks: DcaSignerChecks;
  readonly executor: AgentExecutor;
  readonly agent: () => AgentRecord;
}

/** The signer's own reads, from the same Phoenix edges (never the engine's ledger, spec 6). */
export function signerReads(e: DcaRuntimeEdges): DcaSignerReads {
  const { venue, deployment: d } = e;
  const same = (owner: string, market: string) => {
    if (owner !== d.owner || market !== d.market) throw new Error('foreign signer read');
  };
  return {
    async chain(owner, market) {
      same(owner, market);
      return venue.chain(0n);
    },
    async mark(market) {
      if (market !== d.market) throw new Error('foreign mark');
      return venue.mark();
    },
    async markHistory(market, fromMs, toMs) {
      if (market !== d.market) throw new Error('foreign mark history');
      return venue.markHistory(fromMs, toMs);
    },
    async trades(owner, market, sinceSlot) {
      same(owner, market);
      return (await venue.tradesSince(sinceSlot)).filter((t) => t.symbol === market);
    },
    async positions(owner, market, q) {
      same(owner, market);
      return venue.positions(q);
    },
    async orderHistory(owner, market, q) {
      same(owner, market);
      return venue.orderRows({ instructions: q.instructions, orderSeqs: [], clientOrderIds: q.clientOrderIds });
    },
    async externalFlow(owner, after) {
      if (owner !== d.owner || after.slot !== d.deploySlot || after.transactionIndex !== d.deployTransactionIndex) throw new Error('foreign flow read');
      return venue.externalFlow();
    },
    async caps(market) {
      if (market !== d.market) throw new Error('foreign caps');
      const vm = await venue.venueMarket();
      if (vm.openInterestLots === null) throw new Error('open interest unknown');
      return {
        platformCapMicro: DCA_PLATFORM_CAP_MICRO[d.market as Market],
        platformUsedExcludingAgentMicro: await e.otherAllocationsMicro(),
        openInterestHeadroomLots: vm.openInterestCapLots - vm.openInterestLots,
        marketActive: vm.status === 'active',
      };
    },
    async ownerStopRequested(agentId) {
      if (agentId !== d.agentId) throw new Error('foreign agent');
      return e.ownerStop();
    },
  };
}

const ALL_STATUSES = ['prepared', 'refused', 'sending', 'confirmed', 'failed_on_chain', 'expired', 'unknown', 'abandoned'] as const;

/**
 * A DCA step that threw inside the executor before it journaled anything (spec 7, operator 2026-12-08, as Grid): the
 * executor journals every attempt before it signs, so with no row for the action nothing was signed or sent, and the
 * action is reported failed ('abandoned') for the engine's normal retry instead of halting the worker. Returns null
 * (the worker halts, as before) when the error is a deliberate refusal (an identity guard), the journal cannot be read,
 * or any row for the action exists, because its outcome is not known there.
 */
export async function unjournaledDcaOutcome(journal: Pick<ExecutionStore, 'listAttempts'>, agentId: string, actionId: string,
  error: unknown): Promise<DcaJournalOutcome | null> {
  if (error instanceof WorkerRefusal) return null;
  let rows: readonly TxAttempt[];
  try {
    rows = await journal.listAttempts({ agentId, statuses: ALL_STATUSES });
  } catch {
    return null;
  }
  if (rows.some((a) => a.intentId === actionId)) return null;
  return { outcome: { kind: 'failed', actionId, reason: 'abandoned' }, confirmedSlot: null };
}

export function assembleDcaRuntime(e: DcaRuntimeEdges): DcaRuntime {
  const d = e.deployment;
  if (e.feePayer.address === d.owner || e.feePayer.address === e.agentKey) throw new Error('Fee payer must be separate');
  const agent = (): AgentRecord => {
    const base: AgentRecord = {
      agentId: d.agentId, owner: d.owner, agentKey: e.agentKey, portfolioIndex: 0, subaccountIndex: 0, market: d.market as Market,
      strategyId: 'futures-dca', state: e.agentState(), preset: 'custom', params: {}, depositedMicro: d.amountMicro, heldReason: null,
      createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), startedAt: null, stoppedAt: null,
    };
    // Hosted: the plane row's identity, generation and control revision, with the merged state (as the Grid agent worker).
    const row = e.row?.();
    if (row && (row.agentId !== d.agentId || row.owner !== d.owner || row.agentKey !== e.agentKey || row.strategyId !== 'futures-dca')) {
      throw new WorkerRefusal('agent row mismatch');
    }
    return row ? { ...row, state: e.agentState() } : base;
  };
  const agents = { kind: e.executionStore.kind, async getAgent(id: string): Promise<AgentRecord | null> { return id === d.agentId ? agent() : null; } };
  const checks = createDcaSignerChecks({
    store: e.signerStore, reads: signerReads(e), deployment: async (id) => (id === d.agentId ? d : null), executionStore: e.executionStore,
    inspect: e.inspect, killSwitch: e.killSwitch, flagOn: e.flagOn, ...(e.now ? { now: e.now } : {}),
  });
  const signer = createPrivyAgentSigner({
    privy: e.privy, feePayer: e.feePayer, inspector: e.legacyInspector, dca: checks, executionStore: e.executionStore, agents,
    chain: e.executorChain, killSwitch: e.killSwitch, config: e.signerConfig, ...(e.now ? { now: e.now } : {}),
  });
  const executor = createAgentExecutor({
    store: agents, executionStore: e.executionStore, signer, builders: e.builders, traders: e.traders, chain: e.executorChain, marks: e.marks,
    swaps: unavailableSwapSource, feePayer: e.feePayer.address, computeUnitPrice: e.computeUnitPrice ?? PROTECTIVE_UNIT_PRICE,
    computeUnitPriceFor: (purpose, step) => dcaUnitPrice(purpose, step), killSwitch: e.killSwitch,
    allowMemoryStore: e.allowMemoryStore, ...(e.wait ? { wait: e.wait } : {}), ...(e.timeouts ? { timeouts: e.timeouts } : {}), ...(e.now ? { now: e.now } : {}),
    ...(e.beginSend ? { beginSend: e.beginSend } : {}),
    dca: {
      async chain(owner, market, minContextSlot) {
        if (owner !== d.owner || market !== d.market) throw new WorkerRefusal('foreign executor read');
        return e.venue.chain(minContextSlot);
      },
      placed: async (attempt, owner, market) => [...(await e.confirmation.placed(attempt, owner, market))],
      transactionIndex: (signature, slot) => e.confirmation.transactionIndex(signature, slot),
    },
  });
  const ctx = { deploymentId: d.deploymentId, flagOn: e.flagOn };

  /**
   * The journal outcome of an action: reconcile first (a timeout is not a failure), then read its attempt. An
   * executor refusal that happened before any journal row existed (too_large, market_not_empty, strategy_disabled)
   * lives only in the frame's `immediate` outcome: with no row for the action, that saved outcome is the action's
   * outcome, so the engine sees the refusal and its reason (audit F11).
   */
  async function attempt(actionId: string, frame: DcaFrame): Promise<DcaJournalOutcome> {
    await executor.reconcile(d.agentId);
    const rows = await e.executionStore.listAttempts({ agentId: d.agentId, statuses: ['prepared', 'refused', 'sending', 'confirmed', 'failed_on_chain', 'expired', 'unknown', 'abandoned'] });
    const mine = rows.filter((r) => r.intentId === actionId);
    // The newest attempt for the action decides (a retried send is a new message under the same intent).
    let a = mine.sort((x, y) => (x.createdAt < y.createdAt ? -1 : x.createdAt > y.createdAt ? 1 : 0)).at(-1) ?? null;
    if (!a) {
      const saved = frame.immediate;
      if (saved && 'actionId' in saved.outcome && saved.outcome.actionId === actionId) return saved;
    }
    // audit F5: a transaction index that could not be read at confirmation is read again (it joins trades whose
    // signature Phoenix leaves null, and proves a zero fill); one failed block read never loses it for good
    if (a && a.status === 'confirmed' && (a.transactionIndex === null || a.transactionIndex === undefined) && a.signature && a.slot !== null) {
      const index = await e.confirmation.transactionIndex(a.signature, BigInt(a.slot)).catch(() => null);
      if (index !== null) {
        try {
          a = await e.executionStore.updateAttempt(a.attemptKey, 'confirmed', { transactionIndex: index });
        } catch {
          a = { ...a, transactionIndex: index }; // another process wrote it first; use the value read
        }
      }
    }
    return { outcome: dcaJournalOutcome(a), confirmedSlot: a?.status === 'confirmed' && a.slot !== null ? BigInt(a.slot) : null };
  }

  const sources: DcaRuntimeSources = {
    async chain(minSlot) {
      const v = await e.venue.chain(minSlot);
      // The account must still be delegated to this agent key while the agent runs (the final watch may see the owner).
      if (e.agentState() !== 'stopped' && v.delegate !== e.agentKey) throw new Error('delegate mismatch');
      return v;
    },
    mark: () => e.venue.mark(),
    trades: (cursor) => e.venue.tradesAfter(cursor),
    positions: (w: DcaWants) => e.venue.positions({ positionIds: w.positionIds, sinceSlot: w.positionsSinceSlot }),
    orderHistory: (w: DcaWants) => e.venue.orderRows({ instructions: w.orderRows, orderSeqs: w.orderSeqs, clientOrderIds: [] }),
    externalFlow: () => e.venue.externalFlow(),
    signerState: () => checks.state(d.agentId),
    async caps(capitalMicro, markTicks, otherUsedMicro) {
      const vm = await e.venue.venueMarket();
      let plan;
      try {
        plan = planRound(d.facts, { side: d.side, leverage: d.leverage, shape: d.shape, capitalMicro, anchorTicks: markTicks });
      } catch {
        return false;
      }
      return checkDcaCaps({ market: d.market as Market, plan, venueMarket: vm, platformUsedMicro: otherUsedMicro }).length === 0;
    },
    async execute(action: DcaAction, frame: DcaFrame): Promise<DcaJournalOutcome> {
      const r = await executor.runDcaStep(d.agentId, action, ctx);
      return { outcome: dcaStepOutcome(action, r), confirmedSlot: r.status === 'confirmed' ? r.slot : r.status === 'skipped' ? frame.observedSlot : null };
    },
    attempt: (actionId, frame) => attempt(actionId, frame),
    unjournaled: (actionId, error) => unjournaledDcaOutcome(e.executionStore, d.agentId, actionId, error),
    clearHold: async () => { await checks.clearNetLossHold(d.deploymentId); },
  };
  return { sources, checks, executor, agent };
}
