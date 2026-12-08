// Hosted agent workers (operator ruling 2026-12-06): one worker process per Grid or Futures DCA agent that needs one, started by the
// operator's launcher. Built at the operator's request without the full-chain process; it adds no money path of its
// own. Every send still goes through the worker's engine, signer, agent fence and executor, unchanged.
//
// The supervisor reads the plane store, starts `scripts/grid-worker.ts --agent=<id> --hosted [--live]` for each Grid
// agent in running, paused, held or stopping, restarts a worker that ends while its agent still needs one (with
// backoff), and never starts a second worker for an agent whose lock a live process holds. To stop, it sends each
// worker `detach`: the worker finishes its tick and exits, leaving orders and the on-chain stop for the next start.
import type { AgentState } from '../../src/store/types.ts';

export const SUPERVISED_STATES: readonly AgentState[] = ['running', 'paused', 'held', 'stopping'];
/**
 * Strategies with a hosted worker: Grid, Futures DCA and Neutral Carry (Arbitrage), each added at the operator's request
 * on 2026-12-06. Neutral Carry's owner-signed swaps need its worker while it is held waiting for the swap in.
 */
export const HOSTED_STRATEGIES: readonly string[] = ['grid', 'futures-dca', 'neutral-carry', 'regime'];

export interface SupervisedAgent {
  readonly agentId: string;
  readonly strategyId: string;
  readonly state: AgentState;
  readonly depositedMicro: bigint;
}

export interface WorkerHandle {
  readonly pid: number | undefined;
  /** Writes one line to the worker's stdin (a hosted worker accepts status, pause, resume, clear_hold, stop, detach). */
  send(line: string): void;
  /** Resolves with the exit code (null when ended by a signal). */
  readonly exited: Promise<number | null>;
}

export interface SupervisorDeps {
  listAgents(): Promise<readonly SupervisedAgent[]>;
  startWorker(agentId: string, strategyId: string): WorkerHandle;
  /** The agent's worker lock: free (none, or a stale one removed), held by a live process, or unreadable. */
  lockState(agentId: string, strategyId: string): 'free' | 'held' | 'unknown';
  now(): number;
  log(line: string): void;
}

export interface SupervisorOptions {
  readonly minBackoffMs: number;
  readonly maxBackoffMs: number;
  /** A worker that ran at least this long before failing starts its backoff again from the minimum. */
  readonly healthyRunMs: number;
  /** Optional ceiling on an agent's amount: above it a worker is not started, except to finish a stop. */
  readonly maxDepositedMicro: bigint | null;
}

export const DEFAULT_SUPERVISOR_OPTIONS: SupervisorOptions = {
  minBackoffMs: 5_000, maxBackoffMs: 300_000, healthyRunMs: 120_000, maxDepositedMicro: null,
};

export function nextBackoff(failures: number, o: Pick<SupervisorOptions, 'minBackoffMs' | 'maxBackoffMs'>): number {
  if (failures <= 0) return o.minBackoffMs;
  return Math.min(o.maxBackoffMs, o.minBackoffMs * 2 ** Math.min(failures - 1, 30));
}

/** Which agents need a worker now (pure). */
export function wantedWorkers(rows: readonly SupervisedAgent[], maxDepositedMicro: bigint | null) {
  const host: string[] = [];
  const skip: { agentId: string; reason: string }[] = [];
  for (const r of rows) {
    if (!SUPERVISED_STATES.includes(r.state)) continue;
    if (!HOSTED_STRATEGIES.includes(r.strategyId)) { skip.push({ agentId: r.agentId, reason: r.strategyId + ' agents are not hosted yet' }); continue; }
    if (maxDepositedMicro !== null && r.depositedMicro > maxDepositedMicro && r.state !== 'stopping') {
      skip.push({ agentId: r.agentId, reason: 'its amount is above the hosting limit; Stop or Revoke it in the app, or restart the launcher with a higher limit' });
      continue;
    }
    host.push(r.agentId);
  }
  return { host, skip };
}

