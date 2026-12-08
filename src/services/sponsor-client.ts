import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { AppError } from '../http/envelope.ts';
const run = promisify(execFile);

/** At most this many account-opening helpers (each a Node child process) run at once, across all owners. */
export const MAX_CONCURRENT_OPENS = 4;

type ExecOptions = { windowsHide: boolean; timeout: number; maxBuffer: number; env: Record<string, string> };
type Exec = (file: string, args: string[], options: ExecOptions) => Promise<{ stdout: string }>;

export function localSponsor(configFile: string, db: string, rpcUrl: string, systemRoot: string | undefined,
  opts: { maxConcurrent?: number; exec?: Exec } = {}) {
  const helper = fileURLToPath(new URL('../../scripts/funding-sponsor.ts', import.meta.url));
  const exec: Exec = opts.exec ?? ((file, args, options) => run(file, args, options));
  const maxConcurrent = opts.maxConcurrent ?? MAX_CONCURRENT_OPENS;
  let running = 0;
  return {
    async available() {
      try {
        await access(configFile);
        return true;
      } catch {
        return false;
      }
    },
    async open(owner: string): Promise<'ready' | 'opening'> {
      // A burst of opens from many fresh wallets cannot start an unbounded number of helper processes.
      if (running >= maxConcurrent) throw new AppError('venue_unavailable', 'Account opening is busy. Try again in a moment.');
      running += 1;
      let result: { status?: string; error?: string };
      try {
        const { stdout } = await exec(process.execPath, [helper, '--request', owner], {
          windowsHide: true,
          timeout: 35_000,
          maxBuffer: 4096,
          env: {
            ...(systemRoot ? { SystemRoot: systemRoot } : {}),
            DATABASE_URL: db,
            SOLANA_RPC_URL: rpcUrl,
            ONBOARDING_SPONSOR_CONFIG: configFile,
          },
        });
        result = JSON.parse(stdout);
      } catch {
        throw new AppError('venue_unavailable', 'Activation status is unavailable. Check again.');
      } finally {
        running -= 1;
      }
      if (result.status === 'ready' || result.status === 'opening') return result.status;
      if (result.error === 'sponsor_budget')
        throw new AppError('cap_reached', 'The account-opening budget is exhausted.');
      if (result.error === 'owner_sponsor_spent')
        throw new AppError(
          'cap_reached',
          'The previous sponsored activation failed on-chain. Contact the operator.',
        );
      if (result.error === 'registration_pending') return 'opening';
      if (result.error === 'account_delegated') throw new AppError('manual_locked');
      throw new AppError(
        'venue_unavailable',
        result.error === 'sponsor_off'
          ? 'Sponsored opening is unavailable.'
          : 'Phoenix could not activate the account. Check again.',
      );
    },
  };
}
