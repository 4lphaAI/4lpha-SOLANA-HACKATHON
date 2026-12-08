import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { createKeyPairFromPrivateKeyBytes, getAddressFromPublicKey, getAddressEncoder } from '@solana/kit';
import pg from 'pg';
import { sponsorshipSchema } from '../src/store/sponsorship.ts';
test(
  'isolated signer verifies and signs only the registration, journals before the mocked co-signer response is lost',
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), '4lpha-sponsor-test-'));
    const seed = randomBytes(32),
      pair = await createKeyPairFromPrivateKeyBytes(seed),
      payer = await getAddressFromPublicKey(pair.publicKey);
    const fixture = JSON.parse(
      await (
        await import('node:fs/promises')
      ).readFile(new URL('./fixtures/phoenix/manual-registration.json', import.meta.url), 'utf8'),
    );
    const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const keyFile = join(dir, 'fixture-key'),
      config = join(dir, 'budget.json');
    try {
      // Test-only ephemeral key, no funded key and no requests can leave the replay transport.
      await writeFile(keyFile, JSON.stringify([...seed, ...getAddressEncoder().encode(payer)]), { mode: 0o600 });
      await writeFile(
        config,
        JSON.stringify({ live: true, payer, keyFile, maxLamports: '10000000', maxAttempts: 5 }),
      );
      await pool.query(sponsorshipSchema);
      const { stdout, stderr } = await promisify(execFile)(
        process.execPath,
        [
          '--import',
          new URL('./helpers/registration-replay.ts', import.meta.url).href,
          fileURLToPath(new URL('../scripts/funding-sponsor.ts', import.meta.url)),
          '--request',
          fixture.owner,
        ],
        {
          timeout: 10000,
          env: {
            SystemRoot: process.env.SystemRoot,
            FIXTURE_PAYER: payer,
            DATABASE_URL: process.env.TEST_DATABASE_URL,
            ONBOARDING_SPONSOR_CONFIG: config,
            SOLANA_RPC_URL: 'https://registration.invalid',
          },
        },
      );
      assert.deepEqual(JSON.parse(stdout), { status: 'opening' });
      assert.match(stderr, /verified-offline-registration/);
      const r = await pool.query('SELECT signature FROM manual_registrations WHERE payer=$1', [payer]);
      assert.equal(r.rowCount, 1);
    } finally {
      await pool.query('DELETE FROM manual_registrations WHERE payer=$1', [payer]);
      await pool.end();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
