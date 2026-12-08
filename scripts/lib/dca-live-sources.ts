// The live Futures DCA source factory (docs/specs/futures-dca.md sections 6 and 7): the real Phoenix reads (fork A),
// the real executor (fork B2) and the real DCA signer checks (fork B1), assembled by dca-runtime.ts exactly as the
// offline end-to-end tests assemble them. Only the operator starts it, with --live typed in a foreground terminal.
// Storage follows the Grid worker: Postgres (DATABASE_URL) for anything unattended; the write-through file journal
// only for a supervised allocation of 20 USDC or less (runDcaWorker enforces that bound before calling this).
import { existsSync, mkdirSync, openSync, closeSync, fsyncSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createChainRpc } from '../../src/chain/sender.ts';
import type { MarkSource } from '../../src/executor/executor.ts';
import { loadFeePayer } from '../../src/signer/privy/fee-payer.ts';
import { createPrivyApi } from '../../src/signer/privy/privy-client.ts';
import type { DcaDeployment, DcaMarkBucket } from '../../src/signer/privy/dca.ts';
import { createPostgresDcaSignerStore, DcaSignerConflict, decodeDoc, EMPTY_DCA_SIGNER_DOC, encodeDoc, type DcaSignerStore } from '../../src/store/dca-signer.ts';
import { createPostgresExecutionStore } from '../../src/store/execution-postgres.ts';
import type { ExecutionStore } from '../../src/store/execution.ts';
import type { AgentState } from '../../src/store/types.ts';
import { dcaMaintenance } from '../../src/strategies/futures-dca/caps.ts';
import type { DcaMark } from '../../src/strategies/futures-dca/io.ts';
import { tickMicroOf, type DcaMarketFacts } from '../../src/strategies/futures-dca/plan.ts';
import { createAgentBuilders } from '../../src/venue/phoenix/agent-builders.ts';
import { createAccountRpc, createChainTraderReader } from '../../src/venue/phoenix/chain-trader.ts';
import { createDcaConfirmationReader } from '../../src/venue/phoenix/dca-confirmation.ts';
import {
  phoenixCollateralPage, phoenixPositionApi, pollDcaTrades, readDcaOrderRows, readDcaPositions, readExternalFlow,
} from '../../src/venue/phoenix/dca-history.ts';
import { createDcaChainReader, touchWithSplines } from '../../src/venue/phoenix/dca-reader.ts';
import { exactTicks } from '../../src/venue/phoenix/dca-parse.ts';
import { gridAccountRead } from '../../src/venue/phoenix/grid-chain.ts';
import { historyPage } from '../../src/venue/phoenix/grid-history.ts';
import { createDcaInspect } from '../../src/venue/phoenix/inspect-dca.ts';
import { createPhoenixInspector } from '../../src/venue/phoenix/inspect.ts';
import { createReadClient, createRisePhoenixReader } from '../../src/venue/phoenix/reader.ts';
import { numberToPlain, parseScaled } from '../../src/lib/decimal.ts';
import { assembleDcaRuntime, type DcaRuntimeEdges, type DcaVenue } from './dca-runtime.ts';
import type { DcaRuntimeSources, DcaSourceFactory } from './dca-worker.ts';
import { checkWorkerWallet } from './grid-worker.ts';
import { openFileJournal } from './executor-smoke.ts';
import { WorkerRefusal } from './grid-plan.ts';

const outputDir = fileURLToPath(new URL('../out/dca-worker/', import.meta.url));

/** The nearest tick of a decimal USD price (the mark is an index price, not on the tick grid; Grid's rounding). */
export function nearestTick(usd: string, tickMicro: bigint): bigint {
  const n = parseScaled(usd, 6);
  if (n === null || n <= 0n) throw new Error('Invalid market price');
  return (n + tickMicro / 2n) / tickMicro;
}

/**
 * A write-through file store for the signer's document, for the supervised file-journal mode only (as the executor's
 * file journal): every save is flushed and renamed before it returns, so a restart never loses a pending bound or a
 * reservation. Compare-and-set on the version, as the Postgres store.
 */
