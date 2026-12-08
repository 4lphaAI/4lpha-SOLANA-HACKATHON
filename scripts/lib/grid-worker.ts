import { isDeepStrictEqual, parseArgs } from 'node:util';
import { readFileSync, renameSync, unlinkSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { address, createSolanaRpc } from '@solana/kit';
import { decodeTrader, getPhoenixProgramAddress } from '@ellipsis-labs/rise';
import pg from 'pg';
import { loadConfig, type PlaneConfig } from '../../src/config/env.ts';
import { createChainRpc } from '../../src/chain/sender.ts';
import { createAgentExecutor, type AgentExecutor, type BeginSend, type MarkSource, type StepOutcome } from '../../src/executor/executor.ts';
import { gridJournalOutcome, gridStepOutcome } from '../../src/executor/grid-outcome.ts';
import { unavailableSwapSource } from '../../src/executor/swap.ts';
import { formatScaled, parseScaled } from '../../src/lib/decimal.ts';
import { createPrivyApi } from '../../src/signer/privy/privy-client.ts';
import { createPrivyAgentSigner } from '../../src/signer/privy/signer.ts';
import { loadFeePayer } from '../../src/signer/privy/fee-payer.ts';
import { ExecutionStoreConflict, OPEN_STATUSES, createMemoryExecutionStore, type ExecutionStore, type TxAttempt } from '../../src/store/execution.ts';
import { createPostgresExecutionStore } from '../../src/store/execution-postgres.ts';
import { prepareGridDecision } from '../../src/store/grid-execution.ts';
import { createPostgresStore, SCHEMA_SQL, toOperation, type OperationRow } from '../../src/store/postgres.ts';
import { StoreConflictError, type AgentRecord, type AgentState, type OperationRecord, type Store } from '../../src/store/types.ts';
import type { OwnerOpsStore } from '../../src/store/owner-ops.ts';
import { createPostgresOwnerOps } from '../../src/store/owner-ops-postgres.ts';
import { requestPause, requestResume, requestStop } from '../../src/workers/control.ts';
import type { AgentWallet } from '../../src/signer/privy/types.ts';
import type { Market } from '../../src/domain/markets.ts';
import type { GridPhase } from '../../src/strategies/grid/engine.ts';
import { gridUnitPrice, MAX_MARK_AGE_MS, PROTECTIVE_UNIT_PRICE } from '../../src/strategies/grid/config.ts';
import type { GridNormalizedDraft } from '../../src/strategies/grid/validate.ts';
import { createReadClient, createRisePhoenixReader } from '../../src/venue/phoenix/reader.ts';
import { createAccountRpc, createChainTraderReader } from '../../src/venue/phoenix/chain-trader.ts';
import { createAgentBuilders } from '../../src/venue/phoenix/agent-builders.ts';
import { createPhoenixInspector } from '../../src/venue/phoenix/inspect.ts';
import { createGridReader } from '../../src/venue/phoenix/grid-reader.ts';
import { createGridChainReader, type GridAccountRead, type GridAccountView } from '../../src/venue/phoenix/grid-chain.ts';
import { agentLedgerKey, fileGridLedger, gridPlanJson, memoryGridLedger, renameJournal, retryableRename, postgresGridLedger, watchComplete, type GridLedgerStore, type GridSession } from '../../src/workers/grid-ledger.ts';
import { equityText, FUTURE_MARK_MS, haltGrid, haltMessage, requestGrid, startGrid, tickGrid, workerState, type GridDeps, type GridFrame, type GridRequest, type GridWorkerState, type JournalOutcome } from '../../src/workers/grid.ts';
import { acquireJournalLock, openFileJournal, SmokeRefusal, solscan } from './executor-smoke.ts';
import { approvedDraft, rebuildPlan, WorkerRefusal } from './grid-plan.ts';

export function gridArgs(args: string[]) {
  const { values: v } = parseArgs({ args, options: {
    ticks: { type: 'string' }, plan: { type: 'string' }, owner: { type: 'string' }, 'agent-wallet': { type: 'string' },
    'start-slot': { type: 'string' }, 'tick-seconds': { type: 'string', default: '15' }, live: { type: 'boolean', default: false },
  } });
  if (!v.plan || !v.owner || !v['agent-wallet']?.trim() || !/^[1-9]\d{0,19}$/.test(v['start-slot'] ?? '')) {
    throw new WorkerRefusal('Supply --plan=<normalized.json> --owner=<address> --agent-wallet=<id> --start-slot=<deploy slot>');
  }
  const interval = Number(v['tick-seconds']) * 1000;
  if (!Number.isSafeInteger(interval) || interval < 1000 || interval > 2147483647) throw new WorkerRefusal('Invalid tick interval');
  const ticks = v.ticks === undefined ? null : Number(v.ticks);
  if (ticks !== null && (v.live || !/^[1-9]\d*$/.test(v.ticks!) || !Number.isSafeInteger(ticks))) {
    throw new WorkerRefusal('--ticks requires a positive integer and dry mode');
  }
  return { ticks, live: v.live, owner: String(address(v.owner)), walletId: v['agent-wallet'], startSlot: BigInt(v['start-slot']!),
    interval, file: v.plan };
}
type Args = ReturnType<typeof gridArgs>;

function planPath(file: string) {
  if (!/\.json$/i.test(file) || /^\.env(?:\.|$)/i.test(basename(file)) || /\.local/i.test(file)) throw new WorkerRefusal('Use a public normalized Grid JSON file');
  return file;
}

const outputDir = fileURLToPath(new URL('../out/grid-worker/', import.meta.url));
const log = (s: string) => console.log(s);
const statuses = [...OPEN_STATUSES, 'confirmed', 'failed_on_chain', 'expired', 'abandoned', 'refused'] as const;

export async function readGridAttempt(journal: ExecutionStore, agentId: string, id: string, frame: GridFrame,
  reconcile: () => Promise<boolean>): Promise<JournalOutcome> {
  if (frame.ledger.inFlight?.actionId !== id) throw new Error('In-flight identity mismatch');
  const clear = await reconcile();
  const rows = await journal.listAttempts({ agentId, statuses });
  const row = rows.find(a => a.intentId === id);
  if (row) return { outcome: gridJournalOutcome(row), confirmedSlot: row.slot === null ? null : BigInt(row.slot) };
  if (!clear) throw new Error('Unmatched unsettled attempt');
  // Simulation failures and immediate refusals have only a worker decision row.
  if (frame.immediate && frame.immediate.outcome.kind !== 'open') return frame.immediate;
  return { outcome: { kind: 'failed', actionId: id, reason: 'abandoned' }, confirmedSlot: null };
}

/**
 * A Grid step that threw inside the executor before it journaled anything, such as a read that failed during an RPC
 * blip (operator, 2026-12-08: one blip at the send step halted a live Grid and its orders expired). The executor
 * journals every attempt before signing and its signature before any send, so no journal row for the action means
 * nothing was signed or sent. The step is reported failed and the engine retries after its backoff, as
 * readGridAttempt does after a restart. Returns null (the caller halts, as before) when the worker is already halted
 * (a storage failure), the error is a deliberate refusal, the journal cannot be read, or a row for the action exists.
 */
export async function unjournaledStepOutcome(journal: Pick<ExecutionStore, 'listAttempts'>, agentId: string, actionId: string,
  error: unknown, halted: boolean): Promise<JournalOutcome | null> {
  if (halted || error instanceof WorkerRefusal || error instanceof SmokeRefusal) return null;
  let rows: readonly TxAttempt[];
  try {
    rows = await journal.listAttempts({ agentId, statuses });
  } catch {
    return null;
  }
  if (rows.some(a => a.intentId === actionId)) return null;
  return { outcome: { kind: 'failed', actionId, reason: 'abandoned' }, confirmedSlot: null };
}

/** The live executor call for one Grid action, with the pre-journal retry above. */
export function liveGridExecute(runStep: AgentExecutor['runStep'], journal: Pick<ExecutionStore, 'listAttempts'>, agentId: string,
  halted: () => boolean, out: (line: string) => void): GridDeps['execute'] {
  return async (action, next) => {
    let r: StepOutcome;
    try {
      r = await runStep(agentId, action);
    } catch (error) {
      const retry = await unjournaledStepOutcome(journal, agentId, action.actionId, error, halted());
      if (!retry) throw error;
      out(action.actionId + ' not sent: a read failed before anything was journaled. Retrying after the backoff.');
      return retry;
    }
    out(action.actionId + ' ' + r.status + ('reason' in r ? ' ' + r.reason : ''));
    return { outcome: gridStepOutcome(action, r), confirmedSlot: r.status === 'confirmed' ? r.slot : r.status === 'skipped' ? next.observedSlot : null };
  };
}

type StartView = Pick<GridAccountView, 'delegate' | 'traderAddress' | 'observedSlot' | 'positions' | 'allConditionalCount' | 'orders' | 'accountEquityMicro'>;
interface StartReads {
  chain(floor: bigint): Promise<StartView>;
  trader(address: string, slot: bigint): Promise<{
    authority: string; positionAuthority: string; disablePositionAuthoritySwap: boolean; spotCollaterals: readonly { balance: bigint }[];
  } | null>;
  market(): Promise<Parameters<typeof rebuildPlan>[1]>;
  mark(): Promise<{ markPrice: string; asOf: string }>;
  now(): number;
}

/** Agent mode (deploy spec v0.7 section 6): the plan the owner reviewed at signing, and the agent key it was delegated to. */
export interface ApprovedGrid {
  readonly plan: Readonly<Record<string, unknown>>;
  readonly delegate: string;
}

/** The stored sizing mark as the decimal price rebuildPlan takes (agents.plan.markMicro is micro-USD as a decimal string). */
export function approvedMark(plan: Readonly<Record<string, unknown>>): string {
  const m = plan.markMicro;
  if (typeof m !== 'string' || !/^[1-9][0-9]{0,29}$/.test(m)) throw new WorkerRefusal('Invalid stored Grid plan');
  return formatScaled(BigInt(m), 6);
}

export async function prepareGridSession(a: Args, draft: GridNormalizedDraft, ledger: GridLedgerStore, reads: StartReads, approved?: ApprovedGrid) {
  const { owner, startSlot, walletId } = a;
  const market = draft.market;
  const existing = await ledger.load();
  const resume = existing?.frame.ledger.startSlot === startSlot ? existing : null;
  if (existing && !resume && (!watchComplete(existing.frame) || startSlot <= existing.frame.observedSlot)) {
    throw new WorkerRefusal('An earlier deployment has an incomplete watch or a later observed slot. Check the deploy slot.');
  }
  if (resume && (resume.owner !== owner || resume.market !== market || resume.walletId !== walletId)) throw new WorkerRefusal('Deployment identity differs from journal');
  const floor = resume?.frame.observedSlot ?? startSlot;
  const view = await reads.chain(floor);
  const terminal = resume !== null && resume.frame.terminalSlot !== null;
  const delegate = resume?.delegate ?? view.delegate;
  if (approved && delegate !== approved.delegate) throw new WorkerRefusal('The account is not delegated to this agent key');
  if (!terminal) {
    const trader = await reads.trader(view.traderAddress, view.observedSlot);
    if (!trader) throw new WorkerRefusal('Missing Phoenix trader');
    if (trader.authority !== owner || delegate === owner || view.delegate !== delegate || trader.positionAuthority !== delegate ||
        !trader.disablePositionAuthoritySwap || trader.spotCollaterals.some(s => s.balance !== 0n)) {
      throw new WorkerRefusal('Grid requires the G2 delegated USDC account with position-authority swaps disabled');
    }
  }
  if (!resume && (view.positions.length || view.allConditionalCount || view.orders.some(o => o.lastValidSlot === null || o.lastValidSlot >= view.observedSlot) ||
      view.accountEquityMicro === null || view.accountEquityMicro < BigInt(draft.amountMicro))) {
    throw new WorkerRefusal('A new Grid requires a flat account with the approved allocation and a known USDC baseline');
  }
  const vm = await reads.market();
  // Agent mode: the stored plan the owner reviewed at signing replaces the dry-preview anchor.
  const preview = a.live && !resume && !approved ? await ledger.load(true) : null;
  const anchor = resume ?? (preview?.frame.ledger.startSlot === startSlot ? preview : null);
  if (a.live && !anchor && !approved) throw new WorkerRefusal('Run the foreground dry preview for this deploy slot first to review its fixed order size');
  if (anchor && (anchor.owner !== owner || anchor.market !== market || anchor.delegate !== delegate || anchor.walletId !== walletId)) {
    throw new WorkerRefusal('Deployment identity differs from the reviewed plan');
  }
  const reference = approved ? approvedMark(approved.plan) : anchor ? formatScaled(anchor.plan.markMicro, 6) : await (async () => {
    const s = await reads.mark();
    const age = reads.now() - Date.parse(s.asOf);
    if (age < -FUTURE_MARK_MS) throw new WorkerRefusal('Sizing mark ahead by ' + -age + ' ms');
    if (!Number.isFinite(age) || age > MAX_MARK_AGE_MS) throw new WorkerRefusal('A fresh mark is required to size the grid');
    return s.markPrice;
  })();
  const plan = rebuildPlan(draft, vm, reference);
  if (approved && !isDeepStrictEqual(gridPlanJson(plan), approved.plan)) throw new WorkerRefusal('Sizing changed. Deploy again.');
  if (anchor && !isDeepStrictEqual(plan, anchor.plan)) throw new WorkerRefusal('Approved numbers differ from the saved plan');
  const frame = resume?.frame ?? { ...startGrid(plan, startSlot, view.accountEquityMicro), observedSlot: view.observedSlot };
  const previewAtMs = anchor ? anchor.previewAtMs : reads.now();
  const session: GridSession = { owner, delegate, walletId, market, plan, frame,
    ...(previewAtMs === undefined ? {} : { previewAtMs }) };
  return { session, resume, terminal };
}

export function previewText(session: GridSession, now: number) {
  const age = session.previewAtMs === undefined ? 'unknown' : Math.floor((now - session.previewAtMs) / 1000) + ' s';
  return 'sizing mark ' + formatScaled(session.plan.markMicro, 6) + ' USD | preview age ' + age;
}

export function workerRpc(live: boolean, configured: string | null, output: GridDeps['log']) {
  if (configured) return configured;
  if (live) throw new WorkerRefusal('Live Grid requires SOLANA_RPC_URL');
  output('WARNING: dry preview is using the public Solana RPC');
  return 'https://api.mainnet-beta.solana.com';
}

export async function checkWorkerWallet(journal: ExecutionStore, owner: string, delegate: string, walletId: string, fallback: string | undefined) {
  const registered = await journal.getAgentWallet(owner);
  if ((registered?.address ?? fallback) !== delegate || (registered && registered.walletId !== walletId)) {
    throw new WorkerRefusal('Registered Privy wallet must match the G2 delegate and wallet ID');
  }
  const wallet = await journal.insertAgentWallet({ owner, address: delegate, walletId });
  if (wallet.address !== delegate || wallet.walletId !== walletId) throw new WorkerRefusal('Privy wallet registry mismatch');
}

export async function checkWorkerJournal(journal: ExecutionStore, agentId: string, frame: GridFrame, resuming: boolean) {
  const open = await journal.listAttempts({ agentId, statuses: OPEN_STATUSES });
  if (open.some(row => row.intentId !== frame.ledger.inFlight?.actionId)) {
    throw new WorkerRefusal('Unmatched open executor journal row');
  }
  if (!resuming && (await journal.listAttempts({ agentId, statuses })).length) {
    throw new WorkerRefusal('Deployment ledger missing for existing transactions');
  }
}

export function dryGridOutcome(action: NonNullable<GridFrame['action']>, output: GridDeps['log']): JournalOutcome {
  output('DRY would send ' + JSON.stringify(action, (_k, v: unknown) => typeof v === 'bigint' ? String(v) : v));
  // The preview never produces a signed row or an on-chain order to bind.
  return { outcome: { kind: 'failed', actionId: action.actionId, reason: 'refused' }, confirmedSlot: null };
}

/** Agent mode inputs for the runtime (deploy spec v0.7 section 6). */
export interface AgentModeContext {
  readonly agentId: string;
  readonly approved: ApprovedGrid;
  /** The plane store: the durable agent row is read here; controls and the write-back go through it in live mode. */
  readonly store: Store;
  readonly ownerOps: Pick<OwnerOpsStore, 'beginSend' | 'marketUsageMicro'>;
  /** Live only: the write-back after the terminal watch. Null in the dry preview, which never writes the plane store. */
  readonly writeBack: AgentWriteBack | null;
  /**
   * Smart Switch grid leg (docs/specs/regime-switch-worker.md section 5); absent for standalone Grid, which is then
   * unchanged. The regime agent presents itself as a Grid agent to this runtime's own signer and executor, so their
   * Grid checks apply; the regime worker owns controls, the durable row read and the write-back (writeBack is null).
   */
  readonly leg?: {
    /** Live needs STRATEGY_REGIME_ENABLED=1 (instead of the Grid flag). */
    readonly liveEnabled: boolean;
    /** The row the regime worker read last; null blocks new risk. */
    readonly durable: DurableAgent;
  };
}

async function runtime(a: Args, draft: GridNormalizedDraft, config: PlaneConfig, ledger: GridLedgerStore, base: ExecutionStore,
  rpcUrl: string, onStorageFailure: (reason: string) => void, agentMode?: AgentModeContext) {
  const { owner, startSlot, walletId } = a;
  const market = draft.market;
  const client = createReadClient({ apiUrl: config.phoenixApiUrl, rpcUrl });
  const venue = createRisePhoenixReader({ apiUrl: config.phoenixApiUrl, rpcUrl }, client);
  const grid = createGridReader(client, rpcUrl);
  const accountRpc = createAccountRpc(rpcUrl);
  const venueMarket = async () => {
    const vm = (await venue.markets()).find(m => m.symbol === market);
    if (!vm?.tickSize) throw new WorkerRefusal('Missing market tick size');
    return { ...vm, tickSize: vm.tickSize };
  };
  const marks: MarkSource = { async read() {
    const stats = (await venue.marketStats()).find(m => m.symbol === market);
    if (!stats) throw new WorkerRefusal('Missing market prices');
    return stats;
  } };
  const { session, resume, terminal } = await prepareGridSession(a, draft, ledger, {
    chain: floor => grid.chain(owner, market, floor),
    async trader(traderAddress, slot) {
      const acct = await accountRpc.getAccountBase64(traderAddress, slot);
      return acct ? decodeTrader(Buffer.from(acct)) : null;
    },
    market: venueMarket, mark: () => marks.read(market), now: Date.now,
  }, agentMode?.approved);
  const { delegate, plan, frame } = session;
  const state = workerState(frame);
  // A lost owner lock must also block the executor's pre-send journal transition.
  const writable = () => { if (state.halted) throw new WorkerRefusal('Grid journal is halted'); };
  const agentId = agentMode ? agentMode.agentId : ['grid', a.live ? 'live' : 'dry', owner, startSlot].join(':');
  // Agent mode: the last durable row read (null until the first read, which blocks new risk: fail closed). A Smart
  // Switch leg shares the regime worker's read.
  const durable: DurableAgent = agentMode?.leg?.durable ?? { row: null };
  const storageError = (error: unknown): never => {
    if (!(error instanceof ExecutionStoreConflict)) onStorageFailure('Durable journal write failed');
    throw error;
  };
  const save = async (next: GridFrame, newDecision = false) => {
    try { await ledger.save({ ...session, frame: next }, newDecision); }
    catch (e) { return storageError(e); }
  };
  const journal: ExecutionStore = { ...base,
    async updateAttempt(key, expected, patch) {
      try {
        if (patch.status === 'sending') writable();
        const row = await base.updateAttempt(key, expected, patch);
        if (row.status === 'sending' && row.signature) log(row.intentId + ' sending once ' + solscan(row.signature));
        return row;
      } catch (e) { return storageError(e); }
    },
    async insertAttempt(row) {
      try { writable(); await base.insertAttempt(row); } catch (e) { return storageError(e); }
    },
  };
  // A Smart Switch leg allows earlier legs' settled rows; an open row from anything but this frame still refuses.
  await checkWorkerJournal(journal, agentId, frame, resume !== null || agentMode?.leg !== undefined);
  const killSwitch = () => loadConfig({ KILL_SWITCH: process.env.KILL_SWITCH }).flags.killSwitch;
  let reconcile = async () => true;
  let execute: GridDeps['execute'] = async action => dryGridOutcome(action, log);
  if (a.live && !terminal) {
    const keys = config.signer;
    if (!keys || !(agentMode?.leg ? agentMode.leg.liveEnabled : config.flags.grid)) {
      throw new WorkerRefusal('Live requires the plane signer settings and ' + (agentMode?.leg ? 'STRATEGY_REGIME_ENABLED=1' : 'STRATEGY_GRID_ENABLED=1'));
    }
    await checkWorkerWallet(journal, owner, delegate, walletId, agentMode ? undefined : process.env.GATE_PRIVY_WALLET_ADDRESS);
    const chain = createChainRpc(rpcUrl);
    const feePayer = await loadFeePayer(keys.feePayerSecret);
    if ([owner, delegate].includes(feePayer.address)) throw new WorkerRefusal('Fee payer must be separate');
    const agent: AgentRecord = { agentId, owner, agentKey: delegate, portfolioIndex: 0, subaccountIndex: 0,
      market, strategyId: 'grid', state: 'running', preset: draft.preset ?? 'custom', params: draft.params,
      depositedMicro: plan.amountMicro, heldReason: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      startedAt: null, stoppedAt: null };
    const agents = agentMode ? { kind: journal.kind, async getAgent(id: string): Promise<AgentRecord | null> {
      // The executor and the signer see the plane store's row, merged with the local phase.
      if (id !== agentId) return null;
      const row = await agentMode.store.getAgent(id);
      durable.row = row;
      if (!row) return null;
      // A Smart Switch leg: only a regime row is presented as Grid, and only inside this leg's runtime.
      if (agentMode.leg && row.strategyId !== 'regime') return null;
      return { ...row, ...(agentMode.leg ? { strategyId: 'grid' as const } : {}), state: mergeAgentState(row.state, state.frame.ledger.phase) };
    } } : { kind: journal.kind, async getAgent(id: string): Promise<AgentRecord | null> {
      const phase = state.frame.ledger.phase;
      return id === agentId ? { ...agent, state: phase === 'stopped_out' ? 'stopped' : phase } : null;
    } };
    const gridPlan = async (id: string) => id === agentId ? plan : null;
    const blockNewRisk = () => killSwitch() || state.halted || state.request === 'pause' || state.request === 'stop' ||
      (agentMode !== undefined && durable.row?.state !== 'running');
    const beginSend: BeginSend | undefined = agentMode ? async input => {
      writable();
      const fence = await agentMode.ownerOps.beginSend(input);
      if (fence.ok) log(input.attemptKey.slice(0, 12) + ' sending once ' + solscan(input.signature));
      else log('Send refused by the agent fence: ' + fence.reason);
      return fence;
    } : undefined;
    const signer = createPrivyAgentSigner({ agents, gridPlan, chain, executionStore: journal, killSwitch: blockNewRisk, feePayer,
      inspector: createPhoenixInspector(client),
      privy: createPrivyApi({ appId: keys.privyAppId, appSecret: keys.privyAppSecret, authorizationKey: keys.privyAuthorizationKey }),
      config: { policyId: keys.privyPolicyId, ownerQuorumId: keys.privyOwnerQuorumId, signerQuorumId: keys.privySignerQuorumId } });
    const executor = createAgentExecutor({ store: agents, executionStore: journal, killSwitch: blockNewRisk, chain, signer, marks,
      // Routine placements and cancels go at a low priority fee; stops and the closing Stop keep the protective one.
      feePayer: feePayer.address, computeUnitPrice: PROTECTIVE_UNIT_PRICE, computeUnitPriceFor: gridUnitPrice, builders: createAgentBuilders(client),
      traders: createChainTraderReader(client, accountRpc), swaps: unavailableSwapSource,
      allowMemoryStore: config.databaseUrl === null, // openFileJournal is write-through
      ...(beginSend ? { beginSend } : {}),
      grid: { ...grid, plan: gridPlan, async prepare(row: TxAttempt, action) {
        const saved = await ledger.load();
        if (!saved || saved.frame.ledger.startSlot !== startSlot || !isDeepStrictEqual(saved.frame.action, action)) {
          throw new WorkerRefusal('Executor action differs from the durable decision');
        }
        await prepareGridDecision(journal, row, action, saved.plan, saved.frame.ledger);
      } } });
    reconcile = () => executor.reconcile(agentId);
    execute = liveGridExecute((id, action) => executor.runStep(id, action), journal, agentId, () => state.halted, log);
  }
  await save(frame); // establish the fixed baseline, sizing and allocation before any work
  const deps: GridDeps = { plan, market, now: Date.now, log, watchdogMs: 120_000, killSwitch, save, execute,
    async chain(minSlot) {
      const v = await grid.read(owner, market, minSlot); // one atomic chain read, plus the public spline touch
      if (v.owner !== owner || (state.frame.terminalSlot === null && v.delegate !== delegate) || v.market !== market) throw new Error('Account mismatch');
      return v;
    },
    async book({ bestBidTicks, bestAskTicks }) { return { bestBidTicks, bestAskTicks }; },
    async prices() {
      const s = await marks.read(market);
      const ticks = (usd: string) => {
        const n = parseScaled(usd, 6);
        if (n === null || n <= 0n) throw new Error('Invalid market price');
        return (n + plan.tickMicro / 2n) / plan.tickMicro;
      };
      return { markTicks: ticks(s.markPrice), markMicro: parseScaled(s.markPrice, 6)!, oracleTicks: ticks(s.oraclePrice), asOfMs: Date.parse(s.asOf) };
    },
    history: cursor => grid.fills(owner, cursor), statuses: ids => grid.statuses(owner, market, ids),
    async caps() {
      const m = await venueMarket();
      if (BigInt(m.tickSize) !== plan.tickSize || m.baseLotsDecimals !== plan.baseLotsDecimals) throw new Error('Market units changed');
      // Agent mode: the one market usage function of the deploy path (all strategies, this agent excluded).
      return { venueMarket: m, platformUsedMicro: agentMode ? await agentMode.ownerOps.marketUsageMicro(market, agentId) : await ledger.otherAllocations(market) };
    },
    attempt: (id, f) => readGridAttempt(journal, agentId, id, f, reconcile),
  };
  log(market + ' ' + draft.range.lowerPrice + ' to ' + draft.range.upperPrice + ' USD | stops ' +
    draft.stops.lowerPrice + ' and ' + draft.stops.upperPrice + ' USD | ' + draft.amountMicro + ' micro-USDC at ' +
    plan.leverage + 'x | ' + plan.gridCount + ' intervals | ' + plan.lotsPerLevel + ' lots per order | deploy slot ' + startSlot +
    ' | ' + previewText(session, Date.now()) +
    ' | non-agent USDC baseline ' + frame.baseline + ' micro | ' + (resume ? 'resuming saved ledger' : 'new ledger') +
    (agentMode ? ' | agent ' + agentId : ''));
  const agent: GridLoopAgent | undefined = liveAgentLoop(agentMode, a.live) ? createGridLoopAgent({ agentId, owner, market,
    store: agentMode.store, journal, durable, reconcile: () => reconcile(), writeBack: agentMode.writeBack, log, now: Date.now,
    finalized: createGridChainReader(client, finalizedGridAccountRead(rpcUrl)) }) : undefined;
  return { state, deps, ...(agent ? { agent } : {}) };
}

type Runtime = Awaited<ReturnType<typeof runtime>>;
/** The Grid runtime for a Smart Switch leg (scripts/lib/regime-worker.ts); standalone Grid opens it through runGridLoop. */
export const openGridRuntime = runtime;
export type GridArgs = Args;
export type GridRuntime = Runtime;
type OperatorCommand = Parameters<typeof requestGrid>[1];
type Controls = { line(text: string): void; interrupt(): void };
/** Loop settings. `hosted` (agent mode under the supervisor): detach replaces quit, and an interrupt detaches instead of stopping. */
type LoopArgs = Pick<Args, 'interval' | 'ticks' | 'live'> & { readonly hosted?: boolean };

export function gridStatus(state: Runtime['state']) {
  return state.frame.ledger.phase + ' | slot ' + state.frame.observedSlot + ' | ' + equityText(state) +
    ' | ' + state.exposure + ' | hold ' + (state.frame.ledger.heldReason ?? 'none') + ' | in flight ' + (state.frame.ledger.inFlight?.actionId ?? 'none') +
    ' | watch from ' + (state.frame.terminalSlot ?? 'inactive') + ' | watchdog ' + (state.halted ? 'halted' : 'ready');
}

export function gridDelay(interval: number, failures: number) {
  return Math.min(2_147_483_647, interval * 2 ** Math.min(2, failures));
}

function listen(controls: Controls) {
  const input = createInterface({ input: process.stdin, terminal: false });
  input.on('line', controls.line);
  process.on('SIGINT', controls.interrupt);
  return () => {
    input.close();
    process.off('SIGINT', controls.interrupt);
  };
}

/**
 * Hosted agent mode: the supervisor pipes stdin. Its `detach` line, a closed stdin (the supervisor ended) and SIGINT,
 * SIGTERM or SIGHUP (Ctrl+C or a closed console window) all detach: the worker finishes the current tick and exits,
 * leaving orders and the on-chain stop in place for the next worker to resume. Pause, resume and stop come from the
 * agent row (the app's buttons), as in every live agent run.
 */
export function listenHosted(controls: Controls, input: NodeJS.ReadableStream = process.stdin, signals: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  const lines = createInterface({ input, terminal: false });
  let open = true;
  lines.on('line', controls.line);
  const closed = () => { if (open) controls.interrupt(); };
  lines.on('close', closed);
  for (const s of signals) process.on(s, controls.interrupt);
  return () => {
    open = false;
    lines.close();
    for (const s of signals) process.off(s, controls.interrupt);
  };
}

export async function runGridLoop(a: LoopArgs,
  open: (failure: (reason: string) => void) => Promise<Runtime>, attach = listen, output = log) {
  let current: Runtime | undefined;
  let haltReason = '';
  let pending: OperatorCommand | undefined;
  let retry = false;
  let quit = false;
  let wake: AbortController | undefined;
  const hosted = a.hosted === true;
  const commands = 'status, pause, resume, clear_hold, stop' + (hosted ? ', detach' : a.live ? '' : ', quit');
  // Live agent mode: pause, resume and stop are written to the agent row (the one source of truth); the bridge applies them.
  const record = (agent: GridLoopAgent, c: 'pause' | 'resume' | 'stop') => {
    agent.command(c).then(() => { output('Recorded on the agent: ' + c); wake?.abort(); },
      () => output('WATCHDOG: the control was not recorded on the agent. Enter it again.'));
  };
  const halt = (reason: string) => {
    haltReason = reason;
    if (current) haltGrid(current.state, reason, output);
    else output(haltMessage({ haltReason, exposure: 'unknown' }));
    wake?.abort();
  };
  const line = (text: string) => {
    const c = text.trim().toLowerCase();
    if (c === 'status') {
      output(current ? gridStatus(current.state) : haltReason || 'Starting Grid worker');
      return;
    }
    if ((c === 'quit' && !a.live && !hosted) || (c === 'detach' && hosted)) quit = true;
    else if (c === 'stop' || c === 'resume' || c === 'pause' || c === 'clear_hold') {
      if (c !== 'stop' && (current?.state.request === 'stop' || pending === 'stop')) {
        output('Stop is pending. Enter stop to continue with Stop.');
        return;
      }
      if (haltReason || current?.state.halted) {
        if (c !== 'resume' && c !== 'stop') { output('Halted. Enter status, then stop or resume.'); return; }
        retry = true;
      }
      if (!current || retry) pending = c;
      else if (current.agent && c !== 'clear_hold') record(current.agent, c);
      else requestGrid(current.state, c);
    } else { output('Unknown command. Valid commands: ' + commands); return; }
    output('Accepted: ' + c);
    wake?.abort();
  };
  const detach = attach({ line, interrupt: () => line(hosted ? 'detach' : a.live ? 'stop' : 'quit') });
  const heartbeat = setInterval(() => {
    if (current?.state.halted) output(haltMessage(current.state));
    else if (haltReason) output(haltMessage({ haltReason, exposure: 'unknown' }));
  }, a.interval);
  let count = 0;
  let intervals = 0;
  try {
    output('Commands: ' + commands + '. Ctrl+C ' + (hosted ? 'detaches after this tick; the agent keeps its orders and on-chain stop.' :
      a.live ? 'requests Stop and waits through the terminal watch.' : 'exits after this tick.'));
    while (!quit) {
      if ((!current && !haltReason) || retry) {
        retry = false;
        const recovering = Boolean(haltReason || current?.state.halted);
        // The deadline may have discarded the read while the executor was still settling its row.
        if (a.live) await current?.state.reconciliation?.catch(() => {});
        current = undefined;
        haltReason = '';
        try {
          current = await open(halt);
          if (haltReason) haltGrid(current.state, haltReason, output);
        } catch (error) {
          if (!recovering && !haltReason) throw error;
          halt('Unable to reopen the worker. Restore storage and verify deployment identity');
        }
        if (current && pending && !current.state.halted) {
          if (current.agent && pending !== 'clear_hold') record(current.agent, pending);
          else requestGrid(current.state, pending);
          pending = undefined;
        }
      }
      if (quit) break;
      if (current?.agent && !current.state.halted && !current.state.finished) {
        const request = await current.agent.poll(current.state);
        if (request === 'exit') {
          output('The agent is stopped or in error on the plane: no new risk. Settling the journal, then exiting.');
          await current.agent.settle().catch(() => output('WATCHDOG: journal settlement failed. Check the journal before restarting.'));
          return;
        }
        if (request) requestGrid(current.state, request);
      }
      if (current && !current.state.halted) {
        if (!current.state.finished) {
          await tickGrid(current.deps, current.state);
          count++;
        }
        if (!current.state.halted && current.state.finished) {
          output('Terminal watch complete at slot ' + current.state.frame.observedSlot);
          if (current.agent) {
            const stopped = await current.agent.finish(current.state).catch(() => false);
            output(stopped ? 'The agent is marked stopped on the plane.' :
              'HALT: the stop could not be verified flat. The agent stays stopping (reconcile_pending). Check the account.');
          }
          return;
        }
      }
      if (a.ticks !== null && ++intervals >= a.ticks) {
        if (haltReason || current?.state.halted) throw new WorkerRefusal('Dry preview reached its tick limit while halted. Inspect the journal.');
        break;
      }
      if (quit || retry || (current && !current.state.halted && current.state.request !== 'none' && !current.state.failures)) continue;
      wake = new AbortController();
      await delay(gridDelay(a.interval, current?.state.halted ? 0 : current?.state.failures ?? 0), undefined,
        { signal: wake.signal }).catch((error: unknown) => {
          if (!(error instanceof Error && error.name === 'AbortError')) throw error;
        });
    }
    output(hosted ? 'Hosted worker detached after ' + count + ' ticks. Orders and the on-chain stop stay; the next worker resumes this agent.' :
      'Dry preview ended after ' + count + ' ticks');
  } finally {
    if (a.live) await current?.state.reconciliation?.catch(() => {});
    clearInterval(heartbeat);
    detach();
  }
}

/** The lock file an agent-mode worker holds while it runs (see runGridAgentWorker). */
export function agentLockFile(agentId: string, dir = outputDir) {
  return join(dir, agentLedgerKey(agentId)) + '.lock';
}

/**
 * A lock left by a worker that was killed (a crash, or Windows ending the process outright). It records the pid on its
 * first line. Removed only when that pid is gone; a live pid, or an unreadable lock, keeps it (fail closed).
 * Returns 'free' (no lock, or a stale one removed), 'held' (a live process) or 'unknown' (unreadable).
 */
export function clearStaleLock(file: string, alive: (pid: number) => boolean = pidAlive): 'free' | 'held' | 'unknown' {
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch (error) {
    return (error as { code?: unknown }).code === 'ENOENT' ? 'free' : 'unknown';
  }
  const pid = Number(/^(\d{1,10}) /.exec(text)?.[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'unknown';
  if (alive(pid)) return 'held';
  try { unlinkSync(file); } catch (error) { if ((error as { code?: unknown }).code !== 'ENOENT') return 'unknown'; }
  return 'free';
}

export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as { code?: unknown }).code === 'EPERM';
  }
}

