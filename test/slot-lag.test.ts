import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SolanaError, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED } from '@solana/kit';
import { isSlotLag, retryOnSlotLag } from '../src/chain/slot-lag.ts';

const lag = () => new SolanaError(SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED, { contextSlot: 1n });
const noSleep = async () => {};

test('a lagging node is retried until it answers', async () => {
  let calls = 0;
  const value = await retryOnSlotLag(async () => {
    calls += 1;
    if (calls < 3) throw lag();
    return 'sim';
  }, { sleep: noSleep });
  assert.equal(value, 'sim');
  assert.equal(calls, 3);
});

test('other errors are thrown at once', async () => {
  let calls = 0;
  await assert.rejects(retryOnSlotLag(async () => {
    calls += 1;
    throw new Error('boom');
  }, { sleep: noSleep }), /boom/);
  assert.equal(calls, 1);
});

test('the lag error is rethrown after the last attempt', async () => {
  let calls = 0;
  await assert.rejects(retryOnSlotLag(async () => {
    calls += 1;
    throw lag();
  }, { attempts: 3, sleep: noSleep }), (e) => isSlotLag(e));
  assert.equal(calls, 3);
});
