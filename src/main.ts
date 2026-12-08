// Plane entry point: `npm run dev` (watch) or `npm start`. Starts the HTTP API. The only background loop is the
// owner's Phoenix session maintenance (refresh and sweep, docs/specs/phoenix-owner-session.md), which signs and
// moves nothing. No worker that signs or moves money runs in this process.
import { serve } from '@hono/node-server';
import { createRpcWalletReader } from './chain/wallet.ts';
import { ConfigError, describeConfig, loadHttpConfig } from './config/env.ts';
import { createApp, createDraftValidator, type LogFn } from './http/app.ts';
import pg from 'pg';
import { createAccountReader } from './venue/phoenix/owner-ops/account.ts';
import { createOwnerInstructionBuilders } from './venue/phoenix/owner-ops/build.ts';
import { createDeployRpc } from './chain/deploy/rpc.ts';
import { createChainRpc } from './chain/sender.ts';
import { createOwnerOperations } from './chain/deploy/service.ts';
import type { OwnerOperations } from './chain/deploy/types.ts';
import { requirePhoenixSession } from './http/phoenix-session.ts';
import { createPrivyWalletClient } from './signer/privy/privy-client.ts';
import { createAgentWalletProvisioner } from './signer/privy/provision.ts';
import { createPostgresExecutionStore } from './store/execution-postgres.ts';
import { createPostgresOwnerOps } from './store/owner-ops-postgres.ts';
import type { OwnerOpsStore } from './store/owner-ops.ts';
import { loadGridHistory } from './strategies/grid/history.ts';
import { createMarketDataService } from './services/market-data.ts';
import { createMemoryStore } from './store/memory.ts';
import { createPostgresStore } from './store/postgres.ts';
import { createAgentPerformance } from './services/agent-performance.ts';
import { runCashFlow } from './venue/phoenix/run-flows.ts';
import { archivedGridPnl } from './venue/phoenix/archived-grid-pnl.ts';
import type { Store } from './store/types.ts';
import { createHyperliquidFundingReader } from './venue/hyperliquid/funding.ts';
import { createPhoenixAuthApi } from './venue/phoenix/owner-session/auth-api.ts';
import { createPostgresSessionStore, SessionStoreConfigError } from './venue/phoenix/owner-session/postgres.ts';
import { createOwnerSessionService, type OwnerSessionService } from './venue/phoenix/owner-session/service.ts';
import type { OwnerSessionStore } from './venue/phoenix/owner-session/store.ts';
import { createReadClient, createRisePhoenixReader } from './venue/phoenix/reader.ts';
import { createOwnerAccountReader } from './venue/phoenix/owner-account.ts';
import { createManualVenue } from './venue/phoenix/manual.ts';
import {localSponsor} from './services/sponsor-client.ts';
import {sponsorshipSchema} from './store/sponsorship.ts';
import { setupChallengeSchema, setupChallenges } from './store/setup-challenges.ts';
import { createOwnerSwapBuilder } from './venue/phoenix/owner-ops/swap-builder.ts';
import { createSwapRpc } from './venue/phoenix/owner-ops/swap-rpc.ts';
import { COMPUTE_UNIT_PRICE_MICRO_LAMPORTS } from './venue/phoenix/owner-ops/build.ts';
import { decideFunding } from './strategies/neutral-carry/funding-rules.ts';
import { BACKTEST_RULES } from './strategies/neutral-carry/config.ts';
import { increaseRoomLots } from './strategies/neutral-carry/caps.ts';
import type { Market } from './domain/markets.ts';
import type { AgentRecord } from './store/types.ts';
import { readLiveDcaLedger } from './store/dca-execution.ts';
import { dcaStatusView } from './strategies/futures-dca/status.ts';
import { readLiveRegimeState } from './store/regime-state.ts';
import { regimeStatusView } from './strategies/regime/state.ts';
import { agentLedgerKey } from './workers/grid-ledger.ts';

const log: LogFn = (level, event, fields) => {
  const line = JSON.stringify({ t: new Date().toISOString(), level, event, ...fields });
  if (level === 'error') console.error(line);
  else console.log(line);
};

const SESSION_MAINTENANCE_MS = 60 * 60_000;

