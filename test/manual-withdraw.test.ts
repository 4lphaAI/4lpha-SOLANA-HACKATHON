import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { generateKeyPair, getAddressFromPublicKey, getBase64EncodedWireTransaction, getTransactionDecoder, signTransaction } from '@solana/kit';
import { Hono } from 'hono';
import { manualRoutes } from '../src/http/manual-orders.ts';
import { fail } from '../src/http/envelope.ts';
import { loadConfig } from '../src/config/env.ts';
import type { AppDeps } from '../src/http/app.ts';
import { compileV0Message, computeBudgetInstructions, unsignedWireBase64, messageHashHex, PLACEHOLDER_LIFETIME } from '../src/chain/transactions.ts';
import { createMemoryStore } from '../src/store/memory.ts';
import { createMemoryExecutionStore } from '../src/store/execution.ts';
import { createMemoryOwnerOps } from '../src/store/owner-ops.ts';
import { createManualVenue } from '../src/venue/phoenix/manual.ts';
import { immediateWithdrawable } from '../src/venue/phoenix/manual-withdraw.ts';
import { checkWithdrawalExposure, traderExposure } from '../packages/phoenix-manual/withdraw-exposure.ts';
import { decodeTrader } from '@ellipsis-labs/rise';
import openStop from './fixtures/phoenix/chain-trader-active-stop.json' with { type: 'json' };

