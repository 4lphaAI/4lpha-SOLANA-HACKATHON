// Operator-run host for agent workers (operator ruling 2026-12-06). Started by the local launcher
// (scripts/manual-local/start.ps1 -Agents [-Live]) in the operator's own console; dry unless --live is typed.
// Reads only names from its environment checks; never prints a value.
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { acquireJournalLock } from './lib/executor-smoke.ts';
import { agentLockFile, clearStaleLock } from './lib/grid-worker.ts';
import { dcaAgentLockFile } from './lib/dca-worker.ts';
import { carryLockFile } from './lib/carry-worker.ts';
import { regimeLockFile } from './lib/regime-worker.ts';
import { createSupervisor, DEFAULT_SUPERVISOR_OPTIONS, SUPERVISED_STATES, type SupervisedAgent, type WorkerHandle } from './lib/agent-supervisor.ts';
import { formatScaled, parseScaled } from '../src/lib/decimal.ts';
import type { AgentState } from '../src/store/types.ts';

const planeRoot = fileURLToPath(new URL('..', import.meta.url));
const outDir = join(planeRoot, 'scripts', 'out', 'agent-supervisor');

/**
 * The worker script, the console prefix and the lock file of each hosted strategy. The carry worker keeps its own pace
 * (30 s, 5 s while an owner-signed swap phase waits), so it takes no --tick-seconds.
 */
export function workerFor(strategyId: string): { script: string; tag: string; lock: (agentId: string) => string; ticks: boolean } {
  if (strategyId === 'neutral-carry') return { script: join(planeRoot, 'scripts', 'carry-worker.ts'), tag: 'carry', lock: (id) => carryLockFile(id), ticks: false };
  // Smart Switch (docs/specs/regime-switch-worker.md section 9).
  if (strategyId === 'regime') return { script: join(planeRoot, 'scripts', 'regime-worker.ts'), tag: 'switch', lock: regimeLockFile, ticks: true };
  return strategyId === 'futures-dca'
    ? { script: join(planeRoot, 'scripts', 'dca-worker.ts'), tag: 'dca', lock: dcaAgentLockFile, ticks: true }
    : { script: join(planeRoot, 'scripts', 'grid-worker.ts'), tag: 'grid', lock: agentLockFile, ticks: true };
}

const SIGNER_NAMES = ['PRIVY_APP_ID', 'PRIVY_APP_SECRET', 'PRIVY_AUTHORIZATION_KEY', 'PRIVY_POLICY_ID', 'PRIVY_OWNER_QUORUM_ID',
  'PRIVY_SIGNER_QUORUM_ID', 'FEE_PAYER_SECRET', 'SOLANA_RPC_URL'] as const;

export function supervisorArgs(args: string[]) {
  const { values: v } = parseArgs({ args, options: {
    live: { type: 'boolean', default: false }, 'tick-seconds': { type: 'string', default: '15' },
    'poll-seconds': { type: 'string', default: '5' }, 'max-usdc': { type: 'string' },
  } });
  const tick = Number(v['tick-seconds']);
  const poll = Number(v['poll-seconds']);
  if (!Number.isInteger(tick) || tick < 1 || tick > 3600) throw new Error('--tick-seconds must be an integer from 1 to 3600');
  if (!Number.isInteger(poll) || poll < 1 || poll > 600) throw new Error('--poll-seconds must be an integer from 1 to 600');
  let maxMicro: bigint | null = null;
  if (v['max-usdc'] !== undefined) {
    if (!/^\d{1,7}(\.\d{1,6})?$/.test(v['max-usdc'])) throw new Error('--max-usdc must be a USDC amount such as 20');
    maxMicro = parseScaled(v['max-usdc'], 6);
    if (maxMicro === null || maxMicro <= 0n) throw new Error('--max-usdc must be above zero');
  }
  return { live: v.live, tickSeconds: tick, pollSeconds: poll, maxMicro };
}

export function missingNames(env: Readonly<Record<string, string | undefined>>, live: boolean): string[] {
  const set = (n: string) => (env[n]?.trim() ?? '') !== '';
  const missing: string[] = [];
  if (!set('DATABASE_URL')) missing.push('DATABASE_URL');
  if (live) {
    for (const n of SIGNER_NAMES) if (!set(n)) missing.push(n);
    if (env.STRATEGY_GRID_ENABLED !== '1') missing.push('STRATEGY_GRID_ENABLED=1');
  }
  return missing;
}

/**
 * The worker's arguments. Smart Switch test mode (docs/specs/regime-switch-worker.md section 6): the operator sets
 * REGIME_FORCE_TARGET=grid|carry|flat in their own shell before starting the launcher; unset (the default) means none.
 */
export function workerArgs(agentId: string, strategyId: string, a: Pick<ReturnType<typeof supervisorArgs>, 'tickSeconds' | 'live'>,
  env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  const w = workerFor(strategyId);
  const forced = env.REGIME_FORCE_TARGET?.trim() ?? '';
  if (strategyId === 'regime' && forced !== '' && !['grid', 'carry', 'flat'].includes(forced)) throw new Error('REGIME_FORCE_TARGET must be grid, carry or flat');
  return [w.script, '--agent=' + agentId, '--hosted', ...(w.ticks ? ['--tick-seconds=' + a.tickSeconds] : []), ...(a.live ? ['--live'] : []),
    ...(strategyId === 'regime' && forced !== '' ? ['--force-target=' + forced] : [])];
}

