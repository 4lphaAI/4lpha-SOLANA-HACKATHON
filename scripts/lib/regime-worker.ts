// Smart Switch hosted worker (docs/specs/regime-switch-worker.md section 5): one process per agent, started by
// scripts/agent-supervisor.ts in the operator's console (ruling 12). Dry unless --live is typed. The grid leg is the Grid
// runtime (scripts/lib/grid-worker.ts) with its own Privy signer and executor checks; this file wires reads, storage
// and the decision core (src/workers/regime.ts). Never prints a secret.
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { loadConfig, type PlaneConfig } from '../../src/config/env.ts';
import { createAgentExecutor } from '../../src/executor/executor.ts';
import { unavailableSwapSource } from '../../src/executor/swap.ts';
import { createChainRpc } from '../../src/chain/sender.ts';
import { createMarketDataService } from '../../src/services/market-data.ts';
import { createHyperliquidFundingReader } from '../../src/venue/hyperliquid/funding.ts';
import { createAccountRpc, createChainTraderReader } from '../../src/venue/phoenix/chain-trader.ts';
import { createAgentBuilders } from '../../src/venue/phoenix/agent-builders.ts';
import { createCarryFillReader } from '../../src/venue/phoenix/carry-fills.ts';
import { createCarryValuation } from '../../src/venue/phoenix/owner-account.ts';
import { createPhoenixInspector } from '../../src/venue/phoenix/inspect.ts';
import { createPrivyApi } from '../../src/signer/privy/privy-client.ts';
import { createPrivyAgentSigner } from '../../src/signer/privy/signer.ts';
import { loadFeePayer } from '../../src/signer/privy/fee-payer.ts';
import { initialCheckpoint } from '../../src/store/carry.ts';
import type { OwnerOpsStore } from '../../src/store/owner-ops.ts';
import { initialSwapState } from '../../src/strategies/neutral-carry/swap-phase.ts';
import { startCarryWorker, valuationReliftFromEnv } from '../../src/workers/neutral-carry-live.ts';
import { OPEN_STATUSES, createMemoryExecutionStore, type ExecutionStore } from '../../src/store/execution.ts';
import { createPostgresExecutionStore } from '../../src/store/execution-postgres.ts';
import { createPostgresStore } from '../../src/store/postgres.ts';
import { createPostgresOwnerOps } from '../../src/store/owner-ops-postgres.ts';
import { memoryRegimeState, postgresRegimeState, type RegimeStateStore } from '../../src/store/regime-state.ts';
import { requestPause, requestResume, requestStop } from '../../src/workers/control.ts';
import { agentLedgerKey, memoryGridLedger, postgresGridLedger, type GridLedgerStore } from '../../src/workers/grid-ledger.ts';
import { haltGrid, requestGrid, tickGrid } from '../../src/workers/grid.ts';
import { createRegimeAgent, type AccountRead, type LegHandle, type MarketInputs } from '../../src/workers/regime.ts';
import { initialRegimeState, regimeStatusView, type RegimeLegRecord } from '../../src/strategies/regime/state.ts';
import { sourceFromEnv } from '../../src/strategies/regime/source.ts';
import { candleWindow } from '../../src/strategies/regime/snapshot.ts';
import { HOUR_MS, REGIME_RULES } from '../../src/strategies/regime/config.ts';
import type { Mode } from '../../src/strategies/regime/classifier.ts';
import { StoreConflictError, SwapInFlightError, type AgentRecord, type Store } from '../../src/store/types.ts';
import type { AgentWallet } from '../../src/signer/privy/types.ts';
import type { VenueMarket } from '../../src/venue/phoenix/types.ts';
import { createReadClient, createRisePhoenixReader } from '../../src/venue/phoenix/reader.ts';
import { createGridReader } from '../../src/venue/phoenix/grid-reader.ts';
import { createGridChainReader } from '../../src/venue/phoenix/grid-chain.ts';
import { acquireJournalLock } from './executor-smoke.ts';
import {
  clearStaleLock, finalizedGridAccountRead, listenHosted, openGridRuntime, postgresAgentWriteBack, postgresFindDeploy, storeAgentWriteBack,
  watchGridConnection, workerRpc, type AgentWriteBack, type DurableAgent, type GridAgentSources, type GridArgs, type WriteBackLabel,
} from './grid-worker.ts';
import { WorkerRefusal } from './grid-plan.ts';