test('uses venue withdrawable margin and the current immediate budget in native units', () => {
  const queue = { withdrawalFee: 10n, totalQueuedAmount: 0n,
    withdrawThrottle: { maxBudget: 500n, remainingBudget: 100n, lastUpdateSlot: 10n, replenishAmountPerSlot: 10n } } as Parameters<typeof immediateWithdrawable>[3];
  assert.equal(immediateWithdrawable(125n, 20n, 19n, queue).availableMicro, '125');
  assert.equal(immediateWithdrawable(5000n, 20n, 20n, queue).availableMicro, '200');
  assert.equal(immediateWithdrawable(5000n, 80n, 20n, queue).availableMicro, '500');
  assert.equal(immediateWithdrawable(125n, 20n, 21n, queue).availableMicro, '0');
  assert.equal(immediateWithdrawable(125n, 20n, 20n, { ...queue, totalQueuedAmount: 1n as typeof queue.totalQueuedAmount }).availableMicro, '0');
});
test('requires the same open legs and orders and bounds the trader debit after funding', () => {
  const before = { cash: 5000000n, funding: 0n, exposure: 'SOL,10 lots,working stop' };
  const after = { ...before, cash: 3750003n, funding: 3n };
  checkWithdrawalExposure(before, after, 1250000n, 0n);
  assert.throws(() => checkWithdrawalExposure(before, { ...after, exposure: 'flat' }, 1250000n, 0n));
  assert.throws(() => checkWithdrawalExposure(before, { ...after, cash: 3500000n }, 1250000n, 5n));
});
test('withdrawal of spare quote collateral preserves a recorded open position and its conditional order', () => {
  const accounts: Record<string, string> = openStop.accounts;
  const trader = decodeTrader(Buffer.from(accounts[openStop.traderAddress]!, 'base64'));
  const index = [{ trader: trader.key, nodeIndex: 7, state: { ...trader.state } }];
  assert.ok(trader.positions.entries.some(e => e.value.baseLotPosition !== 0n));
  assert.ok(trader.occupiedConditionalOrderIndices.length);
  assert.throws(() => traderExposure(trader, [], []));
  const before = traderExposure(trader, index, []);
  index[0]!.state.quoteLotCollateral = (before.cash - 250000n) as typeof trader.state.quoteLotCollateral;
  checkWithdrawalExposure(before, traderExposure(trader, index, []), 250000n, 0n);
  assert.throws(() => checkWithdrawalExposure(before, traderExposure({ ...trader, occupiedConditionalOrderIndices: [] }, index, []), 250000n, 0n));
});
test('owner with no agent can prepare and submit once, after a fresh margin check', async () => {
  const keys = await generateKeyPair(), owner = await getAddressFromPublicKey(keys.publicKey);
  const store = createMemoryStore(), ops = createMemoryOwnerOps(store, createMemoryExecutionStore());
  const token = 'c'.repeat(64), now = Date.now();
  await store.createOwnerSession('test', createHash('sha256').update(token).digest('hex'), owner, now + 600000, now);
  const venue = createManualVenue('https://rpc.invalid', 'https://venue.invalid', owner);
  const frame = compileV0Message(owner, computeBudgetInstructions(110000, 100000n), PLACEHOLDER_LIFETIME);
  let max = '1234567', fee = '500000', delegated = false, sends = 0, height = 100n, simulations = 0;
  const deps = { config: loadConfig({ SIWS_DOMAIN: 'test.example', SESSION_SECRET: 'f'.repeat(40) }), store, ownerOps: {}, now: () => now,
    manual: { enabled: true, ops, venue: { ...venue,
      // Existing SOL exposure is deliberate. Standalone withdrawals do not run the agent flatten predicate.
      account: async () => ({ owner, registered: true, positions: [{ symbol: 'SOL', size: '0.1' }] }),
      withdrawalState: async () => ({ owner, registered: true, delegated, availableMicro: max, feeMicro: fee, reason: null }),
      rpc: { ...venue.rpc, signatures: async () => [{ signature: 'start', slot: 90n }], blockHeight: async () => height },
      buildWithdrawal: async (_owner: string, amount: bigint) => { assert.equal(amount, 1234567n); return {
        ...frame, lastValidBlockHeight: 110n, messageHash: messageHashHex(frame.messageBytes) }; },
      checkWithdrawal: async () => { simulations++; },
      broadcast: async () => { sends++; throw Error('relay response lost'); },
    } } };
  const app = new Hono();
  app.onError((e,c) => { const r = fail(e); return c.json(r.body, r.status); });
  app.route('/v1/manual', manualRoutes(deps as unknown as AppDeps));
  const req = (path: string, body?: unknown, auth = token) => app.request('/v1/manual/' + path, {
    headers: { cookie: '__Host-4lpha-session=' + auth, origin: 'https://test.example', 'content-type': 'application/json' },
    ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}) });
  const path = 'funding/withdraw/prepare', form = { amount: '1.234567', feeMicro: fee, requestId: randomUUID(), feeShown: false };
  assert.equal((await req(path, form, 'invalid')).status, 401);
  assert.equal((await req('funding/withdraw/status')).status, 200);
  assert.equal((await req(path, { ...form, destination: owner })).status, 400);
  assert.equal((await req(path, { ...form, amount: '1.234568' })).status, 400);
  assert.equal((await req(path, { ...form, amount: '0.0000001' })).status, 400);
  delegated = true;
  const locked = await (await req('funding/withdraw/status')).json() as { data: { phoenixAvailableMicro: string; availableMicro: string; manualLocked: boolean } };
  assert.equal(locked.data.phoenixAvailableMicro, max);
  assert.equal(locked.data.availableMicro, '0'); assert.equal(locked.data.manualLocked, true);
  assert.equal((await req(path, form)).status, 409); delegated = false;
  const prepared = await req(path, form); assert.equal(prepared.status, 200);
  const { data: p } = await prepared.json() as { data: { operationId: string; amountMicro: string; kind: string } };
  assert.equal(p.amountMicro, '1234567'); assert.equal(p.kind, 'manual_withdraw');
  assert.equal((await req(path, form)).status, 409);
  const unsigned = getTransactionDecoder().decode(Buffer.from(unsignedWireBase64(frame.messageBytes), 'base64'));
  const wire = getBase64EncodedWireTransaction(await signTransaction([keys], unsigned));
  const altered = compileV0Message(owner, computeBudgetInstructions(130000, 100000n), PLACEHOLDER_LIFETIME);
  const variant = await signTransaction([keys], getTransactionDecoder().decode(Buffer.from(unsignedWireBase64(altered.messageBytes), 'base64')));
  const otherWire = getBase64EncodedWireTransaction(variant);
  assert.equal((await req('submit', { operationId: p.operationId, wire: otherWire })).status, 403);
  const submit = () => req('submit', { operationId: p.operationId, wire });
  max = '1234566'; assert.equal((await submit()).status, 400);
  max = '1234567'; fee = '500001'; assert.equal((await submit()).status, 400); fee = '500000';
  delegated = true; assert.equal((await submit()).status, 409); delegated = false;
  height = 111n; assert.equal((await submit()).status, 410); height = 100n;
  assert.equal(sends, 0);
  assert.equal((await submit()).status, 200);
  assert.equal((await submit()).status, 200); assert.equal(sends, 1);
  assert.equal((await req('submit', { operationId: p.operationId, wire: otherWire })).status, 409);
  assert.ok(simulations > 0);
  assert.equal((await store.getOperation(p.operationId))?.status, 'submitted');
});
