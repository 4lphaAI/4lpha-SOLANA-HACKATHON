import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import pg from 'pg';
import { loadConfig } from '../../src/config/env.ts';
import { createMemoryStore } from '../../src/store/memory.ts';
import { createPostgresStore } from '../../src/store/postgres.ts';
import { createPostgresExecutionStore } from '../../src/store/execution-postgres.ts';
import { createMemoryExecutionStore, type ExecutionStore } from '../../src/store/execution.ts';
import type { Store } from '../../src/store/types.ts';
import { createAgentExecutor } from '../../src/executor/executor.ts';
import { createPostgresOwnerOps } from '../../src/store/owner-ops-postgres.ts';
import { unavailableSwapSource } from '../../src/executor/swap.ts';
import { createChainRpc } from '../../src/chain/sender.ts';
import { createReadClient, createRisePhoenixReader } from '../../src/venue/phoenix/reader.ts';
import { createAccountRpc, createChainTraderReader } from '../../src/venue/phoenix/chain-trader.ts';
import { createAgentBuilders } from '../../src/venue/phoenix/agent-builders.ts';
import { createCarryFillReader } from '../../src/venue/phoenix/carry-fills.ts';
import { createCarryValuation } from '../../src/venue/phoenix/owner-account.ts';
import { createPhoenixInspector } from '../../src/venue/phoenix/inspect.ts';
import { createMarketDataService } from '../../src/services/market-data.ts';
import { createHyperliquidFundingReader } from '../../src/venue/hyperliquid/funding.ts';
import { createPrivyApi } from '../../src/signer/privy/privy-client.ts';
import { createPrivyAgentSigner } from '../../src/signer/privy/signer.ts';
import { loadFeePayer } from '../../src/signer/privy/fee-payer.ts';
import type { AgentSigner } from '../../src/signer/privy/types.ts';
import { clearCarryLatch, clearStopRepair, startCarryWorker, requestPause, requestResume, requestStop, valuationReliftFromEnv } from '../../src/workers/neutral-carry-live.ts';

export function parseCarryArgs(args: string[]) {
  const options = new Map<string, string>();
  let live = false;
  let hosted = false;
  const controls = { '--pause': 'pause', '--resume': 'resume', '--stop': 'stop', '--clear-latch': 'clear-latch', '--clear-stop-repair': 'clear-stop-repair' } as const;
  let control: typeof controls[keyof typeof controls] | null = null;
  for (const arg of args) {
    if (arg === '--live' && !live) live = true;
    else if (arg === '--hosted' && !hosted) hosted = true;
    else if (!control && (arg === '--pause' || arg === '--resume' || arg === '--stop' || arg === '--clear-latch' || arg === '--clear-stop-repair')) {
      control = controls[arg];
    } else {
      const match = /^--(env-file|agent|deploy-operation)=(.+)$/.exec(arg);
      if (!match || options.has(match[1]!)) throw new Error('Invalid or duplicate option');
      options.set(match[1]!, match[2]!);
    }
  }
  const envFile = options.get('env-file'), agent = options.get('agent'), deploy = options.get('deploy-operation');
  if ((control === 'clear-latch' || control === 'clear-stop-repair') && !live) throw new Error('--' + control + ' requires --live');
  // Hosted (agent supervisor, operator ruling 12): the environment comes from the supervisor, the deploy is looked up.
  if (hosted) {
    if (!agent || control || envFile) throw new Error('Hosted mode takes --agent=<id> [--live] [--deploy-operation=<id>] only');
    return { envFile: undefined, agent, deploy, control, live, hosted };
  }
  if (!envFile || !agent || (!control && !deploy)) throw new Error('Require --env-file=<path> --agent=<id> and --deploy-operation=<confirmed deploy id> for worker runs');
  return { envFile, agent, deploy, control, live, hosted };
}

export async function dryOverlay(source: Store, journal: ExecutionStore, id: string, deploy: string | undefined) {
  const store = createMemoryStore();
  const execution = createMemoryExecutionStore();
  const a = await source.getAgent(id);
  if (!a) throw new Error('Unknown agent');
  await store.insertAgent(a);
  if (deploy) {
    const op = await source.getOperation(deploy);
    if (op) await store.insertOperation(op);
  }
  const cp = await source.getCarry(id);
  if (cp) await store.commitCarry(a, {}, cp);
  const wallet = await journal.getAgentWallet(a.owner);
  if (wallet) await execution.insertAgentWallet(wallet);
  const attempts = await journal.listAttempts({ agentId: id, statuses: ['prepared', 'sending', 'unknown', 'confirmed', 'expired', 'abandoned', 'refused', 'failed_on_chain'] });
  for (const attempt of attempts) await execution.insertAttempt(attempt);
  // Include the real platform reservation total when evaluating the disposable agent.
  store.activeDepositsMicro = (market, since) => source.activeDepositsMicro(market, since);
  return { store, journal: execution };
}