const outputDir = fileURLToPath(new URL('../out/regime-worker/', import.meta.url));
const log = (line: string) => console.log(new Date().toISOString().slice(11, 19) + ' ' + line);
export const REGIME_WRITE_BACK: WriteBackLabel = { name: 'Smart Switch', receipt: 'regime' };

/** The lock file a hosted Smart Switch worker holds while it runs. */
export function regimeLockFile(agentId: string, dir = outputDir) {
  return join(dir, agentLedgerKey(agentId)) + '.lock';
}

/** The ledger key of one grid leg (a safe name: agent-<id>-leg<n>). */
export function legLedgerKey(agentId: string, no: number): string {
  if (!Number.isSafeInteger(no) || no < 1) throw new WorkerRefusal('Invalid leg number');
  return agentLedgerKey(agentId) + '-leg' + no;
}

export function regimeArgs(args: string[]) {
  const { values: v } = parseArgs({ args, options: {
    agent: { type: 'string' }, 'env-file': { type: 'string' }, 'tick-seconds': { type: 'string', default: '15' },
    live: { type: 'boolean', default: false }, hosted: { type: 'boolean', default: false }, 'force-target': { type: 'string' },
  } });
  const agentId = v.agent?.trim() ?? '';
  try { agentLedgerKey(agentId); } catch { throw new WorkerRefusal('Supply --agent=<agent id>'); }
  const interval = Number(v['tick-seconds']) * 1000;
  if (!Number.isSafeInteger(interval) || interval < 1000 || interval > 3_600_000) throw new WorkerRefusal('Invalid tick interval');
  const f = v['force-target'];
  if (f !== undefined && !['grid', 'carry', 'flat'].includes(f)) throw new WorkerRefusal('--force-target must be grid, carry or flat');
  if (v.hosted && v['env-file'] !== undefined) throw new WorkerRefusal('--hosted takes its environment from the supervisor, not --env-file');
  return { agentId, envFile: v['env-file'] ?? null, live: v.live, hosted: v.hosted, interval, forced: (f ?? null) as Mode | null };
}

export interface ResolvedRegimeAgent {
  readonly agentId: string;
  readonly owner: string;
  readonly delegate: string;
  readonly walletId: string;
  readonly market: AgentRecord['market'];
  readonly depositedMicro: bigint;
  /** The confirmed deploy operation (the Arbitrage leg's baseline) and the USDC outside the agent's allocation at deploy. */
  readonly deployOperationId: string;
  readonly outsideMicro: bigint;
}

