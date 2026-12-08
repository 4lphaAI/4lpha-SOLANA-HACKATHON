import assert from 'node:assert/strict';
import { it } from 'node:test';
import { AppError } from '../src/http/envelope.ts';
import { localSponsor } from '../src/services/sponsor-client.ts';

const OWNER = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';

it('runs at most maxConcurrent account-opening helpers at once and frees a slot on success or failure', async () => {
  const pending: Array<{ resolve: (v: { stdout: string }) => void; reject: (e: unknown) => void }> = [];
  const exec = () => new Promise<{ stdout: string }>((resolve, reject) => { pending.push({ resolve, reject }); });
  const sponsor = localSponsor('config.json', 'postgres://db', 'https://rpc', undefined, { maxConcurrent: 2, exec });

  const a = sponsor.open(OWNER);
  const b = sponsor.open(OWNER);
  await assert.rejects(sponsor.open(OWNER), (e: unknown) => e instanceof AppError && e.code === 'venue_unavailable');
  assert.equal(pending.length, 2, 'the refused open started no helper');

  pending[0]!.resolve({ stdout: JSON.stringify({ status: 'opening' }) });
  assert.equal(await a, 'opening');
  const c = sponsor.open(OWNER);
  assert.equal(pending.length, 3, 'a finished helper frees its slot');

  pending[1]!.reject(new Error('helper crashed'));
  await assert.rejects(b, (e: unknown) => e instanceof AppError && e.code === 'venue_unavailable');
  pending[2]!.resolve({ stdout: JSON.stringify({ error: 'sponsor_budget' }) });
  await assert.rejects(c, (e: unknown) => e instanceof AppError && e.code === 'cap_reached');

  // Both slots are free again after a crash and a refusal.
  const d = sponsor.open(OWNER);
  const e = sponsor.open(OWNER);
  assert.equal(pending.length, 5);
  pending[3]!.resolve({ stdout: JSON.stringify({ status: 'ready' }) });
  pending[4]!.resolve({ stdout: 'not json' });
  assert.equal(await d, 'ready');
  await assert.rejects(e, (err: unknown) => err instanceof AppError && err.code === 'venue_unavailable');
});