export function fileDcaSignerStore(path: string): DcaSignerStore {
  const read = (): Record<string, { version: number; json: string }> => {
    if (!existsSync(path)) return {};
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object') throw new Error('corrupt signer file');
    return raw as Record<string, { version: number; json: string }>;
  };
  return {
    kind: 'memory',
    async load(id) {
      const r = read()[id];
      return r ? { version: r.version, doc: decodeDoc(r.json) } : { version: 0, doc: EMPTY_DCA_SIGNER_DOC };
    },
    async save(id, expected, doc) {
      const all = read();
      const cur = all[id]?.version ?? 0;
      if (cur !== expected) throw new DcaSignerConflict('signer state version changed');
      all[id] = { version: cur + 1, json: encodeDoc(doc) };
      mkdirSync(dirname(path), { recursive: true });
      const tmp = path + '.tmp';
      const fd = openSync(tmp, 'w');
      try {
        writeSync(fd, JSON.stringify(all, null, 2) + '\n');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, path);
      return cur + 1;
    },
  };
}

/** The agent state the signer and executor see, from the worker's phase (standalone mode, as the Grid worker). */
export function agentStateOf(phase: string | undefined): AgentState {
  if (phase === undefined) return 'running';
  if (phase === 'stopped' || phase === 'stopped_out') return 'stopped';
  if (phase === 'held') return 'held';
  if (phase === 'paused') return 'paused';
  if (phase === 'stopping') return 'stopping';
  return 'running';
}

/**
 * Hosted agent mode: the plane row's state wins unless it is running; then the local phase decides (as the Grid agent
 * worker). An unread row is `paused`: no new risk, while protection and exits continue.
 */
export function mergeDcaState(row: AgentState | null, phase: string | undefined): AgentState {
  if (row === null) return 'paused';
  return row === 'running' ? agentStateOf(phase) : row;
}

