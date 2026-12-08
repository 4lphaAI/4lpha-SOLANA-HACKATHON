// Hosted Neutral Carry worker (operator ruling 12, Arbitrage UI 2026-12-06): arguments, the supervisor's lock file, the
// detach signals and the deploy lookup. The worker loop itself is covered by live-carry.test.ts.
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { it } from 'node:test';
import { carryLockFile, findConfirmedDeploy, listenCarryHosted, parseCarryArgs } from '../scripts/lib/carry-worker.ts';

it('hosted mode takes the agent and --live only; the env file and controls stay foreground options', () => {
  const a = parseCarryArgs(['--agent=ag_1', '--hosted', '--live']);
  assert.deepEqual([a.agent, a.hosted, a.live, a.envFile, a.deploy, a.control], ['ag_1', true, true, undefined, undefined, null]);
  assert.equal(parseCarryArgs(['--agent=ag_1', '--hosted']).live, false);
  assert.equal(parseCarryArgs(['--agent=ag_1', '--hosted', '--deploy-operation=op_x']).deploy, 'op_x');
  assert.throws(() => parseCarryArgs(['--hosted']), /Hosted mode/);
  assert.throws(() => parseCarryArgs(['--agent=a', '--hosted', '--stop']), /Hosted mode/);
  assert.throws(() => parseCarryArgs(['--agent=a', '--hosted', '--env-file=x']), /Hosted mode/);
  // Foreground runs are unchanged.
  assert.throws(() => parseCarryArgs(['--agent=a']), /Require/);
  assert.equal(parseCarryArgs(['--env-file=e', '--agent=a', '--deploy-operation=op']).hosted, false);
});

it('the lock file is per agent and refuses an id that could leave its folder', () => {
  assert.match(carryLockFile('ag_f52811f7', 'C:/out'), /ag_f52811f7\.lock$/);
  for (const bad of ['../x', 'a/b', '', 'a b']) assert.throws(() => carryLockFile(bad, 'C:/out'), /Invalid agent id/);
});

it('detach, a closed stdin and a signal each detach once listening; nothing after it stops listening', async () => {
  const run = (act: (input: PassThrough) => void) => {
    const input = new PassThrough();
    let aborted = 0;
    const stop = listenCarryHosted(() => { aborted++; }, input, []);
    act(input);
    return new Promise<number>(resolve => setImmediate(() => { stop(); resolve(aborted); }));
  };
  await Promise.all([
    run(i => i.write('status\n')).then(n => assert.equal(n, 0)),
    run(i => i.write('detach\n')).then(n => assert.ok(n >= 1)),
    run(i => i.end()).then(n => assert.equal(n, 1)),
  ]);
});

it('looks up the newest confirmed deploy of the agent, and refuses when there is none', async () => {
  const calls: unknown[][] = [];
  const pool = (rows: { operation_id: string }[]) => ({
    query: async (sql: string, params: unknown[]) => { calls.push([sql, params]); return { rows } as never; },
  }) as never;
  assert.equal(await findConfirmedDeploy(pool([{ operation_id: 'op_1' }]), 'ag_1'), 'op_1');
  assert.match(String(calls[0]![0]), /kind = 'deploy' AND status = 'confirmed'/);
  assert.deepEqual(calls[0]![1], ['ag_1']);
  await assert.rejects(findConfirmedDeploy(pool([]), 'ag_1'), /Confirmed deploy baseline required/);
});
