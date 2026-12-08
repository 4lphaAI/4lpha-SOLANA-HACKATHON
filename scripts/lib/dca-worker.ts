// The operator-run Futures DCA worker (docs/specs/futures-dca.md v0.4.1 section 7). Dry by default: `--ticks=5`
// previews the round plan at the current mark and records the actions it would send. `--live` is typed by the
// operator in an interactive foreground terminal; never in the background (CLAUDE.md). Storage follows the Grid
// worker: Postgres for anything unattended, a file journal only for a supervised run of 20 USDC or less.
//
// The venue reads (chain view, trades, positions, order and collateral history), the signer state and the DCA
// executor steps are injected through DcaSourceFactory, so this module stays free of their implementations. Without a
// factory the worker prints the preview and runs no tick.
import { parseArgs } from 'node:util';
import { readFile, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { address } from '@solana/kit';
import pg from 'pg';
import { loadConfig, type PlaneConfig } from '../../src/config/env.ts';
import { formatScaled, parseScaled, usdcForText } from '../../src/lib/decimal.ts';
import type { Market } from '../../src/domain/markets.ts';
import { admission } from '../../src/strategies/futures-dca/admission.ts';
import { dcaMaintenance } from '../../src/strategies/futures-dca/caps.ts';
import { COOLDOWN_MS, LIQ_SAFETY } from '../../src/strategies/futures-dca/config.ts';
import { dcaLedgerFromJson, decideDca, initialDcaLedger } from '../../src/strategies/futures-dca/engine.ts';
import type { DcaChainView, DcaEngineInput, DcaMark, DcaOrderRecord, DcaPositionRecord, DcaSignerState, DcaTrade, DcaWants, DcaAction } from '../../src/strategies/futures-dca/io.ts';
import { planRound, provisionalBracket, tickMicroOf, type DcaMarketFacts } from '../../src/strategies/futures-dca/plan.ts';
import { approvedDcaDraft, meetsVenueMinimum, type DcaNormalizedDraft } from '../../src/strategies/futures-dca/validate.ts';
import { ORDER_TTL_SLOTS } from '../../src/strategies/grid/config.ts';
import { createReadClient, createRisePhoenixReader } from '../../src/venue/phoenix/reader.ts';
import type { VenueMarket } from '../../src/venue/phoenix/types.ts';
import {
  fileDcaLedger, memoryDcaLedger, postgresDcaLedger, type DcaFrame, type DcaJournalOutcome, type DcaLedgerStore, type DcaSession,
} from '../../src/store/dca-execution.ts';
import {
  dcaHaltMessage, dcaWorkerState, dryDcaOutcome, haltDca, requestDca, startDcaFrame, tickDca, type DcaDeps, type DcaRequest, type DcaWorkerState,
} from '../../src/workers/futures-dca.ts';
import { acquireJournalLock, SmokeRefusal } from './executor-smoke.ts';
import { WorkerRefusal } from './grid-plan.ts';
import {
  finalizedGridAccountRead, listenHosted, postgresAgentWriteBack, postgresFindDeploy, type AgentWriteBack, type DurableAgent, type GridAgentSources,
} from './grid-worker.ts';
import { agentLedgerKey } from '../../src/workers/grid-ledger.ts';
import { requestPause, requestResume, requestStop } from '../../src/workers/control.ts';
import { createPostgresStore } from '../../src/store/postgres.ts';
import { createPostgresOwnerOps } from '../../src/store/owner-ops-postgres.ts';
import type { OwnerOpsStore } from '../../src/store/owner-ops.ts';
import { createPostgresExecutionStore } from '../../src/store/execution-postgres.ts';
import { OPEN_STATUSES } from '../../src/store/execution.ts';
import type { AgentRecord, AgentState, Store } from '../../src/store/types.ts';
import type { DcaAgentPhase } from '../../src/strategies/futures-dca/io.ts';
import { createDcaChainReader } from '../../src/venue/phoenix/dca-reader.ts';
import { createDcaConfirmationReader } from '../../src/venue/phoenix/dca-confirmation.ts';

export function dcaArgs(args: string[]) {
  const { values: v } = parseArgs({ args, options: {
    ticks: { type: 'string' }, plan: { type: 'string' }, owner: { type: 'string' }, 'agent-wallet': { type: 'string' },
    'start-slot': { type: 'string' }, 'start-tx-index': { type: 'string' }, 'tick-seconds': { type: 'string', default: '15' },
    live: { type: 'boolean', default: false },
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
  const txIndex = v['start-tx-index'] === undefined ? null : Number(v['start-tx-index']);
  if (txIndex !== null && (!Number.isSafeInteger(txIndex) || txIndex < 0)) throw new WorkerRefusal('Invalid --start-tx-index');
  return { ticks, live: v.live, owner: String(address(v.owner)), walletId: v['agent-wallet'], startSlot: BigInt(v['start-slot']!),
    startTxIndex: txIndex, interval, file: v.plan };
}
export type DcaArgs = ReturnType<typeof dcaArgs>;

export function dcaPlanPath(file: string) {
  if (!/\.json$/i.test(file) || /^\.env(?:\.|$)/i.test(basename(file)) || /\.local/i.test(file)) throw new WorkerRefusal('Use a public normalized Futures DCA JSON file');
  return file;
}

/**
 * Who may start (R27, S14): a dry preview always; a live NEW deployment only with the flag on; a live resume, or an
 * account that already holds this deployment's exposure, also with the flag off (protection, outcomes, cleanup and
 * stopping keep running; the engine refuses opens and adds).
 */
export function dcaStartGuard(i: { live: boolean; flagOn: boolean; resuming: boolean; exposure: boolean; signerConfigured: boolean }): string | null {
  if (!i.live) return null;
  if (!i.signerConfigured) return 'Live requires the plane signer settings';
  if (!i.flagOn && !i.resuming && !i.exposure) return 'A new live Futures DCA requires STRATEGY_FUTURES_DCA_ENABLED=1';
  return null;
}

/** A new deployment starts on a flat account with the allocation and a known baseline (as Grid). */
export function newDeploymentRefusal(view: DcaChainView, amountMicro: bigint): string | null {
  const liveOrders = view.orders.some((o) => o.lastValidSlot === null || o.lastValidSlot >= view.observedSlot);
  const activeLegs = view.conditionals.some((c) => c.greater.active || c.less.active);
  if (view.position.lots !== 0n || view.otherPositions.length || liveOrders || activeLegs) return 'A new Futures DCA requires a flat account with no orders or conditional orders';
  if (view.accountEquityMicro === null || view.accountEquityMicro < amountMicro) return 'A new Futures DCA requires the approved allocation and a known USDC baseline';
  return null;
}

export function facts(vm: VenueMarket): DcaMarketFacts {
  if (!vm.tickSize || vm.tickSize <= 0) throw new WorkerRefusal('Missing market tick size');
  return { tickSize: BigInt(vm.tickSize), baseLotsDecimals: vm.baseLotsDecimals };
}

export function engineInput(deploymentId: string, draft: DcaNormalizedDraft, vm: VenueMarket): DcaEngineInput {
  const { leverage, ...shape } = draft.params;
  return { deploymentId, market: draft.market, side: draft.side, leverage, shape, amountMicro: BigInt(draft.amountMicro), facts: facts(vm),
    maintenanceMicro: dcaMaintenance(vm) };
}

/** The round-1 plan at a mark, as operator lines (the dry preview, spec 7). */
export function previewDcaRound(draft: DcaNormalizedDraft, vm: VenueMarket, markPrice: string): string[] {
  const f = facts(vm);
  const { leverage, ...shape } = draft.params;
  const markMicro = parseScaled(markPrice, 6);
  if (markMicro === null || markMicro <= 0n) throw new WorkerRefusal('Invalid mark');
  const tickMicro = tickMicroOf(f);
  const anchor = (markMicro + tickMicro / 2n) / tickMicro;
  const amount = BigInt(draft.amountMicro);
  const plan = planRound(f, { side: draft.side, leverage, shape, capitalMicro: amount, anchorTicks: anchor });
  const usd = (ticks: bigint) => formatScaled(ticks * tickMicro, 6);
  const qty = (lots: bigint) => formatScaled(lots, f.baseLotsDecimals);
  const adm = admission({ facts: f, plan, shape, roundStartEquityMicro: amount, maintenanceMicro: dcaMaintenance(vm), liqSafety: LIQ_SAFETY });
  const b = provisionalBracket(draft.side, shape, anchor);
  return [
    draft.market + ' ' + draft.side + ' ' + leverage + 'x | shape ' + draft.shape + ' | ' + usdcForText(amount) + ' USDC | mark ' + markPrice + ' USD',
    'base ' + qty(plan.baseLots) + ' ' + draft.market + ' at market, limit ' + usd(plan.worstBaseTicks) + ' USD',
    ...plan.adds.map((a) => 'add ' + a.k + ': ' + qty(a.lots) + ' ' + draft.market + ' at ' + usd(a.priceTicks) + ' USD'),
    'provisional take profit ' + usd(b.takeProfit.triggerTicks) + ' USD | stop ' + usd(b.stopLoss.triggerTicks) + ' USD',
    'admission worst loss ' + usdcForText(adm.worstLossMicro) + ' USDC (fees included, funding excluded)' + (adm.issues.length ? ' | REFUSED: ' + adm.issues.join(', ') : ''),
    meetsVenueMinimum(f, plan) ? 'every order meets the venue minimum' : 'REFUSED: an order is below the venue minimum',
  ];
}

/** The reads, signer state and executor the integration supplies (venue fork A, signer and executor forks B). */
export interface DcaRuntimeSources {
  chain(minSlot: bigint): Promise<DcaChainView>;
  mark(): Promise<DcaMark | null>;
  trades(cursor: string | null): Promise<{ readonly rows: readonly DcaTrade[]; readonly complete: boolean; readonly cursor: string | null; readonly unparsed?: readonly string[] }>;
  positions(wants: DcaWants): Promise<readonly DcaPositionRecord[]>;
  orderHistory(wants: DcaWants): Promise<readonly DcaOrderRecord[]>;
  externalFlow(): Promise<boolean>;
  signerState(): Promise<DcaSignerState>;
  /** Caps for an open of `capitalMicro` at `markTicks`, with `otherUsedMicro` of other agents. */
  caps(capitalMicro: bigint, markTicks: bigint, otherUsedMicro: bigint): Promise<boolean>;
  /** Live only: the executor's DCA step, and the journal outcome of an in-flight action. */
  execute?(action: DcaAction, frame: DcaFrame): Promise<DcaJournalOutcome>;
  attempt?(actionId: string, frame: DcaFrame): Promise<DcaJournalOutcome>;
  /** Live only: the outcome of a step that threw before the executor journaled anything, or null to halt (spec 7). */
  unjournaled?(actionId: string, error: unknown): Promise<DcaJournalOutcome | null>;
  /** The signer's own hold cleared with the engine's (its `round_net_loss` hold, ruling 6). */
  clearHold?(): Promise<void>;
  /** Releases connections the factory opened (database pool). */
  close?(): Promise<void>;
  /** The equity baseline the signer uses (audit F20): the session's persisted one, or the one computed at deploy. */
  readonly baselineMicro?: bigint;
}

export type DcaSourceFactory = (ctx: {
  readonly config: PlaneConfig;
  readonly rpcUrl: string;
  readonly owner: string;
  readonly delegate: string | null;
  readonly market: Market;
  readonly live: boolean;
  readonly deploymentId: string;
  readonly startSlot: bigint;
  readonly startTxIndex: number | null;
  /** The operator's Privy wallet id for the agent key. */
  readonly walletId: string;
  readonly draft: DcaNormalizedDraft;
  readonly venueMarket: VenueMarket;
  /** The worker's current frame (null before the session exists): the agent state the signer and executor see. */
  readonly frame: () => DcaFrame | null;
  /** The operator's stop request, the standalone worker's durable owner stop (spec 6). */
  readonly ownerStop: () => boolean;
  /** The persisted session's equity baseline when resuming (audit F20); null for a new deployment. */
  readonly baselineMicro: bigint | null;
  /** Other agents' allocations in this market, from the ledger store (caps exclude this agent). */
  readonly otherAllocations: () => Promise<bigint>;
  /** Hosted agent mode (the plane row, the agent key and the send fence); absent for the standalone worker. */
  readonly agent?: DcaAgentContext;
}) => Promise<DcaRuntimeSources>;

/** What a hosted agent-mode worker hands its sources: the plane's view of the agent. */
export interface DcaAgentContext {
  readonly agentId: string;
  /** The agent key the owner delegated to (the agent row's agentKey). */
  readonly delegate: string;
  /** The last durable agent row the worker read; null until the first read, which blocks new risk (fail closed). */
  readonly durable: DurableAgent;
  readonly ownerOps: Pick<OwnerOpsStore, 'beginSend' | 'marketUsageMicro'>;
}

const outputDir = fileURLToPath(new URL('../out/dca-worker/', import.meta.url));
const log = (s: string) => console.log(s);

export function dcaDeploymentId(owner: string, startSlot: bigint): string {
  return 'dca:' + owner + ':' + startSlot;
}

export function dcaStatus(state: DcaWorkerState) {
  const f = state.frame;
  return f.phase + ' | round ' + f.roundNo + ' ' + f.roundPhase + ' | slot ' + f.observedSlot + ' | ' + state.exposure +
    ' | hold ' + (f.heldReason ?? 'none') + ' | in flight ' + (f.action?.actionId ?? 'none') +
    ' | watch from ' + (f.terminalSlot ?? 'inactive') + ' | watchdog ' + (state.halted ? 'halted' : 'ready');
}

/** Maps the durable agent row to an engine request: the control bridge of hosted agent mode (Grid's rule). */
export function dcaBridgeRequest(row: AgentState | null, phase: DcaAgentPhase, request: DcaRequest): 'pause' | 'resume' | 'stop' | 'exit' | null {
  if (row === null || row === 'stopped' || row === 'error' || row === 'preparing') return 'exit';
  const ending = phase === 'stopping' || phase === 'stopped' || phase === 'stopped_out';
  if (row === 'stopping') return ending || request === 'stop' ? null : 'stop';
  // a held engine pauses too: the app's Pause then Resume lifts the hold (no console on a hosted run, 2026-12-08)
  if (row === 'paused') return (phase === 'running' || phase === 'held') && request === 'none' ? 'pause' : null;
  return phase === 'paused' && request === 'none' ? 'resume' : null; // running or held
}

/** Hosted agent mode, live only: the agent row is the one source of controls; the write-back marks it stopped. */
export interface DcaLoopAgent {
  poll(state: DcaWorkerState): Promise<'pause' | 'resume' | 'stop' | 'exit' | null>;
  command(c: 'pause' | 'resume' | 'stop'): Promise<void>;
  /** After the final watch: marks the agent stopped only on a verified flat account. */
  finish(state: DcaWorkerState): Promise<boolean>;
}

/** The account read at FINALIZED commitment for the write-back's flatness check. */
export type DcaFlatView = Pick<DcaChainView, 'observedSlot' | 'position' | 'orders' | 'conditionals'>;

/** The text of the stopped line: a user stop, or how the agent ended (stopped_out: stop loss, equity floor or venue event). */
export function dcaStoppedText(frame: DcaFrame): string {
  if (frame.phase !== 'stopped_out') return 'Futures DCA stopped. The account is flat in USDC.';
  let reason = 'stop_loss';
  try { reason = dcaLedgerFromJson(frame.ledgerJson).stopReason ?? reason; } catch { /* keep the default */ }
  const why = reason === 'equity_stop' ? 'its equity floor' : reason === 'venue_event' ? 'a Phoenix liquidation or settlement' : 'its stop loss';
  return 'Futures DCA ended at ' + why + ' (' + reason + '). The account is flat in USDC. Deploy again to continue.';
}

export function createDcaLoopAgent(d: {
  agentId: string; market: Market; store: Store; durable: DurableAgent; writeBack: AgentWriteBack; log(s: string): void; now(): number;
  /** Whether the executor journal still has an open attempt for this agent. */
  openAttempts(): Promise<boolean>;
  finalized(minSlot: bigint): Promise<DcaFlatView>;
}): DcaLoopAgent {
  return {
    async poll(state) {
      let row: AgentRecord | null;
      try { row = await d.store.getAgent(d.agentId); } catch {
        d.durable.row = null; // unknown: no new risk until the row reads again
        d.log('WATCHDOG: the agent row could not be read. New risk is blocked.\x07');
        return null;
      }
      d.durable.row = row;
      return dcaBridgeRequest(row?.state ?? null, state.frame.phase, state.request);
    },
    async command(c) {
      const next = await (c === 'pause' ? requestPause : c === 'resume' ? requestResume : requestStop)(d.store, d.agentId);
      if (!next) throw new Error('control not recorded');
    },
    async finish(state) {
      const row = await d.store.getAgent(d.agentId);
      if (!row) return false;
      if (row.state === 'stopped') return true;
      let reason = '';
      if (await d.openAttempts()) reason = 'an executor attempt is still open';
      else {
        try {
          const v = await d.finalized(state.frame.observedSlot);
          const live = (o: DcaChainView['orders'][number]) => o.lastValidSlot === null || o.lastValidSlot >= v.observedSlot;
          if (v.observedSlot < state.frame.observedSlot) reason = 'the finalized read is behind the last observation';
          else if (v.position.lots !== 0n && !state.frame.foreignPositionLeft) reason = 'a position is open';
          else if (v.orders.some(live)) reason = 'an order is live';
          else if (v.conditionals.some((c) => c.greater.active || c.less.active)) reason = 'a take profit or stop order is active';
        } catch { reason = 'the finalized read failed'; }
      }
      const at = new Date(d.now()).toISOString();
      if (!reason) return d.writeBack.stop(d.agentId, row.state, at, dcaStoppedText(state.frame));
      await d.writeBack.hold(d.agentId, row.state, at, reason);
      d.log('WATCHDOG: Futures DCA finished but ' + reason + '. The agent stays stopping (reconcile_pending).\x07');
      return false;
    },
  };
}

type DcaControlsAttach = (handlers: { line(text: string): void; interrupt(): void }) => () => void;

/**
 * The foreground loop: operator commands, one tick at a time, the final watch, then exit. Hosted (under the
 * supervisor): `detach` replaces quit and an interrupt detaches; with a live agent the app's buttons (the agent row)
 * are the controls and the operator's pause, resume and stop are recorded on the row (as the Grid agent worker).
 */
export async function runDcaLoop(a: Pick<DcaArgs, 'interval' | 'ticks' | 'live'> & { readonly hosted?: boolean }, deps: DcaDeps, state: DcaWorkerState, output = log,
  attach: DcaControlsAttach = (handlers) => {
    const input = createInterface({ input: process.stdin, terminal: false });
    input.on('line', handlers.line);
    process.on('SIGINT', handlers.interrupt);
    return () => { input.close(); process.off('SIGINT', handlers.interrupt); };
  }, agent?: DcaLoopAgent) {
  let quit = false;
  let wake: AbortController | undefined;
  const hosted = a.hosted === true;
  const commands = 'status, pause, resume, clear_hold, stop' + (hosted ? ', detach' : a.live ? '' : ', quit');
  const record = (c: 'pause' | 'resume' | 'stop') => {
    agent!.command(c).then(() => { output('Recorded on the agent: ' + c); wake?.abort(); },
      () => output('WATCHDOG: the control was not recorded on the agent. Enter it again.'));
  };
  const line = (text: string) => {
    const c = text.trim().toLowerCase();
    if (c === 'status') { output(dcaStatus(state)); return; }
    if ((c === 'quit' && !a.live && !hosted) || (c === 'detach' && hosted)) quit = true;
    else if (c === 'stop' || c === 'pause' || c === 'resume' || c === 'clear_hold') {
      if (state.halted && c !== 'stop' && c !== 'resume') { output('Halted. Enter status, then stop or resume.'); return; }
      if (state.halted) { state.halted = false; state.haltReason = ''; }
      if (agent && c !== 'clear_hold') record(c);
      else requestDca(state, c);
    } else { output('Unknown command. Valid commands: ' + commands); return; }
    output('Accepted: ' + c);
    wake?.abort();
  };
  const detach = attach({ line, interrupt: () => line(hosted ? 'detach' : a.live ? 'stop' : 'quit') });
  const heartbeat = setInterval(() => { if (state.halted) output(dcaHaltMessage(state)); }, a.interval);
  let ticks = 0;
  try {
    output('Commands: ' + commands + '. Ctrl+C ' + (hosted ? 'detaches after this tick; the agent keeps its orders and its take profit and stop.' :
      a.live ? 'requests Stop and waits through the final watch.' : 'exits after this tick.'));
    while (!quit) {
      if (agent && !state.halted && !state.finished) {
        const request = await agent.poll(state);
        if (request === 'exit') {
          output('The agent is stopped or in error on the plane: no new risk. Exiting.');
          return;
        }
        if (request) requestDca(state, request);
      }
      if (!state.halted && !state.finished) {
        await tickDca(deps, state, COOLDOWN_MS);
        ticks++;
      }
      if (state.finished) {
        output('Final watch complete at slot ' + state.frame.observedSlot);
        if (agent) {
          const stopped = await agent.finish(state).catch(() => false);
          output(stopped ? 'The agent is marked stopped on the plane.' :
            'HALT: the stop could not be verified flat. The agent stays stopping (reconcile_pending). Check the account.');
        }
        return;
      }
      if (a.ticks !== null && ticks >= a.ticks) break;
      if (quit) break;
      wake = new AbortController();
      await delay(Math.min(2_147_483_647, a.interval * 2 ** Math.min(2, state.failures)), undefined, { signal: wake.signal }).catch((error: unknown) => {
        if (!(error instanceof Error && error.name === 'AbortError')) throw error;
      });
    }
    output(hosted ? 'Hosted worker detached after ' + ticks + ' ticks. Orders and the take profit and stop stay; the next worker resumes this agent.' :
      'Dry preview ended after ' + ticks + ' ticks');
  } finally {
    clearInterval(heartbeat);
    detach();
  }
}

export function dcaLock(path: string) {
  try { return acquireJournalLock(path); } catch (error) {
    if (error instanceof SmokeRefusal && error.message.startsWith('another smoke run')) {
      throw new WorkerRefusal('Another worker holds ' + path + '.lock. Verify the recorded process has exited before removing its lock.');
    }
    throw error;
  }
}

/** One deployment's inputs, from the standalone arguments or from the plane store (agent mode). */
export interface DcaRunOptions {
  readonly live: boolean;
  readonly ticks: number | null;
  readonly interval: number;
  readonly owner: string;
  readonly walletId: string;
  readonly startSlot: bigint;
  readonly startTxIndex: number | null;
  readonly draft: DcaNormalizedDraft;
  /** The ledger and signer key: dcaDeploymentId(owner, slot) standalone, agentLedgerKey(agentId) in agent mode. */
  readonly deploymentId: string;
  readonly hosted: boolean;
  /** Agent mode: the plane store, the owner-ops fence and the write-back (null in the dry preview). */
  readonly agent?: {
    readonly context: DcaAgentContext;
    readonly store: Store;
    readonly writeBack: AgentWriteBack | null;
  };
}

export async function runDcaWorker(argv: string[], sources?: DcaSourceFactory) {
  if (argv.some((arg) => arg.startsWith('--agent=') || arg === '--agent')) return runDcaAgentWorker(argv, sources);
  const a = dcaArgs(argv);
  if (a.live && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new WorkerRefusal('Run live in an interactive foreground terminal');
  const draft = approvedDcaDraft(JSON.parse(await readFile(dcaPlanPath(await realpath(dcaPlanPath(a.file))), 'utf8')));
  await runDcaDeployment({ live: a.live, ticks: a.ticks, interval: a.interval, owner: a.owner, walletId: a.walletId, startSlot: a.startSlot,
    startTxIndex: a.startTxIndex, draft, deploymentId: dcaDeploymentId(a.owner, a.startSlot), hosted: false }, sources);
}

function dcaConfig(live: boolean) {
  return loadConfig(live ? process.env : { DATABASE_URL: process.env.DATABASE_URL, SOLANA_RPC_URL: process.env.SOLANA_RPC_URL,
    PHOENIX_API_URL: process.env.PHOENIX_API_URL, KILL_SWITCH: process.env.KILL_SWITCH, STRATEGY_FUTURES_DCA_ENABLED: process.env.STRATEGY_FUTURES_DCA_ENABLED });
}

export async function runDcaDeployment(o: DcaRunOptions, sources?: DcaSourceFactory) {
  const { draft, deploymentId } = o;
  const config = dcaConfig(o.live);
  const rpcUrl = config.solanaRpcUrl ?? (o.live ? null : 'https://api.mainnet-beta.solana.com');
  if (!rpcUrl) throw new WorkerRefusal('Live Futures DCA requires SOLANA_RPC_URL');
  if (o.live && !config.databaseUrl && BigInt(draft.amountMicro) > 20_000_000n) {
    throw new WorkerRefusal('Live file journal requires a supervised allocation of 20 USDC or less');
  }
  const client = createReadClient({ apiUrl: config.phoenixApiUrl, rpcUrl });
  const venue = createRisePhoenixReader({ apiUrl: config.phoenixApiUrl, rpcUrl }, client);
  const vm = (await venue.markets()).find((m) => m.symbol === draft.market);
  const stats = (await venue.marketStats()).find((m) => m.symbol === draft.market);
  if (!vm || !stats) throw new WorkerRefusal('Missing market facts or prices');
  log((o.live ? 'LIVE: Privy signs and the executor sends once' : 'DRY: read-only, recording proposed actions; signer and sender disabled') +
    (o.hosted ? ' | hosted' : '') + (o.agent ? ' | agent ' + o.agent.context.agentId : '') +
    ' | owner ' + o.owner + ' | ' + (config.databaseUrl ? 'Postgres' : outputDir) + ' | tick ' + o.interval / 1000 + ' s');
  for (const line of previewDcaRound(draft, vm, stats.markPrice)) log(line);
  if (!sources) {
    if (o.live) throw new WorkerRefusal('The Futures DCA reads, signer and executor are not wired into this build. Live is refused.');
    log('The Futures DCA reads are not wired into this build: preview only, no tick runs.');
    return;
  }
  const input = engineInput(deploymentId, draft, vm);
  const agentMode = o.agent;
  if (agentMode && !config.databaseUrl) throw new WorkerRefusal('Agent mode requires DATABASE_URL (the plane store holds the agent)');
  const pool = config.databaseUrl ? new pg.Pool({ connectionString: config.databaseUrl }) : null;
  const release = dcaLock(join(outputDir, deploymentId.replaceAll(':', '_')));
  let db: pg.PoolClient | undefined;
  let closeSources: (() => Promise<void>) | undefined;
  try {
    let store: DcaLedgerStore;
    if (agentMode) {
      // The dry agent preview never writes the plane database (as the Grid agent worker).
      if (o.live) {
        db = await pool!.connect();
        store = await postgresDcaLedger(db, deploymentId, true, ORDER_TTL_SLOTS);
      } else {
        store = memoryDcaLedger();
      }
    } else if (pool) {
      db = await pool.connect();
      store = await postgresDcaLedger(db, deploymentId, o.live, ORDER_TTL_SLOTS);
    } else {
      store = o.live || o.ticks === null ? fileDcaLedger(outputDir, deploymentId, o.live, ORDER_TTL_SLOTS) : memoryDcaLedger();
    }
    // Caps exclude this agent: the deploy path's one market usage (all strategies) in agent mode, the ledgers otherwise.
    const others = agentMode ? () => agentMode.context.ownerOps.marketUsageMicro(draft.market, agentMode.context.agentId) : () => store.otherAllocations(draft.market);
    // The factory sees the worker's frame and stop request through these holders, filled once the session exists.
    let current: DcaWorkerState | null = null;
    // the persisted session is read first so the signer keeps the deploy-time equity baseline across restarts (F20)
    const existing = await store.load();
    // an owner stop is the operator's request, a persisted user stop or (hosted) the owner's Stop on the agent row,
    // never an engine stop (F21)
    const userStopped = (st: DcaWorkerState | null) => {
      if (agentMode && agentMode.context.durable.row?.state === 'stopping' && agentMode.context.durable.row.heldReason !== 'reconcile_pending') return true;
      if (!st) return false;
      if (st.request === 'stop') return true;
      try {
        return st.frame.phase === 'stopping' && dcaLedgerFromJson(st.frame.ledgerJson).stopReason === 'user_stop';
      } catch {
        return false;
      }
    };
    const src = await sources({ config, rpcUrl, owner: o.owner, delegate: agentMode?.context.delegate ?? null, market: draft.market, live: o.live, deploymentId,
      startSlot: o.startSlot, startTxIndex: o.startTxIndex, walletId: o.walletId, draft, venueMarket: vm,
      frame: () => current?.frame ?? null, ownerStop: () => userStopped(current),
      baselineMicro: existing !== null && existing.startSlot === o.startSlot && existing.deploymentId === deploymentId ? existing.baselineMicro : null,
      otherAllocations: others, ...(agentMode ? { agent: agentMode.context } : {}) });
    closeSources = src.close;
    const resuming = existing !== null && existing.startSlot === o.startSlot && existing.deploymentId === deploymentId;
    if (existing && !resuming) throw new WorkerRefusal('The journal holds another deployment. Check the deploy slot.');
    const view = await src.chain(existing?.frame.observedSlot ?? o.startSlot);
    const exposure = view.position.lots !== 0n || view.conditionals.some((c) => c.greater.active || c.less.active);
    const refused = dcaStartGuard({ live: o.live, flagOn: config.flags.futuresDca === true, resuming, exposure,
      signerConfigured: config.signer !== null && src.execute !== undefined && src.attempt !== undefined });
    if (refused) throw new WorkerRefusal(refused);
    if (!resuming) {
      const why = newDeploymentRefusal(view, BigInt(draft.amountMicro));
      if (why) throw new WorkerRefusal(why);
    }
    const amount = BigInt(draft.amountMicro);
    const session: DcaSession = existing ?? {
      deploymentId, agentId: agentMode ? agentMode.context.agentId : deploymentId, owner: o.owner, walletId: o.walletId,
      delegate: agentMode ? agentMode.context.delegate : '', market: draft.market,
      draft: draft as unknown as Record<string, unknown>, amountMicro: amount, startSlot: o.startSlot,
      baselineMicro: src.baselineMicro ?? (view.accountEquityMicro !== null && view.accountEquityMicro > amount ? view.accountEquityMicro - amount : 0n),
      frame: startDcaFrame(initialDcaLedger(input, o.startSlot, Date.now()), view.observedSlot),
    };
    const state = dcaWorkerState(session.frame);
    current = state;
    const save = async (frame: DcaFrame, newDecision = false) => {
      try { await store.save({ ...session, frame }, newDecision); } catch (e) { haltDca(state, 'Durable journal write failed', log); throw e; }
    };
    const deps: DcaDeps = {
      // The engine uses the session's baseline (audit F14) instead of deriving its own.
      input: { ...input, baselineMicro: session.baselineMicro }, decide: decideDca, now: Date.now, log, watchdogMs: 120_000, baselineMicro: session.baselineMicro,
      chain: (min) => src.chain(min), mark: () => src.mark(), trades: (c) => src.trades(c), positions: (w) => src.positions(w),
      orderHistory: (w) => src.orderHistory(w), externalFlow: () => src.externalFlow(), signerState: () => src.signerState(),
      caps: async (c, m) => src.caps(c, m, await others()), committedK: () => store.committedK(),
      attempt: src.attempt ?? (async (id) => ({ outcome: { kind: 'failed', actionId: id, reason: 'refused' }, confirmedSlot: null })),
      killSwitch: () => loadConfig({ KILL_SWITCH: process.env.KILL_SWITCH }).flags.killSwitch,
      flagOn: () => loadConfig({ STRATEGY_FUTURES_DCA_ENABLED: process.env.STRATEGY_FUTURES_DCA_ENABLED }).flags.futuresDca === true,
      save, commitSettlement: (s, frame) => store.commitSettlement(s, { ...session, frame }),
      execute: o.live && src.execute ? src.execute : async (action) => dryDcaOutcome(action, log),
      ...(o.live && src.execute && src.unjournaled ? { unjournaled: src.unjournaled } : {}),
      ...(o.live && src.clearHold ? { clearHold: async (held: string | null) => { if (held === 'round_net_loss') await src.clearHold!(); } } : {}),
    };
    await save(session.frame);
    log((resuming ? 'resuming saved ledger' : 'new ledger') + ' | deployment ' + deploymentId + ' | baseline ' + session.baselineMicro + ' micro');
    // Live agent mode: the agent row drives the controls and the write-back marks it stopped (as the Grid agent worker).
    let loopAgent: DcaLoopAgent | undefined;
    if (agentMode && o.live && agentMode.writeBack && pool) {
      const journal = await createPostgresExecutionStore(pool);
      const finalRead = createDcaChainReader(client, finalizedGridAccountRead(rpcUrl));
      loopAgent = createDcaLoopAgent({
        agentId: agentMode.context.agentId, market: draft.market, store: agentMode.store, durable: agentMode.context.durable,
        writeBack: agentMode.writeBack, log, now: Date.now,
        openAttempts: async () => (await journal.listAttempts({ agentId: agentMode.context.agentId, statuses: OPEN_STATUSES })).length > 0,
        finalized: (minSlot) => finalRead(o.owner, draft.market, minSlot),
      });
    }
    await runDcaLoop({ interval: o.interval, ticks: o.ticks, live: o.live, hosted: o.hosted }, deps, state, log, o.hosted ? listenHosted : undefined, loopAgent);
  } finally {
    await closeSources?.().catch(() => {});
    db?.release(true);
    await pool?.end();
    release();
  }
}

// ---- Agent mode (hosted by the supervisor, operator ruling 12; Futures DCA added at the operator's request, 2026-12-06) ----

/** The lock file of a hosted Futures DCA worker (the supervisor checks it before starting one). */
export function dcaAgentLockFile(agentId: string, dir = outputDir) {
  return join(dir, agentLedgerKey(agentId)) + '.lock';
}

export interface ResolvedDcaAgent {
  readonly agentId: string;
  readonly owner: string;
  readonly delegate: string;
  readonly walletId: string;
  readonly startSlot: bigint;
  readonly startSignature: string;
  readonly draft: DcaNormalizedDraft;
}

/** Resolves every input of agent mode from the plane store, failing closed on any mismatch (Grid's rules). */
export async function resolveDcaAgent(src: GridAgentSources, agentId: string): Promise<ResolvedDcaAgent> {
  try { agentLedgerKey(agentId); } catch { throw new WorkerRefusal('Invalid agent id'); }
  const agent = await src.getAgent(agentId);
  if (!agent || agent.strategyId !== 'futures-dca') throw new WorkerRefusal('Unknown Futures DCA agent');
  if (agent.generation === undefined || agent.state === 'preparing') throw new WorkerRefusal('The agent has no confirmed deployment');
  if (!agent.draft) throw new WorkerRefusal('The agent has no stored draft. Deploy again.');
  let draft: DcaNormalizedDraft;
  try { draft = approvedDcaDraft(agent.draft); } catch { throw new WorkerRefusal('The stored Futures DCA draft is invalid. Deploy again.'); }
  if (draft.market !== agent.market || BigInt(draft.amountMicro) !== agent.depositedMicro) throw new WorkerRefusal('The stored draft differs from the agent');
  const op = await src.findDeploy(agentId);
  const tx = op?.transactions[0];
  if (!op || op.kind !== 'deploy' || op.status !== 'confirmed' || op.agentId !== agentId || op.owner !== agent.owner ||
      (op.intent !== undefined && op.intent.agentKey !== agent.agentKey) || !tx?.landed || !/^[1-9][0-9]{0,19}$/.test(tx.slot ?? '') || !tx.signature) {
    throw new WorkerRefusal('Confirmed deploy with a landed slot required');
  }
  const wallet = await src.getAgentWallet(agent.owner);
  if (!wallet || wallet.address !== agent.agentKey || wallet.owner !== agent.owner) throw new WorkerRefusal('Registered Privy wallet must match the agent key');
  return { agentId, owner: agent.owner, delegate: agent.agentKey, walletId: wallet.walletId, startSlot: BigInt(tx.slot!), startSignature: tx.signature, draft };
}

export function dcaAgentArgs(args: string[]) {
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

async function runDcaAgentWorker(argv: string[], sources?: DcaSourceFactory) {
  const g = dcaAgentArgs(argv);
  if (g.envFile) {
    if (!/\.env(\.[A-Za-z0-9_-]+)?$/.test(basename(g.envFile))) throw new WorkerRefusal('--env-file must name an env file');
    process.loadEnvFile(g.envFile);
  }
  // A hosted worker has no terminal: its controls are the agent row (the app's buttons) and the supervisor's detach line.
  if (g.live && !g.hosted && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new WorkerRefusal('Run live in an interactive foreground terminal');
  const config = dcaConfig(g.live);
  if (!config.databaseUrl) throw new WorkerRefusal('Agent mode requires DATABASE_URL (the plane store holds the agent)');
  const rpcUrl = config.solanaRpcUrl ?? (g.live ? null : 'https://api.mainnet-beta.solana.com');
  if (!rpcUrl) throw new WorkerRefusal('Live Futures DCA requires SOLANA_RPC_URL');
  const store = await createPostgresStore(config.databaseUrl, undefined, g.live);
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  pool.on('error', () => undefined);
  // The dry preview never migrates or writes the plane store; it only reads.
  const ownerOps = await createPostgresOwnerOps(config.databaseUrl, undefined, g.live);
  try {
    const journal = await createPostgresExecutionStore(pool, g.live);
    const r = await resolveDcaAgent({ getAgent: (id) => store.getAgent(id), findDeploy: postgresFindDeploy(pool),
      getAgentWallet: (owner) => journal.getAgentWallet(owner) }, g.agentId);
    // The deploy transaction's index in its block: the collateral-history boundary of spec 3.7.
    const client = createReadClient({ apiUrl: config.phoenixApiUrl, rpcUrl });
    const startTxIndex = await createDcaConfirmationReader(client, rpcUrl).transactionIndex(r.startSignature, r.startSlot).catch(() => null);
    if (g.live && startTxIndex === null) throw new WorkerRefusal('The deploy transaction index could not be read. Retrying later.');
    const durable: DurableAgent = { row: null };
    durable.row = await store.getAgent(r.agentId);
    await runDcaDeployment({
      live: g.live, ticks: g.ticks, interval: g.interval, owner: r.owner, walletId: r.walletId, startSlot: r.startSlot, startTxIndex,
      draft: r.draft, deploymentId: agentLedgerKey(r.agentId), hosted: g.hosted,
      agent: { context: { agentId: r.agentId, delegate: r.delegate, durable, ownerOps }, store,
        writeBack: g.live ? postgresAgentWriteBack(pool, { name: 'Futures DCA', receipt: 'futures-dca' }) : null },
    }, sources);
  } finally {
    await ownerOps.close().catch(() => undefined);
    await store.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
  }
}