export const liveDcaSourceFactory: DcaSourceFactory = async (ctx) => {
  const { config, rpcUrl, owner, market, draft, venueMarket: vm } = ctx;
  const client = createReadClient({ apiUrl: config.phoenixApiUrl, rpcUrl });
  const venueReader = createRisePhoenixReader({ apiUrl: config.phoenixApiUrl, rpcUrl }, client);
  await client.exchange.ready();
  if (!vm.tickSize) throw new WorkerRefusal('Missing market tick size');
  const facts: DcaMarketFacts = { tickSize: BigInt(vm.tickSize), baseLotsDecimals: vm.baseLotsDecimals };
  const tickMicro = tickMicroOf(facts);
  const chainRead = createDcaChainReader(client, gridAccountRead(rpcUrl));
  const trader = await client.pda.getTraderAddress({ authority: owner as Parameters<typeof client.pda.getTraderAddress>[0]['authority'], traderPdaIndex: 0, subaccountIndex: 0 });
  const historyFacts = (symbol: string) => {
    const m = client.exchange.instructionContext(symbol)?.market;
    if (!m) throw new Error('unknown market');
    const baseLotsDecimals = Number(m.baseLotsDecimals);
    return { symbol, tickMicro: BigInt(m.tickSize) * 10n ** BigInt(baseLotsDecimals), baseLotsDecimals };
  };
  const stats = async () => {
    const s = (await venueReader.marketStats()).find((m) => m.symbol === market);
    if (!s) throw new Error('Missing market prices');
    return s;
  };
  if (ctx.startTxIndex === null && ctx.live) throw new WorkerRefusal('Live Futures DCA requires --start-tx-index (the deploy transaction index, for the collateral-history boundary)');
  const deployTxIndex = ctx.startTxIndex ?? 0;
  const venue: DcaVenue = {
    async chain(minSlot) {
      const [v, book] = await Promise.all([chainRead(owner, market, minSlot), client.api.orderbook().getOrderbook(market)]);
      if (book.symbol !== market) throw new Error('foreign book');
      return { ...v, bestBidTicks: touchWithSplines(book.bids, v.bestBidTicks, true, tickMicro), bestAskTicks: touchWithSplines(book.asks, v.bestAskTicks, false, tickMicro) };
    },
    async mark(): Promise<DcaMark> {
      const s = await stats();
      return { markTicks: nearestTick(s.markPrice, tickMicro), oracleTicks: nearestTick(s.oraclePrice, tickMicro), asOfMs: Date.parse(s.asOf) };
    },
    async markHistory(fromMs, toMs): Promise<DcaMarkBucket[]> {
      const candles = await client.api.candles().getCandles(market, { timeframe: '1m', startTime: fromMs, endTime: toMs });
      return candles.map((c) => {
        const startMs = c.time > 1e12 ? c.time : c.time * 1000;
        const native = c.markLow !== undefined && c.markHigh !== undefined && c.externalSource === undefined;
        return {
          startMs, endMs: startMs + 60_000, native,
          lowTicks: native ? exactTicks(numberToPlain(c.markLow!), tickMicro) : 0n,
          highTicks: native ? exactTicks(numberToPlain(c.markHigh!), tickMicro) : 0n,
        };
      });
    },
    async tradesAfter(cursor) {
      const r = await pollDcaTrades(cursor, (c) => historyPage(client, trader, 'trades_v2', c), historyFacts);
      if (!r.available) throw new Error('trade history unavailable');
      return r.value;
    },
    async tradesSince(sinceSlot) {
      const r = await pollDcaTrades(null, (c) => historyPage(client, trader, 'trades_v2', c), historyFacts);
      if (!r.available || !r.value.complete || r.value.unparsed.length) throw new Error('trade history incomplete');
      return r.value.rows.filter((t) => t.slot >= sinceSlot);
    },
    async positions(q) {
      const r = await readDcaPositions(phoenixPositionApi(client, owner, market), market, q);
      if (!r.available) throw new Error('positions unavailable');
      return r.value;
    },
    async orderRows(q) {
      const r = await readDcaOrderRows((c) => historyPage(client, trader, 'orders_v2', c, market), market, facts.baseLotsDecimals, q);
      if (!r.available) throw new Error('order history unavailable');
      return r.value;
    },
    async externalFlow() {
      const r = await readExternalFlow(phoenixCollateralPage(client, trader), { slot: ctx.startSlot, slotIndex: deployTxIndex });
      if (!r.available) throw new Error('collateral history unavailable');
      return r.value;
    },
    async venueMarket() {
      const m = (await venueReader.markets()).find((x) => x.symbol === market);
      if (!m?.tickSize || BigInt(m.tickSize) !== facts.tickSize || m.baseLotsDecimals !== facts.baseLotsDecimals) throw new Error('Market units changed');
      return m;
    },
  };
  // The dry preview reads only: no signer, no executor, nothing that could send.
  const readOnly: Pick<DcaRuntimeSources, 'chain' | 'mark' | 'trades' | 'positions' | 'orderHistory' | 'externalFlow'> = {
    chain: (min) => venue.chain(min),
    mark: () => venue.mark(),
    trades: (c) => venue.tradesAfter(c),
    positions: (w) => venue.positions({ positionIds: w.positionIds, sinceSlot: w.positionsSinceSlot }),
    orderHistory: (w) => venue.orderRows({ instructions: w.orderRows, orderSeqs: w.orderSeqs, clientOrderIds: [] }),
    externalFlow: () => venue.externalFlow(),
  };
  const { leverage, ...shape } = draft.params;
  if (!ctx.live) {
    return {
      ...readOnly,
      signerState: async () => ({ stopLatched: false, backupFrozen: false, terminal: false }),
      async caps() { return false; }, // the preview never opens a round
    };
  }
  const keys = config.signer;
  // The flag rule (a new deployment needs it on; a resume or existing exposure may start with it off, R27) is the
  // start guard's, in runDcaWorker; the executor and signer re-check the flag before every risk-adding send.
  if (!keys) throw new WorkerRefusal('Live requires the plane signer settings');
  const agent = ctx.agent;
  if (agent && !config.databaseUrl) throw new WorkerRefusal('Agent mode requires DATABASE_URL (the plane store holds the agent)');
  const pool = config.databaseUrl ? new pg.Pool({ connectionString: config.databaseUrl }) : null;
  let journal: ExecutionStore;
  let signerStore: DcaSignerStore;
  if (pool) {
    journal = await createPostgresExecutionStore(pool);
    signerStore = await createPostgresDcaSignerStore(pool);
  } else {
    const base = join(outputDir, ctx.deploymentId.replaceAll(':', '_'));
    journal = await openFileJournal(base + '.journal.json');
    signerStore = fileDcaSignerStore(base + '.signer.json');
  }
  // The agent key is the account's position authority now; the operator's Privy wallet must be the same key.
  const first = await venue.chain(ctx.startSlot);
  // Hosted: the account must be delegated to the agent row's key, and the registered wallet must already be that key.
  if (agent && first.delegate !== agent.delegate) throw new WorkerRefusal('The account is not delegated to this agent key');
  await checkWorkerWallet(journal, owner, first.delegate, ctx.walletId, agent ? undefined : process.env.GATE_PRIVY_WALLET_ADDRESS);
  const feePayer = await loadFeePayer(keys.feePayerSecret);
  const deployment: DcaDeployment = {
    deploymentId: ctx.deploymentId, agentId: agent ? agent.agentId : ctx.deploymentId, owner, market, side: draft.side, leverage, shape,
    amountMicro: BigInt(draft.amountMicro), facts, deploySlot: ctx.startSlot, deployTransactionIndex: deployTxIndex,
    // resuming: the persisted deploy-time baseline; new deployment: computed once here and handed back (F20)
    equityBaselineMicro: ctx.baselineMicro ?? (first.accountEquityMicro !== null && first.accountEquityMicro > BigInt(draft.amountMicro)
      ? first.accountEquityMicro - BigInt(draft.amountMicro) : 0n),
    maintenanceMicro: dcaMaintenance(vm),
  };
  const envKill = () => config.flags.killSwitch || process.env.KILL_SWITCH === '1';
  // Hosted: new risk also needs the plane row to read `running` (pause, stop, a hold or an unread row block it).
  const killSwitch = agent ? () => envKill() || agent.durable.row?.state !== 'running' : envKill;
  const flagOn = () => process.env.STRATEGY_FUTURES_DCA_ENABLED === '1';
  const marks: MarkSource = { read: async () => stats() };
  const confirmation = createDcaConfirmationReader(client, rpcUrl);
  const runtime = assembleDcaRuntime({
    venue, deployment, agentKey: first.delegate, walletId: ctx.walletId, executorChain: createChainRpc(rpcUrl),
    builders: createAgentBuilders(client), traders: createChainTraderReader(client, createAccountRpc(rpcUrl)), marks, confirmation,
    privy: createPrivyApi({ appId: keys.privyAppId, appSecret: keys.privyAppSecret, authorizationKey: keys.privyAuthorizationKey }),
    feePayer, signerConfig: { policyId: keys.privyPolicyId, ownerQuorumId: keys.privyOwnerQuorumId, signerQuorumId: keys.privySignerQuorumId },
    legacyInspector: createPhoenixInspector(client), inspect: createDcaInspect(client), executionStore: journal, signerStore,
    agentState: agent ? () => mergeDcaState(agent.durable.row?.state ?? null, ctx.frame()?.phase) : () => agentStateOf(ctx.frame()?.phase),
    ownerStop: ctx.ownerStop, otherAllocationsMicro: ctx.otherAllocations,
    killSwitch, flagOn, allowMemoryStore: pool === null,
    ...(agent ? {
      row: () => agent.durable.row,
      beginSend: async (input: Parameters<NonNullable<DcaRuntimeEdges['beginSend']>>[0]) => agent.ownerOps.beginSend(input),
    } : {}),
  });
  return { ...runtime.sources, baselineMicro: deployment.equityBaselineMicro, close: async () => { await pool?.end(); } };
};
