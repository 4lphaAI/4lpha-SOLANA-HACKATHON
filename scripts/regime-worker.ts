// node scripts/regime-worker.ts --agent=<agent id> [--live] [--hosted] [--force-target=grid|carry|flat]
// Smart Switch worker (docs/specs/regime-switch-worker.md). Dry by default. Hosted runs come from the supervisor
// (scripts/agent-supervisor.ts, ruling 12); --force-target is the operator's test mode, never set from the app.
import { ConfigError } from '../src/config/env.ts';
import { DecisionSourceUnavailable } from '../src/strategies/regime/source.ts';
import { runRegimeWorker } from './lib/regime-worker.ts';
import { WorkerRefusal } from './lib/grid-plan.ts';
import { SmokeRefusal } from './lib/executor-smoke.ts';

runRegimeWorker(process.argv.slice(2)).catch((error: unknown) => {
  // ConfigError messages name variables only, never their values.
  console.error('[regime]', error instanceof WorkerRefusal || error instanceof SmokeRefusal || error instanceof DecisionSourceUnavailable ? error.message :
    error instanceof ConfigError ? 'Configuration: ' + error.message :
    'Startup or storage failed. Check the agent, configuration and state before restarting.');
  process.exitCode = 1;
});