function workerProcess(agentId: string, strategyId: string, a: ReturnType<typeof supervisorArgs>, print: (line: string) => void): WorkerHandle {
  const w = workerFor(strategyId);
  const args = workerArgs(agentId, strategyId, a);
  const child = spawn(process.execPath, args, { cwd: planeRoot, env: process.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const logFile = join(outDir, agentId + '.log');
  const prefix = '[' + w.tag + ' ' + agentId + '] ';
  const relay = (stream: NodeJS.ReadableStream) => createInterface({ input: stream }).on('line', line => {
    print(prefix + line);
    try { appendFileSync(logFile, new Date().toISOString() + ' ' + line + '\n'); } catch { /* the console still has it */ }
  });
  relay(child.stdout);
  relay(child.stderr);
  child.stdin.on('error', () => undefined);
  const exited = new Promise<number | null>(resolve => {
    child.once('error', () => resolve(1));
    child.once('exit', code => resolve(code));
  });
  return { pid: child.pid, exited, send: line => { if (child.stdin.writable) child.stdin.write(line + '\n'); } };
}

async function main() {
  const a = supervisorArgs(process.argv.slice(2));
  const missing = missingNames(process.env, a.live);
  if (missing.length) {
    console.error('[agents] Configuration missing: ' + missing.join(', ') + '. Add the names to the environment the launcher reads; values are never printed.');
    process.exitCode = 1;
    return;
  }
  mkdirSync(outDir, { recursive: true });
  const lockFile = join(outDir, 'supervisor');
  if (clearStaleLock(lockFile + '.lock') !== 'free') {
    console.error('[agents] Another agent supervisor is running (or its lock is unreadable): ' + lockFile + '.lock');
    process.exitCode = 1;
    return;
  }
  const release = acquireJournalLock(lockFile);
  const print = (line: string) => console.log(line);
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  pool.on('error', () => undefined);
  const supervisor = createSupervisor({
    async listAgents() {
      const q = await pool.query<{ agent_id: string; strategy_id: string; state: AgentState; deposited_micro: string }>(
        'SELECT agent_id, strategy_id, state, deposited_micro::text AS deposited_micro FROM agents WHERE state = ANY($1::text[])',
        [SUPERVISED_STATES]);
      return q.rows.map((r): SupervisedAgent => ({ agentId: r.agent_id, strategyId: r.strategy_id, state: r.state, depositedMicro: BigInt(r.deposited_micro) }));
    },
    startWorker: (agentId, strategyId) => workerProcess(agentId, strategyId, a, print),
    lockState: (agentId, strategyId) => clearStaleLock(workerFor(strategyId).lock(agentId)),
    now: Date.now,
    log: line => print('[agents] ' + line),
  }, { ...DEFAULT_SUPERVISOR_OPTIONS, maxDepositedMicro: a.maxMicro });

  print('[agents] ' + (a.live ? 'LIVE: hosted Grid, Futures DCA and Arbitrage workers sign through Privy and send.' : 'DRY: hosted Grid, Futures DCA and Arbitrage workers read only and send nothing.') +
    ' Polls the agent list every ' + a.pollSeconds + ' s; worker tick ' + a.tickSeconds + ' s' +
    (a.maxMicro === null ? '.' : '; hosts agents up to ' + formatScaled(a.maxMicro, 6) + ' USDC.'));
  print('[agents] Controls: the app\'s Pause, Resume and Stop. Here: "list", "quit", or "<agent id> status|pause|resume|clear_hold|stop|detach".');
  print('[agents] Closing this window detaches the workers: resting orders stay up to about an hour (Grid) or 20 minutes (Futures DCA) with no worker, and a position keeps its on-chain stop.');

  let timer: ReturnType<typeof setInterval> | undefined;
  let ending = false;
  const end = async () => {
    if (ending) {
      print('[agents] Exiting now. Workers detach when their input closes.');
      process.exit(1);
    }
    ending = true;
    clearInterval(timer);
    print('[agents] Detaching workers (up to 60 s)...');
    const left = await supervisor.shutdown(60_000);
    if (left.length) print('[agents] Still running after 60 s: ' + left.join(', ') + '. They detach when this process ends.');
    await pool.end().catch(() => undefined);
    release();
    print('[agents] Supervisor ended.');
    process.exit(0);
  };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, () => { void end(); });
  createInterface({ input: process.stdin, terminal: false }).on('line', text => {
    const t = text.trim();
    if (!t) return;
    if (t === 'quit') { void end(); return; }
    if (t === 'list') { const r = supervisor.running(); print('[agents] Workers: ' + (r.length ? r.join(', ') : 'none')); return; }
    print('[agents] ' + supervisor.command(t));
  });
  const run = () => { supervisor.tick().catch(() => print('[agents] WATCHDOG: supervisor tick failed.')); };
  run();
  timer = setInterval(run, a.pollSeconds * 1000);
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  main().catch(() => {
    console.error('[agents] Supervisor startup failed. Check DATABASE_URL and the plane store.');
    process.exitCode = 1;
  });
}
