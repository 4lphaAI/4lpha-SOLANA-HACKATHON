import { ConfigError } from '../src/config/env.ts';
import { FeePayerConfigError } from '../src/signer/privy/fee-payer.ts';
import { runGridWorker } from './lib/grid-worker.ts';
import { WorkerRefusal } from './lib/grid-plan.ts';
import { SmokeRefusal } from './lib/executor-smoke.ts';

runGridWorker(process.argv.slice(2)).catch((error: unknown) => {
  // ConfigError and FeePayerConfigError messages name variables only, never their values.
  console.error('[grid]', error instanceof WorkerRefusal || error instanceof SmokeRefusal ? error.message :
    error instanceof ConfigError || error instanceof FeePayerConfigError ? 'Configuration: ' + error.message :
    'Startup or storage failed. Check the public plan, configuration and journal before restarting.');
  process.exitCode = 1;
});