/** Resolves the agent from the plane store, failing closed on any mismatch. */
export async function resolveRegimeAgent(src: GridAgentSources, agentId: string): Promise<ResolvedRegimeAgent> {
  const agent = await src.getAgent(agentId);
  if (!agent || agent.strategyId !== 'regime') throw new WorkerRefusal('Unknown Smart Switch agent');
  if (agent.generation === undefined || agent.state === 'preparing') throw new WorkerRefusal('The agent has no confirmed deployment');
  const draft = agent.draft as Record<string, unknown> | null | undefined;
  if (!draft || draft.strategyId !== 'regime' || draft.market !== agent.market || draft.amountMicro !== agent.depositedMicro.toString()) {
    throw new WorkerRefusal('The stored draft differs from the agent');
  }
  const op = await src.findDeploy(agentId);
  const tx = op?.transactions[0];
  if (!op || op.kind !== 'deploy' || op.status !== 'confirmed' || op.agentId !== agentId || op.owner !== agent.owner ||
      (op.intent !== undefined && (op.intent.agentKey !== agent.agentKey || op.intent.swapsEnabled === true)) || !tx?.landed) {
    throw new WorkerRefusal('Confirmed deploy (swaps off) required');
  }
  const wallet: AgentWallet | null = await src.getAgentWallet(agent.owner);
  if (!wallet || wallet.address !== agent.agentKey || wallet.owner !== agent.owner) throw new WorkerRefusal('Registered Privy wallet must match the agent key');
  const raw = op.baseline?.quoteCollateralRaw;
  if (typeof raw !== 'string' || !/^[0-9]{1,30}$/.test(raw)) throw new WorkerRefusal('Confirmed deploy baseline required');
  const outsideMicro = BigInt(raw) > agent.depositedMicro ? BigInt(raw) - agent.depositedMicro : 0n;
  return { agentId, owner: agent.owner, delegate: agent.agentKey, walletId: wallet.walletId, market: agent.market, depositedMicro: agent.depositedMicro,
    deployOperationId: op.operationId, outsideMicro };
}

/** The Smart Switch stop's write-back: Grid's finalized flat check, with the Smart Switch label. */
export async function finishRegimeStop(d: {
  agentId: string; owner: string; market: AgentRecord['market']; store: Store; journal: ExecutionStore; writeBack: AgentWriteBack;
  finalized(owner: string, market: AgentRecord['market'], minSlot: bigint): Promise<{ observedSlot: bigint; positions: readonly { lots: bigint }[];
    orders: readonly { lastValidSlot: bigint | null }[]; stops: readonly unknown[]; allConditionalCount: number }>;
  now(): number; log(line: string): void;
}, floorSlot: bigint): Promise<boolean> {
  const row = await d.store.getAgent(d.agentId);
  if (!row) return false;
  if (row.state === 'stopped') return true;
  const open = await d.journal.listAttempts({ agentId: d.agentId, statuses: OPEN_STATUSES });
  const settled = (await d.journal.maxSettledSlot(d.agentId)) ?? 0n;
  const floor = settled > floorSlot ? settled : floorSlot;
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
  if (row.heldReason !== 'reconcile_pending') await d.writeBack.hold(d.agentId, row.state, at, reason);
  d.log('WATCHDOG: Smart Switch stop not verified flat (' + reason + '). The agent stays stopping (reconcile_pending).');
  return false;
}

