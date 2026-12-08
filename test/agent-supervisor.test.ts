import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { it } from 'node:test';
import { createSupervisor, nextBackoff, wantedWorkers, type SupervisedAgent, type WorkerHandle } from '../scripts/lib/agent-supervisor.ts';
import { missingNames, supervisorArgs } from '../scripts/agent-supervisor.ts';
import { agentLockFile, clearStaleLock, gridAgentArgs, listenHosted } from '../scripts/lib/grid-worker.ts';

const grid = (agentId: string, state: SupervisedAgent['state'], usdc = 20n): SupervisedAgent =>
  ({ agentId, strategyId: 'grid', state, depositedMicro: usdc * 1_000_000n });

function fakeWorld(rows: SupervisedAgent[]) {
  const world = { rows, now: 0, logs: [] as string[], started: [] as string[], sent: [] as string[], locks: new Map<string, 'free' | 'held' | 'unknown'>(),
    exits: new Map<string, (code: number | null) => void>(), failRead: false };
  const supervisor = createSupervisor({
    async listAgents() { if (world.failRead) throw new Error('db'); return world.rows; },
    startWorker(agentId): WorkerHandle {
      world.started.push(agentId);
      let done: (code: number | null) => void = () => {};
      const exited = new Promise<number | null>(resolve => { done = resolve; });
      world.exits.set(agentId, code => done(code));
      return { pid: 100 + world.started.length, exited, send: line => world.sent.push(agentId + ' ' + line) };
    },
    lockState: agentId => world.locks.get(agentId) ?? 'free',
    now: () => world.now,
    log: line => world.logs.push(line),
  }, { minBackoffMs: 5_000, maxBackoffMs: 300_000, healthyRunMs: 120_000, maxDepositedMicro: 20_000_000n });
  return { world, supervisor };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

it('hosts only agents of hosted strategies that are running, paused, held or stopping, under the amount limit except to finish a stop', () => {
  const rows = [grid('a', 'running'), grid('b', 'paused'), grid('c', 'held'), grid('d', 'stopping'), grid('e', 'stopped'), grid('f', 'preparing'),
    grid('g', 'error'), { ...grid('h', 'running'), strategyId: 'unknown-strategy' }, grid('i', 'running', 21n), grid('j', 'stopping', 500n),
    { ...grid('k', 'running'), strategyId: 'regime' }];
  const { host, skip } = wantedWorkers(rows, 20_000_000n);
  // Smart Switch is hosted (docs/specs/regime-switch-worker.md section 9).
  assert.deepEqual(host, ['a', 'b', 'c', 'd', 'j', 'k']);
  assert.deepEqual(skip.map(s => s.agentId), ['h', 'i']);
  assert.match(skip[0]!.reason, /not hosted yet/);
  assert.match(skip[1]!.reason, /above the hosting limit/);
  assert.deepEqual(wantedWorkers(rows, null).host, ['a', 'b', 'c', 'd', 'i', 'j', 'k']);
});

it('starts one worker per agent, never a second while one runs, and not while a live process holds the lock', async () => {
  const { world, supervisor } = fakeWorld([grid('a', 'running'), grid('b', 'running')]);
  world.locks.set('b', 'held');
  await supervisor.tick();
  await supervisor.tick();
  assert.deepEqual(world.started, ['a']);
  assert.equal(world.logs.filter(l => l.includes('agent b: another worker process holds')).length, 1, 'the note is not repeated');
  world.locks.set('b', 'unknown');
  await supervisor.tick();
  assert.ok(world.logs.some(l => l.includes('agent b: its worker lock file is unreadable')));
  world.locks.set('b', 'free');
  await supervisor.tick();
  assert.deepEqual(world.started, ['a', 'b']);
});

it('restarts a worker that ends while its agent still needs one, with growing backoff reset by a healthy run', async () => {
  const { world, supervisor } = fakeWorld([grid('a', 'running')]);
  await supervisor.tick();
  for (const [i, wait] of [[1, 5_000], [2, 10_000], [3, 20_000]] as const) {
    world.exits.get('a')!(1);
    await settle();
    assert.match(world.logs.at(-1)!, new RegExp('exited with code 1; it is started again after ' + wait / 1000 + ' s'));
    world.now += wait - 1;
    await supervisor.tick();
    assert.equal(world.started.length, i, 'not before the backoff');
    world.now += 1;
    await supervisor.tick();
    assert.equal(world.started.length, i + 1);
  }
  world.now += 120_000;
  world.exits.get('a')!(1);
  await settle();
  assert.match(world.logs.at(-1)!, /after 5 s/);
  assert.equal(nextBackoff(40, { minBackoffMs: 5_000, maxBackoffMs: 300_000 }), 300_000);
});

it('does not restart a worker whose agent stopped, and keeps workers running while the agent list cannot be read', async () => {
  const { world, supervisor } = fakeWorld([grid('a', 'running')]);
  await supervisor.tick();
  world.failRead = true;
  await supervisor.tick();
  await supervisor.tick();
  assert.equal(world.logs.filter(l => l.startsWith('WATCHDOG')).length, 1);
  assert.deepEqual(supervisor.running(), ['a']);
  world.failRead = false;
  world.rows = [grid('a', 'stopped')];
  world.exits.get('a')!(0);
  await settle();
  world.now += 600_000;
  await supervisor.tick();
  assert.deepEqual(world.started, ['a']);
  assert.ok(world.logs.includes('The agent list reads again.'));
});

it('forwards operator commands to one worker and detaches all of them on shutdown', async () => {
  const { world, supervisor } = fakeWorld([grid('ag_one', 'running'), grid('ag_two', 'running')]);
  await supervisor.tick();
  assert.equal(supervisor.command('ag_one status'), 'Sent status to agent ag_one');
  assert.match(supervisor.command('ag_ status'), /More than one agent/);
  assert.match(supervisor.command('zz stop'), /No running worker/);
  assert.match(supervisor.command('ag_two rm -rf'), /Use:/);
  assert.match(supervisor.command('ag_two withdraw'), /Unknown command/);
  const done = supervisor.shutdown(1_000);
  await settle();
  assert.deepEqual(world.sent, ['ag_one status', 'ag_one detach', 'ag_two detach']);
  world.exits.get('ag_one')!(0);
  world.exits.get('ag_two')!(0);
  assert.deepEqual(await done, []);
  world.rows = [grid('ag_one', 'running')];
  await supervisor.tick();
  assert.equal(world.started.length, 2, 'nothing starts after shutdown');
  const late = fakeWorld([grid('x', 'running')]);
  await late.supervisor.tick();
  assert.deepEqual(await late.supervisor.shutdown(5), ['x'], 'reports a worker still running after the grace period');
});

it('stale worker locks are removed only when the recorded process is gone', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-lock-'));
  try {
    const file = agentLockFile('ag_1', dir);
    assert.equal(file, join(dir, 'agent-ag_1.lock'));
    assert.equal(clearStaleLock(file, () => true), 'free', 'no lock');
    await writeFile(file, '4242 2026-12-06T00:00:00.000Z\n');
    assert.equal(clearStaleLock(file, () => true), 'held');
    assert.deepEqual(await readdir(dir), ['agent-ag_1.lock']);
    assert.equal(clearStaleLock(file, pid => pid !== 4242), 'free');
    assert.deepEqual(await readdir(dir), []);
    await writeFile(file, 'garbage');
    assert.equal(clearStaleLock(file, () => false), 'unknown');
    assert.deepEqual(await readdir(dir), ['agent-ag_1.lock'], 'an unreadable lock is kept');
    assert.throws(() => agentLockFile('../x', dir));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('hosted worker arguments: no env file, and the supervisor CLI checks names only', () => {
  assert.equal(gridAgentArgs(['--agent=ag_1', '--hosted']).hosted, true);
  assert.equal(gridAgentArgs(['--agent=ag_1']).hosted, false);
  assert.throws(() => gridAgentArgs(['--agent=ag_1', '--hosted', '--env-file=.env']), /from the supervisor/);
  assert.deepEqual(supervisorArgs([]), { live: false, tickSeconds: 15, pollSeconds: 5, maxMicro: null });
  assert.equal(supervisorArgs(['--max-usdc=20']).maxMicro, 20_000_000n);
  assert.equal(supervisorArgs(['--max-usdc=0.5']).maxMicro, 500_000n);
  for (const bad of ['--max-usdc=0', '--max-usdc=-1', '--max-usdc=1e3', '--tick-seconds=0', '--poll-seconds=x']) assert.throws(() => supervisorArgs([bad]));
  assert.deepEqual(missingNames({}, false), ['DATABASE_URL']);
  assert.deepEqual(missingNames({ DATABASE_URL: 'postgres://x' }, false), []);
  const live = missingNames({ DATABASE_URL: 'postgres://x', PRIVY_APP_ID: 'id', STRATEGY_GRID_ENABLED: '0' }, true);
  assert.ok(live.includes('FEE_PAYER_SECRET') && live.includes('STRATEGY_GRID_ENABLED=1') && !live.includes('PRIVY_APP_ID'));
});

it('hosted input: lines go to the controls, and a closed input (the supervisor ended) detaches', async () => {
  const input = new PassThrough();
  const lines: string[] = [];
  let interrupts = 0;
  const off = listenHosted({ line: l => lines.push(l), interrupt: () => { interrupts++; } }, input, []);
  input.write('status\ndetach\n');
  await settle();
  assert.deepEqual(lines, ['status', 'detach']);
  input.end();
  await settle();
  assert.equal(interrupts, 1);
  off();
  const input2 = new PassThrough();
  let after = 0;
  const off2 = listenHosted({ line: () => {}, interrupt: () => { after++; } }, input2, []);
  off2();
  input2.end();
  await settle();
  assert.equal(after, 0, 'closing after detach does not interrupt');
});

it('hosts a Neutral Carry (Arbitrage) agent held for its swap with the carry worker, its lock and no tick option', async () => {
  const { workerFor } = await import('../scripts/agent-supervisor.ts');
  const { carryLockFile } = await import('../scripts/lib/carry-worker.ts');
  const w = workerFor('neutral-carry');
  assert.match(w.script, /carry-worker.ts$/);
  assert.equal(w.tag, 'carry');
  assert.equal(w.ticks, false);
  assert.equal(w.lock('ag_1'), carryLockFile('ag_1'));
  assert.equal(workerFor('grid').ticks, true);
  const { host } = wantedWorkers([{ ...grid('c1', 'held'), strategyId: 'neutral-carry' }], 20_000_000n);
  assert.deepEqual(host, ['c1']);
});

it('passes the Smart Switch test mode only to regime workers, only when the operator set it', async () => {
  const { workerArgs } = await import('../scripts/agent-supervisor.ts');
  const a = { tickSeconds: 15, live: true };
  assert.ok(!workerArgs('ag_1', 'regime', a, {}).some(x => x.startsWith('--force-target')));
  assert.ok(workerArgs('ag_1', 'regime', a, { REGIME_FORCE_TARGET: 'grid' }).includes('--force-target=grid'));
  assert.ok(!workerArgs('ag_1', 'grid', a, { REGIME_FORCE_TARGET: 'grid' }).some(x => x.startsWith('--force-target')));
  assert.throws(() => workerArgs('ag_1', 'regime', a, { REGIME_FORCE_TARGET: 'long' }));
  assert.ok(workerArgs('ag_1', 'regime', a, {})[0]!.endsWith('regime-worker.ts'));
});