export function gridLock(path: string) {
  try { return acquireJournalLock(path); } catch (error) {
    if (error instanceof SmokeRefusal && error.message.startsWith('another smoke run')) {
      throw new WorkerRefusal('Another worker holds ' + path + '.lock. Verify the recorded process has exited before removing its lock.');
    }
    throw error;
  }
}

// The shared file journal has already mutated memory and fsynced its temporary file when rename fails.
// Finish that rename and recover the return value. Replaying the mutation would break compare-and-set.
export function retryGridFileWrites(store: ExecutionStore, path: string, rename = renameSync): ExecutionStore {
  const finish = async (error: unknown) => {
    const tmp = path + '.tmp';
    if (!retryableRename(error) || error.syscall !== 'rename' || error.path !== tmp ||
        !('dest' in error) || error.dest !== path) throw error;
    await delay(50);
    await renameJournal(tmp, path, rename, 2);
  };
  return { ...store,
    async insertAgentWallet(wallet) {
      try { return await store.insertAgentWallet(wallet); } catch (error) {
        await finish(error);
        const saved = await store.getAgentWallet(wallet.owner);
        if (!saved) throw error;
        return saved;
      }
    },
    async insertAttempt(row) {
      try { await store.insertAttempt(row); } catch (error) { await finish(error); }
    },
    async updateAttempt(key, expected, patch) {
      try { return await store.updateAttempt(key, expected, patch); } catch (error) {
        await finish(error);
        const saved = await store.getAttempt(key);
        if (!saved) throw error;
        return saved;
      }
    },
  };
}