export async function runRegimeWorker(argv: string[]) {
  const g = regimeArgs(argv);
  if (g.envFile) {
    if (!/\.env(\.[A-Za-z0-9_-]+)?$/.test(basename(g.envFile))) throw new WorkerRefusal('--env-file must name an env file');
    process.loadEnvFile(g.envFile);
  }
  if (g.live && !g.hosted && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new WorkerRefusal('Run live in an interactive foreground terminal');
  const config = loadConfig(g.live ? process.env : { DATABASE_URL: process.env.DATABASE_URL, SOLANA_RPC_URL: process.env.SOLANA_RPC_URL,
    PHOENIX_API_URL: process.env.PHOENIX_API_URL, KILL_SWITCH: process.env.KILL_SWITCH, STRATEGY_REGIME_ENABLED: process.env.STRATEGY_REGIME_ENABLED });
  if (!config.databaseUrl) throw new WorkerRefusal('Smart Switch requires DATABASE_URL (the plane store holds the agent)');
  if (g.live && !config.flags.regime) throw new WorkerRefusal('Live requires STRATEGY_REGIME_ENABLED=1');
  const source = sourceFromEnv(process.env.REGIME_DECISION_SOURCE, g.forced);
  const rpcUrl = workerRpc(g.live, config.solanaRpcUrl, log);
  const store = await createPostgresStore(config.databaseUrl, undefined, g.live);
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  pool.on('error', () => undefined);
  const ownerOps = await createPostgresOwnerOps(config.databaseUrl, undefined, g.live);
  const lockPath = regimeLockFile(g.agentId).replace(/\.lock$/, '');
  if (clearStaleLock(lockPath + '.lock') !== 'free') throw new WorkerRefusal('Another Smart Switch worker holds this agent');
  const release = acquireJournalLock(lockPath);
  let stateClient: pg.PoolClient | undefined;
  const legClients = new Map<number, pg.PoolClient>();
  try {
    const durableJournal = await createPostgresExecutionStore(pool, g.live);
    const journal: ExecutionStore = g.live ? durableJournal : createMemoryExecutionStore();
    const r = await resolveRegimeAgent({ getAgent: id => store.getAgent(id), findDeploy: postgresFindDeploy(pool),
      getAgentWallet: owner => durableJournal.getAgentWallet(owner) }, g.agentId);
    let stateStore: RegimeStateStore;
    if (g.live) {
      stateClient = await pool.connect();
      stateStore = await postgresRegimeState(stateClient, r.agentId, true);
    } else stateStore = memoryRegimeState();
    const saved = await stateStore.load();
    const initial = saved ? { ...saved, testMode: g.forced !== null } : initialRegimeState(r.agentId, new Date().toISOString(), g.forced !== null);
    log((g.live ? 'LIVE Smart Switch: the grid leg signs through Privy and sends once' : 'DRY Smart Switch: read-only; legs, controls and state in memory') +
      (g.hosted ? ' | hosted' : '') + ' | agent ' + r.agentId + ' | ' + r.market + ' | source ' + source.id + (g.forced ? ' (test mode: ' + g.forced + ')' : '') +
      ' | mode ' + initial.mode + (saved ? ' (resumed)' : ''));

    const client = createReadClient({ apiUrl: config.phoenixApiUrl, rpcUrl });
    const venue = createRisePhoenixReader({ apiUrl: config.phoenixApiUrl, rpcUrl }, client);
    const grid = createGridReader(client, rpcUrl);
    const finalized = createGridChainReader(client, finalizedGridAccountRead(rpcUrl));
    const writeBack = g.live ? postgresAgentWriteBack(pool, REGIME_WRITE_BACK) : storeAgentWriteBack(store, REGIME_WRITE_BACK);
    const durable: DurableAgent = { row: null };
    const killSwitch = () => loadConfig({ KILL_SWITCH: process.env.KILL_SWITCH }).flags.killSwitch;

    // Phoenix reads: candles and funding once per settled hour (retried on failure), markets every 10 minutes.
    let hourly: { key: number; at: number; candles: MarketInputs['candles']; funding: MarketInputs['funding'] } | null = null;
    let markets: { at: number; vm: VenueMarket } | null = null;
    const inputs = async (nowMs: number): Promise<MarketInputs> => {
      const key = Math.floor((nowMs - REGIME_RULES.settleMs) / HOUR_MS);
      // The last closed hour's bar must be in the cache; Phoenix can publish it late, so retry once a minute until it is.
      const lastClosed = new Date(key * HOUR_MS - HOUR_MS).toISOString();
      const late = hourly !== null && nowMs - hourly.at >= 60_000 && !hourly.candles.some(c => c.t === lastClosed);
      if (!hourly || hourly.key !== key || late) {
        const w = candleWindow(nowMs);
        const [candles, funding] = await Promise.all([venue.candles(r.market, '1h', w.fromMs, w.toMs), venue.fundingHistory(r.market, nowMs - 8 * 24 * HOUR_MS, nowMs)]);
        hourly = { key, at: nowMs, candles, funding };
      }
      if (!markets || nowMs - markets.at > 600_000) {
        const vm = (await venue.markets()).find(m => m.symbol === r.market);
        if (!vm) throw new Error('market unavailable');
        markets = { at: nowMs, vm };
      }
      const stats = (await venue.marketStats()).find(m => m.symbol === r.market);
      if (!stats) throw new Error('market prices unavailable');
      const liveApr = Number(stats.fundingApr);
      return { candles: hourly.candles, funding: hourly.funding, liveApr: Number.isFinite(liveApr) ? liveApr : null, markPrice: stats.markPrice,
        oraclePrice: stats.oraclePrice, asOfMs: Date.parse(stats.asOf), venueMarket: markets.vm };
    };
    const account = async (): Promise<AccountRead> => {
      const floor = (await journal.maxSettledSlot(r.agentId)) ?? 0n;
      const v = await grid.read(r.owner, r.market, floor);
      if (v.owner !== r.owner || v.market !== r.market) throw new Error('Account mismatch');
      const exposure = v.positions.some(p => p.lots !== 0n) || v.orders.some(o => o.lastValidSlot === null || o.lastValidSlot >= v.observedSlot) ||
        v.stops.length > 0 || v.allConditionalCount > 0 || v.delegate !== r.delegate;
      return { observedSlot: v.observedSlot, exposure, equityMicro: v.accountEquityMicro };
    };
    const ledgerFor = async (record: RegimeLegRecord): Promise<GridLedgerStore> => {
      const key = legLedgerKey(r.agentId, record.no);
      if (!g.live) return memoryGridLedger();
      legClients.get(record.no)?.release(true);
      const c = await pool.connect();
      legClients.set(record.no, c);
      return postgresGridLedger(c, r.owner, true, key);
    };
    const openLeg = async (record: RegimeLegRecord): Promise<LegHandle> => {
      const ledger = await ledgerFor(record);
      const holder: { rt?: Awaited<ReturnType<typeof openGridRuntime>> } = {};
      const failure = (reason: string) => { if (holder.rt) haltGrid(holder.rt.state, reason, log); else log('HALT: ' + reason); };
      const c = legClients.get(record.no);
      if (c) watchGridConnection(c, failure);
      const a: GridArgs = { ticks: null, live: g.live, owner: r.owner, walletId: r.walletId, startSlot: BigInt(record.startSlot), interval: g.interval, file: '' };
      const rt = await openGridRuntime(a, record.draft, config, ledger, journal, rpcUrl, failure,
        { agentId: r.agentId, store, ownerOps, approved: { plan: record.plan, delegate: r.delegate }, writeBack: null,
          leg: { liveEnabled: config.flags.regime, durable } });
      holder.rt = rt;
      return {
        phase: () => rt.state.frame.ledger.phase,
        stopReason: () => rt.state.frame.ledger.stopReason,
        request: () => rt.state.request,
        ask: (q) => requestGrid(rt.state, q),
        finished: () => rt.state.finished,
        halted: () => rt.state.halted,
        observedSlot: () => rt.state.frame.observedSlot,
        tick: () => tickGrid(rt.deps, rt.state),
        settle: async () => { await rt.state.reconciliation?.catch(() => undefined); },
        close: async () => { legClients.get(record.no)?.release(); legClients.delete(record.no); },
      };
    };
    const hasLedger = async (record: RegimeLegRecord) => {
      if (!g.live) return false;
      const q = await pool.query('SELECT 1 FROM grid_worker_ledgers WHERE owner=$1 AND live=true', [legLedgerKey(r.agentId, record.no)]).catch(() => null);
      return q === null ? true : (q.rowCount ?? 0) > 0;
    };
    const agent = createRegimeAgent({
      agentId: r.agentId, market: r.market, depositedMicro: r.depositedMicro, source, store: stateStore, now: Date.now, log, killSwitch,
      readRow: () => store.getAgent(r.agentId),
      setDurable: (row) => { durable.row = row; },
      inputs, account,
      usage: () => ownerOps.marketUsageMicro(r.market, r.agentId),
      openLeg, hasLedger,
      finishStop: async (floor) => {
        if (!g.live) { log('DRY: the agent is stopping; a live worker would run the finalized flat check now.'); return true; }
        return finishRegimeStop({ agentId: r.agentId, owner: r.owner, market: r.market, store, journal, writeBack, finalized, now: Date.now, log }, floor);
      },
      activity: async (text, receipt) => {
        log(text);
        if (g.live) await store.appendActivity({ agentId: r.agentId, t: new Date().toISOString(), kind: 'regime_switch', text, signature: null, receipt }).catch(() => undefined);
      },
      // Stage 2: the Arbitrage leg (docs/specs/regime-switch-worker.md section 7), live only (dry never writes the plane store).
      enterCarry: async (row) => {
        if (!g.live) { log('DRY: a live worker would offer the Arbitrage swap now.'); return false; }
        if (row.generation === undefined) return false;
        try {
          await store.commitCarry(row, { state: 'held', heldReason: 'swap_in_pending', carrySwap: initialSwapState(row.generation, Date.now()) },
            initialCheckpoint(r.outsideMicro));
          return true;
        } catch (error) {
          if (error instanceof StoreConflictError) return false;
          throw error;
        }
      },
      exitCarry: async (row) => {
        if (!g.live) return false;
        try {
          return (await store.updateAgentUnlessSwapOpen(r.agentId,
            { state: 'stopping', heldReason: null, pausedFrom: { state: 'running', reason: null } }, row.state)) !== null;
        } catch (error) {
          if (error instanceof StoreConflictError || error instanceof SwapInFlightError) return false;
          throw error;
        }
      },
      openCarry: async () => {
        if (!g.live) throw new WorkerRefusal('The Arbitrage leg runs live only');
        return openCarryLeg({ config, store, journal, ownerOps, agentId: r.agentId, deployOperationId: r.deployOperationId, log });
      },
    }, initial);

    let quit = false;
    let wake: AbortController | undefined;
    const record = (c: 'pause' | 'resume' | 'stop') => {
      if (!g.live) { log('DRY: controls are the app\'s buttons; nothing is recorded.'); return; }
      (c === 'pause' ? requestPause : c === 'resume' ? requestResume : requestStop)(store, r.agentId)
        .then(() => { log('Recorded on the agent: ' + c); wake?.abort(); }, () => log('WATCHDOG: the control was not recorded. Enter it again.'));
    };
    const detachInput = listenHosted({
      line: (text) => {
        const c = text.trim().toLowerCase();
        if (c === 'status') { log(JSON.stringify(regimeStatusView(agent.state()))); return; }
        if (c === 'detach') { quit = true; wake?.abort(); return; }
        if (c === 'pause' || c === 'resume' || c === 'stop') { record(c); return; }
        log('Unknown command. Valid commands: status, pause, resume, stop, detach');
      },
      interrupt: () => { quit = true; wake?.abort(); },
    });
    let failures = 0;
    try {
      while (!quit) {
        try {
          const step = await agent.tick();
          failures = 0;
          if (step === 'exit') { log('The agent is stopped on the plane. Worker exits.'); break; }
        } catch (error) {
          failures++;
          log('WATCHDOG: Smart Switch tick failed (' + (error instanceof Error ? error.name : 'error') + ', streak ' + failures + '). Retrying.');
        }
        if (quit) break;
        wake = new AbortController();
        await delay(Math.min(g.interval * 2 ** Math.min(failures, 4), 300_000), undefined, { signal: wake.signal }).catch(() => undefined);
      }
      if (quit) log('Detached. Orders and the on-chain stop stay; the next worker resumes this agent.');
    } finally {
      await agent.detach();
      detachInput();
    }
  } finally {
    for (const c of legClients.values()) c.release(true);
    stateClient?.release(true);
    release();
    await ownerOps.close().catch(() => undefined);
    await store.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
  }
}

/**
 * Stage 2: Neutral Carry's live worker in leg mode for a Smart Switch agent (the same executor, Privy signer and checks
 * as the hosted Arbitrage worker, scripts/lib/carry-worker.ts). The signer and executor read the `regime` row as it is:
 * they allow carry purposes and refuse grid ones. The owner signs every swap; the agent key never swaps.
 */
export async function openCarryLeg(d: { config: PlaneConfig; store: Store; journal: ExecutionStore; ownerOps: Pick<OwnerOpsStore, 'beginSend'>;
  agentId: string; deployOperationId: string; log: (line: string) => void }) {
  const cfg = d.config;
  if (!cfg.solanaRpcUrl || cfg.phoenixApiUrl !== 'https://perp-api.phoenix.trade') throw new WorkerRefusal('Require configured RPC and official Phoenix API');
  const settings = cfg.signer;
  if (!settings) throw new WorkerRefusal('Signer settings required');
  const client = createReadClient({ apiUrl: cfg.phoenixApiUrl, rpcUrl: cfg.solanaRpcUrl });
  const phoenix = createRisePhoenixReader({ apiUrl: cfg.phoenixApiUrl }, client);
  const hyper = createHyperliquidFundingReader(cfg.hyperliquidApiUrl);
  const history = createMarketDataService(phoenix, hyper);
  const marketData = { fundingHistory: history.fundingHistory, snapshots: () => createMarketDataService(phoenix, hyper).snapshots() };
  const builders = createAgentBuilders(client);
  const traders = createChainTraderReader(client, createAccountRpc(cfg.solanaRpcUrl, true));
  const rpc = createChainRpc(cfg.solanaRpcUrl);
  const killSwitch = () => loadConfig({ KILL_SWITCH: process.env.KILL_SWITCH }).flags.killSwitch || !cfg.flags.regime;
  const feePayer = await loadFeePayer(settings.feePayerSecret);
  const a = await d.store.getAgent(d.agentId);
  if (!a || a.strategyId !== 'regime' || feePayer.address === a.owner || feePayer.address === a.agentKey) throw new WorkerRefusal('Invalid fee payer or agent');
  const signer = createPrivyAgentSigner({ feePayer, privy: createPrivyApi({ appId: settings.privyAppId, appSecret: settings.privyAppSecret,
    authorizationKey: settings.privyAuthorizationKey }), config: { policyId: settings.privyPolicyId, ownerQuorumId: settings.privyOwnerQuorumId,
    signerQuorumId: settings.privySignerQuorumId }, inspector: createPhoenixInspector(client), agents: d.store, executionStore: d.journal, chain: rpc, killSwitch });
  const executor = createAgentExecutor({ store: d.store, executionStore: d.journal, signer, chain: rpc, traders, builders, swaps: unavailableSwapSource,
    beginSend: (input) => d.ownerOps.beginSend(input),
    marks: { async read(market) {
      const stats = (await phoenix.marketStats()).find(s => s.symbol === market);
      if (!stats) throw new Error('mark unavailable');
      return stats;
    } }, computeUnitPrice: 100_000n, feePayer: feePayer.address, killSwitch, allowMemoryStore: false });
  const worker = await startCarryWorker({ store: d.store, journal: d.journal, executor, marketData, traders, market: builders.market,
    value: createCarryValuation(client), fills: createCarryFillReader(client, 15_000, async sig => {
      const { status } = await rpc.signatureStatus(sig, true);
      return status && !status.failed && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized') ? status.slot : null;
    }), session: null, swapPathEnabled: false, now: Date.now, killSwitch, regimeLeg: true,
    valuationRelift: valuationReliftFromEnv(process.env.CARRY_VALUATION_RELIFT_AGENTS),
    log: (level, event, fields) => d.log(`[carry ${level}] ${event} ${JSON.stringify(fields ?? {})}`) }, d.agentId, d.deployOperationId);
  return { tick: () => worker.tick(), close: () => worker.close() };
}
