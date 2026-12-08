// npm run dca:worker -- --plan=<normalized.json> --owner=<address> --agent-wallet=<id> --start-slot=<deploy slot> [--ticks=5]
// Dry by default. The operator types --live in an interactive foreground terminal; never run it in the background.
import { ConfigError } from '../src/config/env.ts';
import { liveDcaSourceFactory } from './lib/dca-live-sources.ts';
import { runDcaWorker } from './lib/dca-worker.ts';
import { WorkerRefusal } from './lib/grid-plan.ts';
import { SmokeRefusal } from './lib/executor-smoke.ts';

// The real Phoenix reads, executor and DCA signer (scripts/lib/dca-live-sources.ts). Dry runs get the reads only.
runDcaWorker(process.argv.slice(2), liveDcaSourceFactory).catch((error: unknown) => {
  // ConfigError messages name variables only, never their values.
  console.error('[dca]', error instanceof WorkerRefusal || error instanceof SmokeRefusal ? error.message :
    error instanceof ConfigError ? 'Configuration: ' + error.message :
    'Startup or storage failed. Check the public plan, configuration and journal before restarting.');
  process.exitCode = 1;
});