async function main(): Promise<void> {
  let config;
  try {
    config = loadHttpConfig(process.env);
  } catch (err) {
    log('error', 'config_invalid', { detail: err instanceof ConfigError ? err.message : 'unknown' });
    process.exitCode = 1;
    return;
  }

  let store: Store;
  if (config.databaseUrl) {
    store = await createPostgresStore(config.databaseUrl, (name) => log('error', 'postgres_pool_error', { detail: name }));
  } else {
    store = createMemoryStore();
    log('warn', 'memory_store', { detail: 'DATABASE_URL is unset; state is lost on restart. Not for production.' });
  }

  // The owner's Phoenix session: on only with Postgres, a valid key, the pinned host and no PHOENIX_DEBUG variable.
  let sessionStore: OwnerSessionStore | null = null;
  let phoenixSession: OwnerSessionService | null = null;
  const sessionKeys = config.phoenixSession.keys;
  if (!sessionKeys) {
    log('info', 'phoenix_session_off', { detail: config.phoenixSession.offReason ?? 'off' });
  } else if (!config.databaseUrl || store.kind !== 'postgres') {
    log('info', 'phoenix_session_off', { detail: 'the store is not Postgres' });
  } else {
    try {
      sessionStore = await createPostgresSessionStore(config.databaseUrl, (event, name) => log('error', event, { detail: name }));
      phoenixSession = createOwnerSessionService({
        store: sessionStore,
        auth: createPhoenixAuthApi(config.phoenixApiUrl),
        keys: sessionKeys,
        now: Date.now,
        log: (level, event, fields) => log(level, event, fields),
      });
    } catch (err) {
      log('warn', 'phoenix_session_off', { detail: err instanceof SessionStoreConfigError ? err.message : err instanceof Error ? err.name : 'unknown' });
    }
  }

  const opts = { apiUrl: config.phoenixApiUrl };
  const client = createReadClient(opts);
  const phoenix = createRisePhoenixReader(opts, client);
  const hyperliquid = createHyperliquidFundingReader(config.hyperliquidApiUrl);
  const marketData = createMarketDataService(phoenix, hyperliquid);
  // Grid free-range backtests (docs/specs/grid.md section 7). Missing files leave those markets out: Grid then
  // refuses free ranges there (fail closed).
  const gridHistory = loadGridHistory(new URL('../data/grid-history/', import.meta.url));
  log('info', 'grid_history', { markets: [...gridHistory.keys()].join(',') || 'none' });
  // Owner operations (docs/specs/deploy-builder.md v0.7): Postgres and the plane RPC, or 501. Never a signer here.
  let ownerOpsStore: OwnerOpsStore | null = null;
  let ownerOps: OwnerOperations | null = null;
  let executionPool: pg.Pool | null = null;
  if (config.databaseUrl && store.kind === 'postgres' && config.solanaRpcUrl) {
    ownerOpsStore = await createPostgresOwnerOps(config.databaseUrl, (name) => log('error', 'postgres_pool_error', { detail: name }));
    executionPool = new pg.Pool({ connectionString: config.databaseUrl, max: 3 });
    executionPool.on('error', (err) => log('error', 'postgres_pool_error', { detail: err.name }));
    const executionStore = await createPostgresExecutionStore(executionPool);
    await executionPool.query(sponsorshipSchema);
    await executionPool.query(setupChallengeSchema);
    const wp = config.walletProvisioner;
    const provisioner = wp ? createAgentWalletProvisioner({ privy: createPrivyWalletClient(wp.privyAppId, wp.privyAppSecret), executionStore,
      policyId: wp.privyPolicyId, ownerQuorumId: wp.privyOwnerQuorumId, signerQuorumId: wp.privySignerQuorumId, feePayerAddress: wp.feePayerAddress }) : null;
    const builderClient = createReadClient({ apiUrl: config.phoenixApiUrl, rpcUrl: config.solanaRpcUrl });
    const validate = createDraftValidator({ config, marketData, store, now: Date.now, gridHistory, marketUsage: (m) => ownerOpsStore!.marketUsageMicro(m) });
    const opsStore = ownerOpsStore;
    ownerOps = createOwnerOperations({
      ownerOps: opsStore, store, rpc: createDeployRpc(config.solanaRpcUrl), account: createAccountReader(config.solanaRpcUrl, builderClient), instructions: createOwnerInstructionBuilders(builderClient),
      provisioner, flags: () => config.flags, ownerActionsEnabled: config.ownerActionsEnabled,
      // Ruling 12: submit relays an owner-signed agent action once; a Solflare-changed one only with the flag on.
      broadcast: createChainRpc(config.solanaRpcUrl).send, ownerWalletAssertions: process.env.OWNER_SOLFLARE_ASSERTIONS === '1',
      async revalidate(body) {
        const r = await validate(body);
        if (!r.ok) return { ok: false, errors: r.errors };
        const estimate = (r as { estimate?: { markPrice?: string; fundingRuleNow?: 'enter' | 'stay_out' } }).estimate;
        return { ok: true, normalized: r.normalized as unknown as Record<string, unknown>, permissions: r.permissions, ...(estimate?.markPrice ? { markPrice: estimate.markPrice } : {}),
          ...(estimate?.fundingRuleNow ? { fundingRuleNow: estimate.fundingRuleNow } : {}) };
      },
      async gridFacts(m) {
        const snap = (await marketData.snapshots()).get(m);
        if (!snap || snap.venueMarket.tickSize === undefined) throw new Error('market facts unavailable');
        return { tickSize: snap.venueMarket.tickSize, baseLotsDecimals: snap.venueMarket.baseLotsDecimals };
      },
      requireSession: (owner, strategy) => requirePhoenixSession(phoenixSession, owner, strategy),
      endSession: async (owner) => { await phoenixSession?.endPhoenixSession(owner); },
      // Owner-signed swaps (docs/specs/owner-swaps.md): need the owner's Phoenix session service and the plane RPC.
      swaps: phoenixSession ? ownerSwaps(phoenixSession, config.solanaRpcUrl, store) : null,
      now: Date.now, log,
    });
  } else {
    log('info', 'owner_actions_off', { detail: 'needs Postgres and SOLANA_RPC_URL' });
  }

  /** The swap builder and the readiness facts of owner-swaps section 3.2. */
  function ownerSwaps(session: OwnerSessionService, rpcUrl: string, st: Store) {
    const snapshot = async (m: Market) => {
      const s = (await marketData.snapshots()).get(m);
      if (!s) throw new Error('market unavailable');
      return s;
    };
    return {
      builder: createOwnerSwapBuilder({ session, apiUrl: config!.phoenixApiUrl, rpc: createSwapRpc(rpcUrl), unitPriceMicroLamports: COMPUTE_UNIT_PRICE_MICRO_LAMPORTS, log,
        apiMark: async (m) => (await snapshot(m)).stats.markPrice }),
      readiness: {
        killSwitch: () => config!.flags.killSwitch || !config!.flags.neutralCarry,
        async entryEligible(m: Market) {
          const now = Date.now();
          const [s, history] = await Promise.all([snapshot(m), marketData.fundingHistory(m, 'phoenix', now - 168 * 3_600_000, now)]);
          return decideFunding(history, now, { inTrade: false, lastExitAtMs: null }, BACKTEST_RULES, Number(s.stats.fundingApr)).decision.action === 'enter';
        },
        async hedgeFits(m: Market, expectedSpotAtoms: bigint) {
          const s = await snapshot(m);
          const v = s.venueMarket;
          if (v.status !== 'active' || v.isolatedOnly || v.openInterestLots === null || !s.collateral || s.collateral.decimals < v.baseLotsDecimals) return false;
          const lots = expectedSpotAtoms / 10n ** BigInt(s.collateral.decimals - v.baseLotsDecimals);
          // Phoenix's per-trader and global collateral room and the open interest (Fable audit M4); the spot is zero now.
          return lots >= 1n && lots <= increaseRoomLots({ venueMarket: v, collateral: s.collateral, traderSpotAtoms: 0n });
        },
        workerBeat: (agentId: string) => st.carryBeat(agentId),
      },
    };
  }

  const app = createApp({
    ...(executionPool ? { agentPerformance: createAgentPerformance(executionPool, store, {
      cashFlow: (...args) => runCashFlow(client, ...args), archivedGrid: (...args) => archivedGridPnl(client, ...args),
    }) } : {}),
    // Futures DCA round status from the hosted worker's ledger (display only).
    ...(executionPool ? { dcaStatus: async (a: AgentRecord) => {
      const live = await readLiveDcaLedger(executionPool, agentLedgerKey(a.agentId));
      if (!live) return null;
      const snap = (await marketData.snapshots()).get(a.market);
      if (!snap || snap.venueMarket.tickSize === undefined) return null;
      // Each round's open transaction, from the executor's journal (the confirmed opens of this agent, oldest first).
      const opens = await executionPool.query<{ signature: string; created_at: Date }>(
        `SELECT signature, created_at FROM tx_attempts WHERE agent_id=$1 AND purpose='dca_open' AND status='confirmed' AND signature IS NOT NULL ORDER BY created_at`, [a.agentId]);
      return dcaStatusView(live.session, live.settlements, { tickSize: BigInt(snap.venueMarket.tickSize), baseLotsDecimals: snap.venueMarket.baseLotsDecimals },
        opens.rows.map((o) => ({ signature: o.signature, atMs: o.created_at.getTime() })));
    } } : {}),
    // Smart Switch mode and last decision from the hosted worker's state (display only).
    ...(executionPool ? { regimeStatus: async (a: AgentRecord) => {
      const s = await readLiveRegimeState(executionPool, a.agentId);
      return s ? regimeStatusView(s, a) : null;
    } } : {}),
    gridHistory,
    config,
    // Shared 3 s reads for display: every open Trade tab polls this route (Phoenix 429s, 2026-12-06).
    ownerAccount: config.solanaRpcUrl ? createOwnerAccountReader(config.solanaRpcUrl, client, Date.now, { ttlMs: 3000 }) : null,
    marketData,
    store,
    wallets: config.solanaRpcUrl ? createRpcWalletReader(config.solanaRpcUrl) : null,
    now: Date.now,
    log,
    phoenixSession,
    ownerOps,
    manual: ownerOpsStore && config.solanaRpcUrl && process.env.FLIGHT_BUILDER_AUTHORITY ? {
      setupChallenges: executionPool ? setupChallenges(executionPool) : undefined,
      venue: createManualVenue(config.solanaRpcUrl, config.phoenixApiUrl, process.env.FLIGHT_BUILDER_AUTHORITY),
      ops: ownerOpsStore, enabled: process.env.MANUAL_TRADING_ENABLED === '1',
      walletAssertions: process.env.MANUAL_SOLFLARE_ASSERTIONS === '1',
      withdrawWalletAssertions: process.env.OWNER_SOLFLARE_ASSERTIONS === '1',
      orderWalletAssertions: process.env.MANUAL_SOLFLARE_ORDER_ASSERTIONS === '1',
      sponsor: process.env.ONBOARDING_SPONSOR_CONFIG && config.databaseUrl
        ? localSponsor(process.env.ONBOARDING_SPONSOR_CONFIG, config.databaseUrl, config.solanaRpcUrl, process.env.SystemRoot)
        : undefined,
    } : null,
    marketUsage: ownerOpsStore ? (m) => ownerOpsStore!.marketUsageMicro(m) : null,
  });

  // The owner-operation reconciler: reads the chain and settles operations; never signs or sends.
  let reconciling = false;
  const reconciler = ownerOps ? setInterval(() => {
    if (reconciling || !ownerOps) return;
    reconciling = true;
    ownerOps.reconcileOnce()
      .then((n) => { if (n) log('info', 'owner_operations_settled', { count: n }); })
      .catch((err: unknown) => log('error', 'owner_operations_reconcile_failed', { detail: err instanceof Error ? err.name : 'unknown' }))
      .finally(() => { reconciling = false; });
  }, 20_000) : null;
  reconciler?.unref();

  let maintenance: NodeJS.Timeout | null = null;
  let inFlight: Promise<void> | null = null;
  if (phoenixSession) {
    const service = phoenixSession;
    const step = async (name: string, run: () => Promise<number>) => {
      try {
        log('info', 'phoenix_session_maintenance', { step: name, count: await run() });
      } catch (err) {
        log('error', 'phoenix_session_maintenance_failed', { step: name, detail: err instanceof Error ? err.name : 'unknown' });
      }
    };
    // The sweep runs even when the refresh step fails.
    const tick = async () => {
      await step('refresh', () => service.refreshDue());
      await step('sweep', () => service.sweep());
    };
    const start = () => {
      if (inFlight) return; // one tick at a time
      inFlight = tick().finally(() => { inFlight = null; });
    };
    maintenance = setInterval(start, SESSION_MAINTENANCE_MS);
    maintenance.unref();
    start();
  }

  const server = serve({ fetch: app.fetch, port: config.port, ...(process.env.PLANE_LOOPBACK_ONLY === '1' ? { hostname: '127.0.0.1' } : {}) }, (info) => {
    log('info', 'plane_listening', { port: info.port, ...describeConfig(config) });
  });

  const shutdown = (signal: string) => {
    log('info', 'shutdown', { signal });
    if (maintenance) clearInterval(maintenance);
    if (reconciler) clearInterval(reconciler);
    server.close(() => {
      // Let a maintenance tick in flight finish (at most 60 s): exiting between a token rotation and its write
      // would cost the session.
      const wait = inFlight ? Promise.race([inFlight, new Promise((r) => setTimeout(r, 60_000))]) : Promise.resolve();
      wait.finally(() => Promise.allSettled([store.close(), sessionStore?.close(), ownerOpsStore?.close(), executionPool?.end()]).finally(() => process.exit(0)));
    });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  // Name only: a startup error (for example from Postgres) can echo connection details.
  log('error', 'startup_failed', { detail: err instanceof Error ? err.name : 'unknown' });
  process.exitCode = 1;
});
