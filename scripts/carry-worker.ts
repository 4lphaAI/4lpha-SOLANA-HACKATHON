import { clearStaleLock } from './lib/grid-worker.ts';
import { acquireJournalLock } from './lib/executor-smoke.ts';
import { carryDiagnostic, carryLockFile, listenCarryHosted, parseCarryArgs, runCarry } from './lib/carry-worker.ts';

// Foreground, or hosted by the agent supervisor (--hosted). An interrupted process leaves positions protected and its
// journal recoverable.
try {
  const args = parseCarryArgs(process.argv.slice(2));
  if (args.envFile) process.loadEnvFile(args.envFile);
  const controller = new AbortController();
  let stopListening = () => {};
  let release = () => {};
  if (args.hosted) {
    // One hosted worker per agent: the lock file (a dead pid's stale lock is removed), then the store's carry lock.
    const lockFile = carryLockFile(args.agent);
    if (clearStaleLock(lockFile) !== 'free') throw new Error('Another worker holds this agent');
    release = acquireJournalLock(lockFile.slice(0, -'.lock'.length));
    stopListening = listenCarryHosted(() => controller.abort());
  } else {
    process.once('SIGINT', () => controller.abort());
    process.once('SIGTERM', () => controller.abort());
  }
  try {
    await runCarry(args, process.env, s => console.log(s), controller.signal);
    if (args.hosted && controller.signal.aborted) console.log('Hosted carry worker detached. The short and its on-chain stop stay; the next worker resumes this agent.');
  } finally {
    stopListening();
    release();
  }
} catch (err) {
  // Upstream messages may contain RPC credentials. Only publish fixed diagnostics.
  console.error(carryDiagnostic(err, process.argv.slice(2).includes('--live')));
  process.exitCode = 1;
}