export function carryDiagnostic(err: unknown, live: boolean): string {
  const code = err && typeof err === 'object' && 'code' in err ? err.code : null;
  if (!live && (code === '42P01' || code === '42703')) return 'Dry run refused: schema not migrated.';
  return 'Carry worker refused or interrupted. Check --env-file, --agent and the confirmed --deploy-operation baseline.';
}

export async function runCarryControl(store: Store, args: ReturnType<typeof parseCarryArgs>, log: (s: string) => void) {
  if (!args.control) throw new Error('missing control');
  const actions = { pause: requestPause, resume: requestResume, stop: requestStop, 'clear-latch': clearCarryLatch, 'clear-stop-repair': clearStopRepair };
  if ((args.control === 'clear-latch' || args.control === 'clear-stop-repair') && !args.live) throw new Error('--' + args.control + ' requires --live');
  const next = await actions[args.control](store, args.agent);
  log((args.live ? 'Control: ' : 'Dry control: ') + (next?.state ?? 'not recorded'));
  if (!next) throw new Error('control not recorded');
}

export async function runCarry(args: ReturnType<typeof parseCarryArgs>, env: NodeJS.ProcessEnv, log: (s: string) => void, signal: AbortSignal) {
  const cfg = loadConfig(env);
  if (!cfg.databaseUrl) throw new Error('Postgres required');
  const source = await createPostgresStore(cfg.databaseUrl, undefined, args.live);
  const pool = new pg.Pool({ connectionString: cfg.databaseUrl });
  try {
    if (!args.live) await pool.query(`SELECT a.paused_from, a.resume_token, c.checkpoint, v.receipt
      FROM agents a, carry_checkpoints c, activity v LIMIT 0`);
    const execution = await createPostgresExecutionStore(pool, args.live);
    // Hosted: the agent's confirmed deploy is the baseline (the supervisor knows only the agent id).
    const deploy = args.deploy ?? (args.hosted && !args.control ? await findConfirmedDeploy(pool, args.agent) : undefined);
    const { store, journal } = args.live ? { store: source, journal: execution } : await dryOverlay(source, execution, args.agent, deploy);
    if (args.control) {
      await runCarryControl(store, args, log);
      return;
    }
    const operation = deploy ? await store.getOperation(deploy) : null;
    if (operation?.kind !== 'deploy' || operation.status !== 'confirmed' || operation.agentId !== args.agent || operation.baseline?.quoteCollateralRaw == null) {
      throw new Error('Confirmed deploy baseline required. Deploy is 501 on this branch; first live run refused without its stored operation.');
    }
    if (!cfg.solanaRpcUrl || cfg.phoenixApiUrl !== 'https://perp-api.phoenix.trade') throw new Error('Require configured RPC and official Phoenix API');
    const client = createReadClient({ apiUrl: cfg.phoenixApiUrl, rpcUrl: cfg.solanaRpcUrl });
    const phoenix = createRisePhoenixReader({ apiUrl: cfg.phoenixApiUrl }, client);
    const hyper = createHyperliquidFundingReader(cfg.hyperliquidApiUrl);
    const history = createMarketDataService(phoenix, hyper);
    const marketData = { fundingHistory: history.fundingHistory,
      snapshots: () => createMarketDataService(phoenix, hyper).snapshots() };
    const builders = createAgentBuilders(client);
    const traders = createChainTraderReader(client, createAccountRpc(cfg.solanaRpcUrl, true));
    const rpc = createChainRpc(cfg.solanaRpcUrl);
    const killSwitch = () => cfg.flags.killSwitch || !cfg.flags.neutralCarry;
    const disabled = async (): Promise<never> => { throw new Error('Dry run signing and sending disabled'); };
    const chain = args.live ? rpc : { ...rpc, send: disabled };
    let signer: AgentSigner = { ensureAgentWallet: disabled, signAgentTransaction: disabled };
    let payerAddress = env.FEE_PAYER_ADDRESS ?? env.GATE_FEE_PAYER_ADDRESS;
    if (args.live) {
      const settings = cfg.signer;
      if (!settings) throw new Error('Signer settings required');
      const feePayer = await loadFeePayer(settings.feePayerSecret);
      payerAddress = feePayer.address;
      signer = createPrivyAgentSigner({ feePayer, privy: createPrivyApi({ appId: settings.privyAppId, appSecret: settings.privyAppSecret,
        authorizationKey: settings.privyAuthorizationKey }), config: { policyId: settings.privyPolicyId, ownerQuorumId: settings.privyOwnerQuorumId,
        signerQuorumId: settings.privySignerQuorumId }, inspector: createPhoenixInspector(client), agents: store, executionStore: journal, chain, killSwitch });
    }
    if (!payerAddress) throw new Error('Public fee payer address required for dry simulation');
    const a = await store.getAgent(args.agent);
    if (!a || payerAddress === a.owner || payerAddress === a.agentKey) throw new Error('Invalid fee payer or agent');
    // Deploy spec v0.7 D19: a live store-backed worker moves an attempt to sending only through the fenced beginSend.
    const ownerOps = args.live ? await createPostgresOwnerOps(cfg.databaseUrl, undefined, false) : null;
    const executor = createAgentExecutor({ store, executionStore: journal, signer, chain, traders, builders, swaps: unavailableSwapSource,
      ...(ownerOps ? { beginSend: (input: Parameters<typeof ownerOps.beginSend>[0]) => ownerOps.beginSend(input) } : {}),
      marks: { async read(market) {
        const stats = (await phoenix.marketStats()).find(s => s.symbol === market);
        if (!stats) throw new Error('mark unavailable');
        return stats;
      } }, computeUnitPrice: 100_000n, feePayer: payerAddress, killSwitch, allowMemoryStore: !args.live }); // smoke-style dry overlay only
    const worker = await startCarryWorker({ store, journal, executor, marketData, traders, market: builders.market,
      valuationRelift: valuationReliftFromEnv(process.env.CARRY_VALUATION_RELIFT_AGENTS),
      value: createCarryValuation(client), fills: createCarryFillReader(client, 15_000, async sig => {
        const { status } = await rpc.signatureStatus(sig, true);
        return status && !status.failed && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized') ? status.slot : null;
      }), session: null, swapPathEnabled: false, now: Date.now, killSwitch,
      log: (level, event, fields) => log(`[${level}] ${event} ${JSON.stringify(fields ?? {})}`) }, args.agent, deploy!);
    try {
      do {
        const started = Date.now();
        await worker.tick();
        const current = await store.getAgent(args.agent);
        log((args.live ? 'Live: ' : 'Dry: ') + current?.state + ' ' + (current?.heldReason ?? ''));
        if (!args.live) {
          log('No dependent leg simulated. No signature or send.');
          // A dry hosted worker idles until it is detached, so the supervisor does not start it again every few seconds.
          if (args.hosted) await new Promise<void>(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort', () => resolve(), { once: true }); });
          break;
        }
        if (current?.state === 'stopped' && !(await store.getCarry(args.agent))?.cleanup) break;
        if (!signal.aborted) await new Promise<void>(resolve => {
          const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
          // Owner-signed swaps (docs/specs/owner-swaps.md section 4.2): beat and poll every 5 s while a swap phase waits.
          const phase = current?.carrySwap?.phase;
          const period = phase === 'awaiting_swap_in' || phase === 'hedging' || phase === 'awaiting_swap_out' || phase === 'closing' ? 5_000 : 30_000;
          const timer = setTimeout(finish, period - (Date.now() - started) % period);
          signal.addEventListener('abort', finish, { once: true });
        });
      } while (!signal.aborted);
    } finally { await worker.close(); await ownerOps?.close(); }
  } finally { await source.close(); await pool.end(); }
}

/** The agent's newest confirmed deploy operation, the worker's baseline (hosted mode). */
export async function findConfirmedDeploy(pool: Pick<pg.Pool, 'query'>, agentId: string): Promise<string> {
  const q = await pool.query<{ operation_id: string }>(
    "SELECT operation_id FROM operations WHERE agent_id = $1 AND kind = 'deploy' AND status = 'confirmed' ORDER BY updated_at DESC LIMIT 1", [agentId]);
  const id = q.rows[0]?.operation_id;
  if (!id) throw new Error('Confirmed deploy baseline required');
  return id;
}

const carryOutDir = fileURLToPath(new URL('../out/carry-worker/', import.meta.url));
/** The lock file a hosted carry worker holds while it runs; the supervisor reads it (clearStaleLock). */
export function carryLockFile(agentId: string, dir = carryOutDir): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(agentId)) throw new Error('Invalid agent id');
  return join(dir, agentId) + '.lock';
}

/**
 * Hosted mode (operator ruling 12): the supervisor pipes stdin. Its detach line, a closed stdin (the supervisor ended)
 * and SIGINT, SIGTERM or SIGHUP all detach: the worker finishes its tick and exits; the short and its on-chain stop stay,
 * and the next worker resumes the agent. Pause, Resume and Stop come from the agent row (the app's buttons).
 */
export function listenCarryHosted(abort: () => void, input: NodeJS.ReadableStream = process.stdin,
  signals: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']): () => void {
  const lines = createInterface({ input, terminal: false });
  let open = true;
  lines.on('line', line => { if (line.trim() === 'detach') abort(); });
  lines.on('close', () => { if (open) abort(); });
  for (const sig of signals) process.on(sig, abort);
  return () => {
    open = false;
    lines.close();
    for (const sig of signals) process.off(sig, abort);
  };
}