export function watchGridConnection(db: { on(event: 'error', listener: () => void): unknown }, failure: (reason: string) => void) {
  db.on('error', () => failure('Grid database connection lost'));
}

export async function runGridWorker(argv: string[]) {
  if (argv.some(arg => arg.startsWith('--agent=') || arg === '--agent')) return runGridAgentWorker(argv);
  const a = gridArgs(argv);
  if (a.live && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new WorkerRefusal('Run live in an interactive foreground terminal');
  const draft = approvedDraft(JSON.parse(await readFile(planPath(await realpath(planPath(a.file))), 'utf8')));
  const config = loadConfig(a.live ? process.env : { DATABASE_URL: process.env.DATABASE_URL,
    SOLANA_RPC_URL: process.env.SOLANA_RPC_URL, PHOENIX_API_URL: process.env.PHOENIX_API_URL, KILL_SWITCH: process.env.KILL_SWITCH });
  const rpcUrl = workerRpc(a.live, config.solanaRpcUrl, log);
  if (a.live && !config.databaseUrl && BigInt(draft.amountMicro) > 20_000_000n) {
    throw new WorkerRefusal('Live file journal requires a supervised allocation of 20 USDC or less');
  }
  log((a.live ? 'LIVE: Privy signs and the executor sends once' : 'DRY: read-only Phoenix, recording proposed actions; signer and sender disabled') +
    ' | owner ' + a.owner + ' | ' + (config.databaseUrl ? 'Postgres' : outputDir) + ' | tick ' + a.interval / 1000 + ' s');
  const ownerPath = join(outputDir, a.owner);
  const journalPath = join(outputDir, a.live ? 'execution.json' : 'dry-execution.json');
  const pool = config.databaseUrl ? new pg.Pool({ connectionString: config.databaseUrl }) : null;
  let db: pg.PoolClient | undefined;
  let poolFailure: ((reason: string) => void) | undefined;
  pool?.on('error', () => poolFailure?.('Grid database pool connection lost'));
  await withGridLocks(ownerPath, pool ? null : journalPath, async () => {
    const open = async (failure: (reason: string) => void) => {
      let ledger: GridLedgerStore;
      let journal: ExecutionStore;
      if (pool) {
        poolFailure = failure;
        const previous = db;
        db = undefined;
        previous?.release(true);
        const lockedClient = await pool.connect();
        db = lockedClient;
        watchGridConnection(lockedClient, reason => { if (db === lockedClient) failure(reason); });
        await db.query(SCHEMA_SQL);
        ledger = await postgresGridLedger(db, a.owner, a.live);
        journal = await createPostgresExecutionStore(pool);
      } else {
        ledger = fileGridLedger(outputDir, a.owner, a.live);
        journal = retryGridFileWrites(await openFileJournal(journalPath), journalPath);
      }
      return runtime(a, draft, config, ledger, journal, rpcUrl, failure);
    };
    try { await runGridLoop(a, open); }
    finally { db?.release(true); await pool?.end(); }
  });
}

export async function withGridLocks(ownerPath: string, journalPath: string | null, run: () => Promise<void>) {
  const release = gridLock(ownerPath);
  try {
    const unlockFile = journalPath ? gridLock(journalPath) : undefined;
    try { await run(); } finally { unlockFile?.(); }
  } finally { release(); }
}

// ---- Agent mode (docs/specs/deploy-builder.md v0.7 section 6) ----

/** Only live agent mode reads the row each loop, records controls on it and writes back; the dry preview keeps all of it in memory. */
export function liveAgentLoop(mode: AgentModeContext | undefined, live: boolean): mode is AgentModeContext & { readonly writeBack: AgentWriteBack } {
  return mode !== undefined && live && mode.writeBack !== null;
}

/** The last durable agent row the worker read; null blocks new risk. */
export interface DurableAgent { row: AgentRecord | null }

/** The plane row's state wins unless it is running; then the local phase decides (as the standalone fake did). */
export function mergeAgentState(row: AgentState, phase: GridPhase): AgentState {
  return row === 'running' ? (phase === 'stopped_out' ? 'stopped' : phase) : row;
}

/** Maps the durable row to an engine request: the control bridge of live agent mode. */
export function bridgeRequest(row: AgentState | null, phase: GridPhase, request: GridRequest): 'pause' | 'resume' | 'stop' | 'exit' | null {
  if (row === null || row === 'stopped' || row === 'error' || row === 'preparing') return 'exit';
  const ending = phase === 'stopping' || phase === 'stopped' || phase === 'stopped_out';
  if (row === 'stopping') return ending || request === 'stop' ? null : 'stop';
  if (row === 'paused') return phase === 'running' && request === 'none' ? 'pause' : null;
  return phase === 'paused' && request === 'none' ? 'resume' : null; // running or held
}

/** Agent row changes after the terminal watch, each committed with its activity line in one transaction. */
export interface AgentWriteBack {
  /** Compare-and-set from `from` to stopped (stoppedAt, activity `stopped`, with `text` when given). False when the row moved. */
  stop(agentId: string, from: AgentState, atIso: string, text?: string): Promise<boolean>;
  /** Compare-and-set from `from` to stopping with heldReason reconcile_pending, with an activity line. */
  hold(agentId: string, from: AgentState, atIso: string, reason: string): Promise<boolean>;
}

export type FlatView = Pick<GridAccountView, 'observedSlot' | 'positions' | 'orders' | 'stops' | 'allConditionalCount'>;

export interface GridLoopAgent {
  poll(state: GridWorkerState): Promise<'pause' | 'resume' | 'stop' | 'exit' | null>;
  command(c: 'pause' | 'resume' | 'stop'): Promise<void>;
  /** Settles open journal rows from the chain; sends nothing. */
  settle(): Promise<void>;
  /** After the terminal watch: marks the agent stopped only on verified flatness. */
  finish(state: GridWorkerState): Promise<boolean>;
}

export function createGridLoopAgent(d: {
  agentId: string; owner: string; market: Market; store: Store; journal: ExecutionStore; durable: DurableAgent;
  reconcile(): Promise<boolean>; finalized(owner: string, market: Market, minSlot: bigint): Promise<FlatView>;
  writeBack: AgentWriteBack; log(s: string): void; now(): number;
}): GridLoopAgent {
  return {
    async poll(state) {
      let row: AgentRecord | null;
      try { row = await d.store.getAgent(d.agentId); } catch {
        d.durable.row = null; // unknown: no new risk until the row reads again
        d.log('WATCHDOG: the agent row could not be read. New risk is blocked.\x07');
        return null;
      }
      d.durable.row = row;
      return bridgeRequest(row?.state ?? null, state.frame.ledger.phase, state.request);
    },
    async command(c) {
      const next = await (c === 'pause' ? requestPause : c === 'resume' ? requestResume : requestStop)(d.store, d.agentId);
      if (!next) throw new Error('control not recorded');
    },
    async settle() { await d.reconcile(); },
    async finish(state) {
      const row = await d.store.getAgent(d.agentId);
      if (!row) return false;
      if (row.state === 'stopped') return true;
      const open = await d.journal.listAttempts({ agentId: d.agentId, statuses: OPEN_STATUSES });
      const settled = (await d.journal.maxSettledSlot(d.agentId)) ?? 0n;
      const floor = settled > state.frame.observedSlot ? settled : state.frame.observedSlot;
      let reason = '';
      if (open.length) reason = 'an executor attempt is still open';
      else {
        try {
          const v = await d.finalized(d.owner, d.market, floor);
          if (v.observedSlot < floor) reason = 'the finalized read is behind the last observation';
          else if (v.positions.some(p => p.lots !== 0n)) reason = 'a position is open';
          else if (v.orders.some(o => o.lastValidSlot === null || o.lastValidSlot >= v.observedSlot)) reason = 'an order is live';
          else if (v.allConditionalCount > 0 || v.stops.length > 0) reason = 'a conditional order is open';
        } catch { reason = 'the finalized read failed'; }
      }
      const at = new Date(d.now()).toISOString();
      if (!reason) return d.writeBack.stop(d.agentId, row.state, at);
      await d.writeBack.hold(d.agentId, row.state, at, reason);
      d.log('WATCHDOG: Grid finished but ' + reason + '. The agent stays stopping (reconcile_pending).\x07');
      return false;
    },
  };
}

/** gridAccountRead at FINALIZED commitment, for the write-back's flatness check (same atomic batch and checks). */
export function finalizedGridAccountRead(url: string): GridAccountRead {
  if (!url.startsWith('https://')) throw new RangeError('chain RPC requires https');
  const rpc = createSolanaRpc(url);
  return async (keys, minContextSlot) => {
    if (keys.length > 100) throw new Error('Grid snapshot exceeds the atomic RPC account limit');
    const res = await rpc.getMultipleAccounts(keys.map(k => address(k)), { commitment: 'finalized', encoding: 'base64', minContextSlot }).send({ abortSignal: AbortSignal.timeout(15_000) });
    if (res.context.slot < minContextSlot || res.value.length !== keys.length) throw new Error('incomplete Grid snapshot');
    const accounts = new Map<string, Uint8Array | null>();
    for (const [i, key] of keys.entries()) {
      const acc = res.value[i];
      if (acc && acc.owner !== getPhoenixProgramAddress()) throw new Error('foreign account program');
      accounts.set(key, acc ? Buffer.from(acc.data[0], 'base64') : null);
    }
    return { slot: res.context.slot, accounts };
  };
}

export interface GridAgentSources {
  getAgent(agentId: string): Promise<AgentRecord | null>;
  /** The agent's confirmed deploy operation (at most one), or null. */
  findDeploy(agentId: string): Promise<OperationRecord | null>;
  getAgentWallet(owner: string): Promise<AgentWallet | null>;
}

export interface ResolvedGridAgent {
  readonly agentId: string;
  readonly owner: string;
  readonly delegate: string;
  readonly walletId: string;
  readonly startSlot: bigint;
  readonly draft: GridNormalizedDraft;
  readonly plan: Readonly<Record<string, unknown>>;
}

/** Resolves every input of agent mode from the plane store, failing closed on any mismatch. */
export async function resolveGridAgent(src: GridAgentSources, agentId: string): Promise<ResolvedGridAgent> {
  try { agentLedgerKey(agentId); } catch { throw new WorkerRefusal('Invalid agent id'); }
  const agent = await src.getAgent(agentId);
  if (!agent || agent.strategyId !== 'grid') throw new WorkerRefusal('Unknown Grid agent');
  if (agent.generation === undefined || agent.state === 'preparing') throw new WorkerRefusal('The agent has no confirmed deployment');
  if (!agent.draft || !agent.plan) throw new WorkerRefusal('The agent has no stored draft and plan. Deploy again.');
  const draft = approvedDraft(agent.draft);
  if (draft.market !== agent.market || BigInt(draft.amountMicro) !== agent.depositedMicro || agent.plan.amountMicro !== draft.amountMicro) {
    throw new WorkerRefusal('The stored draft differs from the agent');
  }
  approvedMark(agent.plan);
  const op = await src.findDeploy(agentId);
  const tx = op?.transactions[0];
  if (!op || op.kind !== 'deploy' || op.status !== 'confirmed' || op.agentId !== agentId || op.owner !== agent.owner ||
      (op.intent !== undefined && op.intent.agentKey !== agent.agentKey) || !tx?.landed || !/^[1-9][0-9]{0,19}$/.test(tx.slot ?? '')) {
    throw new WorkerRefusal('Confirmed deploy with a landed slot required');
  }
  const wallet = await src.getAgentWallet(agent.owner);
  if (!wallet || wallet.address !== agent.agentKey || wallet.owner !== agent.owner) throw new WorkerRefusal('Registered Privy wallet must match the agent key');
  return { agentId, owner: agent.owner, delegate: agent.agentKey, walletId: wallet.walletId, startSlot: BigInt(tx.slot!), draft, plan: agent.plan };
}

/** The confirmed deploy operation of one agent, read-only; more than one is refused. */
export function postgresFindDeploy(pool: pg.Pool): GridAgentSources['findDeploy'] {
  return async agentId => {
    const q = await pool.query<OperationRow>(
      `SELECT * FROM operations WHERE agent_id = $1 AND kind = 'deploy' AND status = 'confirmed' ORDER BY created_at DESC LIMIT 2`, [agentId]);
    if (q.rows.length > 1) throw new WorkerRefusal('More than one confirmed deploy for this agent');
    return q.rows[0] ? toOperation(q.rows[0]) : null;
  };
}

/** The strategy's name in the write-back's activity lines and its receipt prefix (Grid unless a hosted strategy names itself). */
export interface WriteBackLabel { readonly name: string; readonly receipt: string }
export const GRID_WRITE_BACK: WriteBackLabel = { name: 'Grid', receipt: 'grid' };

/** The write-back on Postgres: the agent row and its activity line in one transaction (live agent mode only). */
export function postgresAgentWriteBack(pool: pg.Pool, label: WriteBackLabel = GRID_WRITE_BACK): AgentWriteBack {
  const run = async (agentId: string, from: AgentState, set: string, values: readonly unknown[], activity: readonly unknown[]) => {
    const c = await pool.connect();
    let destroy = false;
    try {
      await c.query('BEGIN');
      const r = await c.query(`UPDATE agents SET ${set},
        control_revision = control_revision + (CASE WHEN state = $3 THEN 0 ELSE 1 END),
        updated_at = GREATEST(date_trunc('milliseconds', clock_timestamp()), updated_at + interval '1 millisecond')
        WHERE agent_id = $1 AND state = $2 RETURNING agent_id`, [agentId, from, ...values]);
      if (!r.rowCount) { await c.query('ROLLBACK'); return false; }
      await c.query(`INSERT INTO activity (agent_id, t, kind, text, signature, receipt) VALUES ($1, $2, $3, $4, NULL, $5)
        ON CONFLICT (agent_id, receipt) DO NOTHING`, [agentId, ...activity]);
      await c.query('COMMIT');
      return true;
    } catch (error) {
      await c.query('ROLLBACK').catch(() => { destroy = true; });
      throw error;
    } finally { c.release(destroy || undefined); }
  };
  return {
    stop: (agentId, from, at, text) => run(agentId, from, `state = $3, held_reason = NULL, paused_from = NULL, stopped_at = COALESCE(stopped_at, $4::timestamptz)`,
      ['stopped', at], [at, 'stopped', text ?? label.name + ' stopped. The account is flat in USDC.', label.receipt + '-stopped:' + agentId]),
    hold: (agentId, from, at, reason) => run(agentId, from, `state = $3, held_reason = $4`, ['stopping', 'reconcile_pending'],
      [at, 'held', label.name + ' stop could not be verified (' + reason + '). The agent holds until it is checked.', label.receipt + '-stop-unverified:' + at]),
  };
}

/** The same write-back on the memory store (tests). */
export function storeAgentWriteBack(store: Store, label: WriteBackLabel = GRID_WRITE_BACK): AgentWriteBack {
  const cas = async (agentId: string, from: AgentState, patch: Parameters<Store['updateAgent']>[1]) => {
    try { return (await store.updateAgent(agentId, patch, from)) !== null; } catch (error) {
      if (error instanceof StoreConflictError) return false;
      throw error;
    }
  };
  return {
    async stop(agentId, from, at, text) {
      if (!await cas(agentId, from, { state: 'stopped', heldReason: null, pausedFrom: null, stoppedAt: at })) return false;
      await store.appendActivity({ agentId, t: at, kind: 'stopped', text: text ?? label.name + ' stopped. The account is flat in USDC.', signature: null,
        receipt: label.receipt + '-stopped:' + agentId });
      return true;
    },
    async hold(agentId, from, at, reason) {
      if (!await cas(agentId, from, { state: 'stopping', heldReason: 'reconcile_pending' })) return false;
      await store.appendActivity({ agentId, t: at, kind: 'held', text: label.name + ' stop could not be verified (' + reason + '). The agent holds until it is checked.',
        signature: null, receipt: label.receipt + '-stop-unverified:' + at });
      return true;
    },
  };
}

export function gridAgentArgs(args: string[]) {
  const { values: v } = parseArgs({ args, options: {
    agent: { type: 'string' }, 'env-file': { type: 'string' }, ticks: { type: 'string' },
    'tick-seconds': { type: 'string', default: '15' }, live: { type: 'boolean', default: false },
    hosted: { type: 'boolean', default: false },
  } });
  const agentId = v.agent?.trim() ?? '';
  try { agentLedgerKey(agentId); } catch { throw new WorkerRefusal('Supply --agent=<agent id>'); }
  const interval = Number(v['tick-seconds']) * 1000;
  if (!Number.isSafeInteger(interval) || interval < 1000 || interval > 2147483647) throw new WorkerRefusal('Invalid tick interval');
  const ticks = v.ticks === undefined ? null : Number(v.ticks);
  if (ticks !== null && (v.live || !/^[1-9]\d*$/.test(v.ticks!) || !Number.isSafeInteger(ticks))) {
    throw new WorkerRefusal('--ticks requires a positive integer and dry mode');
  }
  // Hosted runs under scripts/agent-supervisor.ts, which builds the environment itself (no env file).
  if (v.hosted && v['env-file'] !== undefined) throw new WorkerRefusal('--hosted takes its environment from the supervisor, not --env-file');
  return { agentId, envFile: v['env-file'] ?? null, live: v.live, ticks, interval, hosted: v.hosted };
}

async function runGridAgentWorker(argv: string[]) {
  const g = gridAgentArgs(argv);
  if (g.envFile) {
    if (!/\.env(\.[A-Za-z0-9_-]+)?$/.test(basename(g.envFile))) throw new WorkerRefusal('--env-file must name an env file');
    process.loadEnvFile(g.envFile);
  }
  // Operator ruling 2026-12-06: the operator-run launcher may host Grid workers (scripts/agent-supervisor.ts). A hosted
  // worker has no terminal; its controls are the agent row (the app's buttons) and the supervisor's detach line.
  if (g.live && !g.hosted && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new WorkerRefusal('Run live in an interactive foreground terminal');
  const config = loadConfig(g.live ? process.env : { DATABASE_URL: process.env.DATABASE_URL,
    SOLANA_RPC_URL: process.env.SOLANA_RPC_URL, PHOENIX_API_URL: process.env.PHOENIX_API_URL, KILL_SWITCH: process.env.KILL_SWITCH });
  if (!config.databaseUrl) throw new WorkerRefusal('Agent mode requires DATABASE_URL (the plane store holds the agent)');
  const rpcUrl = workerRpc(g.live, config.solanaRpcUrl, log);
  const store = await createPostgresStore(config.databaseUrl, undefined, g.live);
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  // The dry preview never migrates or writes the plane store; it only reads market usage.
  const ownerOps = await createPostgresOwnerOps(config.databaseUrl, undefined, g.live);
  let db: pg.PoolClient | undefined;
  let poolFailure: ((reason: string) => void) | undefined;
  pool.on('error', () => poolFailure?.('Grid database pool connection lost'));
  try {
    const durableJournal = await createPostgresExecutionStore(pool, g.live);
    const r = await resolveGridAgent({ getAgent: id => store.getAgent(id), findDeploy: postgresFindDeploy(pool),
      getAgentWallet: owner => durableJournal.getAgentWallet(owner) }, g.agentId);
    const a: Args = { ticks: g.ticks, live: g.live, owner: r.owner, walletId: r.walletId, startSlot: r.startSlot, interval: g.interval, file: '' };
    const key = agentLedgerKey(r.agentId);
    log((g.live ? 'LIVE agent mode: Privy signs, the agent fence and the executor send once' :
      'DRY agent mode: read-only; ledger, controls and journal in memory only') + (g.hosted ? ' | hosted' : '') + ' | agent ' + r.agentId + ' | owner ' + r.owner +
      ' | deploy slot ' + r.startSlot + ' | tick ' + g.interval / 1000 + ' s');
    await withGridLocks(join(outputDir, key), null, async () => {
      const open = async (failure: (reason: string) => void) => {
        let ledger: GridLedgerStore;
        let journal: ExecutionStore;
        if (g.live) {
          poolFailure = failure;
          const previous = db;
          db = undefined;
          previous?.release(true);
          const lockedClient = await pool.connect();
          db = lockedClient;
          watchGridConnection(lockedClient, reason => { if (db === lockedClient) failure(reason); });
          ledger = await postgresGridLedger(db, r.owner, true, key);
          journal = durableJournal;
        } else {
          ledger = memoryGridLedger();
          journal = createMemoryExecutionStore();
        }
        return runtime(a, r.draft, config, ledger, journal, rpcUrl, failure, { agentId: r.agentId, store, ownerOps,
          approved: { plan: r.plan, delegate: r.delegate }, writeBack: g.live ? postgresAgentWriteBack(pool) : null });
      };
      await runGridLoop({ ...a, hosted: g.hosted }, open, g.hosted ? listenHosted : listen);
    });
  } finally {
    db?.release(true);
    await ownerOps.close().catch(() => undefined);
    await store.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
  }
}