export function createSupervisor(deps: SupervisorDeps, options: SupervisorOptions = DEFAULT_SUPERVISOR_OPTIONS) {
  const workers = new Map<string, { handle: WorkerHandle; startedAt: number }>();
  const backoff = new Map<string, { failures: number; notBefore: number }>();
  const notes = new Map<string, string>();
  let closing = false;
  let readFailed = false;

  // A note repeats only when it changes, so a waiting agent does not flood the console every tick.
  const note = (agentId: string, text: string) => {
    if (notes.get(agentId) === text) return;
    notes.set(agentId, text);
    deps.log('agent ' + agentId + ': ' + text);
  };

  function start(agentId: string, strategyId: string) {
    let handle: WorkerHandle;
    try { handle = deps.startWorker(agentId, strategyId); } catch {
      const failures = (backoff.get(agentId)?.failures ?? 0) + 1;
      backoff.set(agentId, { failures, notBefore: deps.now() + nextBackoff(failures, options) });
      note(agentId, 'the worker process could not start; retrying with backoff');
      return;
    }
    const startedAt = deps.now();
    workers.set(agentId, { handle, startedAt });
    notes.delete(agentId);
    deps.log('agent ' + agentId + ': worker started' + (handle.pid === undefined ? '' : ' (pid ' + handle.pid + ')'));
    void handle.exited.then(code => {
      workers.delete(agentId);
      const ran = deps.now() - startedAt;
      const prev = backoff.get(agentId)?.failures ?? 0;
      const failures = code === 0 ? 0 : ran >= options.healthyRunMs ? 1 : prev + 1;
      const wait = nextBackoff(failures, options);
      backoff.set(agentId, { failures, notBefore: deps.now() + wait });
      deps.log('agent ' + agentId + ': worker exited with ' + (code === null ? 'a signal' : 'code ' + code) +
        (closing ? '' : '; it is started again after ' + Math.round(wait / 1000) + ' s if the agent still needs one'));
    });
  }

  async function tick() {
    if (closing) return;
    let rows: readonly SupervisedAgent[];
    try { rows = await deps.listAgents(); } catch {
      if (!readFailed) deps.log('WATCHDOG: the agent list could not be read. Running workers continue; nothing new starts until it reads again.');
      readFailed = true;
      return;
    }
    if (readFailed) deps.log('The agent list reads again.');
    readFailed = false;
    const { host, skip } = wantedWorkers(rows, options.maxDepositedMicro);
    const strategyOf = new Map(rows.map(r => [r.agentId, r.strategyId] as const));
    for (const s of skip) note(s.agentId, s.reason);
    for (const agentId of host) {
      if (closing || workers.has(agentId)) continue;
      const b = backoff.get(agentId);
      if (b && deps.now() < b.notBefore) continue;
      const strategyId = strategyOf.get(agentId) ?? 'grid';
      const lock = deps.lockState(agentId, strategyId);
      if (lock === 'held') { note(agentId, 'another worker process holds this agent; not starting a second one'); continue; }
      if (lock === 'unknown') { note(agentId, 'its worker lock file is unreadable; check scripts/out/' + (strategyId === 'futures-dca' ? 'dca-worker' : strategyId === 'neutral-carry' ? 'carry-worker' : strategyId === 'regime' ? 'regime-worker' : 'grid-worker') + ' before it can start'); continue; }
      start(agentId, strategyId);
    }
  }

  /** Forwards an operator line to one worker: "<agent id or unique prefix> <command>". */
  function command(text: string): string {
    const [target, cmd, ...rest] = text.trim().split(/\s+/);
    if (!target || !cmd || rest.length) return 'Use: <agent id> status|pause|resume|clear_hold|stop|detach';
    if (!['status', 'pause', 'resume', 'clear_hold', 'stop', 'detach'].includes(cmd)) return 'Unknown command ' + cmd;
    const matches = [...workers.keys()].filter(id => id === target || id.startsWith(target));
    if (matches.length !== 1) return matches.length ? 'More than one agent matches ' + target : 'No running worker for ' + target;
    workers.get(matches[0]!)!.handle.send(cmd);
    return 'Sent ' + cmd + ' to agent ' + matches[0];
  }

  /** Detaches every worker and waits for them (at most graceMs). Returns the agents still running afterwards. */
  async function shutdown(graceMs: number): Promise<string[]> {
    closing = true;
    const running = [...workers.values()];
    for (const w of running) {
      try { w.handle.send('detach'); } catch { /* the worker's stdin closing detaches it too */ }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(running.map(w => w.handle.exited)),
      new Promise<void>(resolve => { timer = setTimeout(resolve, graceMs); }),
    ]);
    clearTimeout(timer);
    return [...workers.keys()];
  }

  return { tick, command, shutdown, running: () => [...workers.keys()] };
}
