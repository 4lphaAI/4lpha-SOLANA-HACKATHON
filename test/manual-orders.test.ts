import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { Hono } from 'hono';
import {
  address,
  AccountRole,
  generateKeyPair,
  getAddressFromPublicKey,
  getBase64EncodedWireTransaction,
  getTransactionDecoder,
  signTransaction,
} from '@solana/kit';
import { createPhoenixClient, flight, type Authority } from '@ellipsis-labs/rise';
import { readDraft, quoteOrder, type BookInput } from '../src/venue/phoenix/manual-quote.ts';
import { manualInstructions, type ReviewedTicket } from '../packages/phoenix-manual/index.ts';
import { checkOrderVariant, decodeOwnerWire, ORDER_GUARD } from '../packages/phoenix-manual/solflare-order.ts';
import {
  compileV0Message,
  computeBudgetInstructions,
  messageHashHex,
  PLACEHOLDER_LIFETIME,
  unsignedWireBase64,
} from '../src/chain/transactions.ts';
import { createManualVenue } from '../src/venue/phoenix/manual.ts';
import { manualRoutes } from '../src/http/manual-orders.ts';
import type { AppDeps } from '../src/http/app.ts';
import { loadConfig } from '../src/config/env.ts';
import { createMemoryStore } from '../src/store/memory.ts';
import { createMemoryExecutionStore } from '../src/store/execution.ts';
import { createMemoryOwnerOps } from '../src/store/owner-ops.ts';
import { AppError, fail } from '../src/http/envelope.ts';
import { installReplay, FIXTURE_API_URL } from './helpers/replay.ts';

const input = {
  action: 'order',
  symbol: 'SOL',
  side: 'buy',
  margin: '100',
  leverage: 5,
  type: 'limit',
  limitPrice: '100',
  stopLoss: '95',
  takeProfit: '105',
};
const book: BookInput = {
  decimals: 2,
  tickSize: 10n,
  mark: '100',
  feePpm: 350n,
  availableMicro: 200_000_000n,
  tiers: [{ maxLeverage: 10, maxSizeBaseLots: 1000000 }],
  asks: [
    [100, 5],
    [101, 10],
  ],
  bids: [[99.9, 10]],
  position: undefined,
};
test('ticket uses exact USDC, ticks, lots and route-side depth', () => {
  const q = quoteOrder(readDraft(input), book);
  assert.equal(q.ticket.size, '5');
  assert.equal(q.ticket.price, '100');
  assert.equal(q.feeMicro, '175000');
  const market = quoteOrder(readDraft({ ...input, type: 'market', limitPrice: null }), book);
  assert.equal(market.ticket.price, '100.5');
  assert.equal(market.ticket.size, '4.97');
  assert.equal(market.fillPrice, '100');
  assert.throws(
    () => quoteOrder(readDraft({ ...input, type: 'market', limitPrice: null }), { ...book, asks: [[100, 0.01]] }),
    /depth/,
  );
  const short = quoteOrder(readDraft({ ...input, side: 'sell', stopLoss: '102', takeProfit: '97' }), book);
  assert.equal(short.ticket.side, 'sell');
  const close = quoteOrder(readDraft({ symbol: 'SOL', action: 'close' }), {
    ...book,
    position: { side: 'short', size: '0.01' },
    availableMicro: 0n,
  });
  assert.equal(close.ticket.side, 'buy');
  assert.equal(close.ticket.size, '0.01');
});
test('a reviewed market order retains the original size and bound on refresh', () => {
  const draft = readDraft({ ...input, type: 'market', limitPrice: null });
  const q = quoteOrder(draft, book);
  const refreshed = quoteOrder(draft, { ...book, mark: '100.2', asks: [[100.2, 100]] }, q.ticket);
  assert.deepEqual(refreshed.ticket, q.ticket);
  assert.throws(() => quoteOrder(draft, { ...book, mark: '101', asks: [[101, 100]] }, q.ticket), /depth/);
  assert.throws(() => readDraft({ ...input, reduceOnly: true }), /Unsupported order field/);
});
test('refuses bad margin, direction, leverage, units, zero size and fat-finger limits', () => {
  for (const bad of [
    { margin: '-12' },
    { margin: '1e3' },
    { margin: '0.0000001' },
    { side: 'hold' },
    { type: 'market' },
    { leverage: NaN },
    { slippageBps: 0 },
    { symbol: 'UNKNOWN' },
  ])
    assert.throws(() => readDraft({ ...input, ...bad }));
  for (const bad of [
    { margin: '0.000001' },
    { leverage: 20 },
    { stopLoss: '105' },
    { takeProfit: '95' },
    { limitPrice: '200' },
    { stopLoss: '95.00001' },
  ])
    assert.throws(() => quoteOrder(readDraft({ ...input, ...bad }), book));
  assert.throws(() => quoteOrder(readDraft(input), { ...book, availableMicro: 100_000_000n }), /fees/);
  assert.throws(() => quoteOrder(readDraft({ action: 'close', symbol: 'SOL' }), book), /closed/);
});
const builder = address('ESpvQ1JEN7VtgYMdsqVLkX5WSCEqcNs8iW2DNVpiNgNT') as Authority;
const rpcUrl = 'https://offline-rpc.invalid';
test('recorded Phoenix metadata builds real owner-only market, limit, post-only, triggers, cancel and reduce-only close instructions', async () => {
  const replay = installReplay((url, init) => {
    if (url.origin !== rpcUrl) return;
    const r = JSON.parse(String(init?.body));
    assert.equal(r.method, 'getAccountInfo');
    return Response.json({ jsonrpc: '2.0', id: r.id, result: { context: { slot: 100 }, value: null } });
  });
  try {
    const client = createPhoenixClient({
      rpcUrl,
      apiUrl: FIXTURE_API_URL,
      ws: false,
      exchangeMetadata: { stream: false },
      flight: { builderAuthority: builder },
    });
    const owner = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
    const market = (await client.api.markets().getMarkets()).find((m) => m.symbol === 'SOL')!;
    const ticket = quoteOrder(readDraft(input), book).ticket;
    for (const delta of [
      {},
      { postOnly: true },
      { type: 'market' },
      { action: 'close', type: 'market', stopLoss: null, takeProfit: null },
      { action: 'cancel', id: '128', stopLoss: null, takeProfit: null },
      { action: 'cancelTrigger', id: '2', size: '0', stopLoss: null, takeProfit: null },
      { takeProfit: null, stopLoss: null },
      { takeProfit: null, stopLoss: null, postOnly: true },
    ] as const) {
      const t: ReviewedTicket = { ...ticket, ...delta };
      const ix = await manualInstructions(client, market, owner, t, {
        createConditions: Boolean(t.stopLoss || t.takeProfit),
        slot: 100n,
      });
      const message = compileV0Message(
        owner,
        [...computeBudgetInstructions(400000, 100000n), ...ix],
        PLACEHOLDER_LIFETIME,
      );
      // Room for Solflare's change: one read-only key (32 bytes) and one 26-byte assertion with its header (docs/specs/solflare-orders.md).
      assert.ok(message.size + 64 <= 1232, `${t.action} ${t.type} ${t.stopLoss ?? "-"} ${t.takeProfit ?? "-"}: ${message.size} bytes`);
      const wire = getTransactionDecoder().decode(Buffer.from(unsignedWireBase64(message.messageBytes), 'base64'));
      assert.deepEqual(Object.keys(wire.signatures), [owner]);
      if (t.action === 'order' || t.action === 'close')
        assert.ok(ix.some((i) => i.programAddress === flight.FLIGHT_PROGRAM_ADDRESS));
      if (t.action === 'order' && t.type === 'market') assert.equal(ix.length, 3);
    }
  } finally {
    replay.restore();
  }
});
test('owner session to signed submission is idempotent across retries, lost response and wallet changes', async () => {
  const keys = await generateKeyPair(),
    owner = await getAddressFromPublicKey(keys.publicKey),
    store = createMemoryStore();
  const ops = createMemoryOwnerOps(store, createMemoryExecutionStore());
  const token = 'a'.repeat(64),
    now = Date.now();
  await store.createOwnerSession(
    'offline-challenge',
    createHash('sha256').update(token).digest('hex'),
    owner,
    now + 100000,
    now,
  );
  const pure = createManualVenue(rpcUrl, FIXTURE_API_URL, builder);
  const q = quoteOrder(readDraft(input), book);
  const preview = {
    ticket: q.ticket,
    fillPrice: q.fillPrice,
    feeMicro: q.feeMicro,
    marginMicro: q.marginMicro,
    liquidationPrice: null,
    trigger: null,
  };
  const fm0 = compileV0Message(owner, computeBudgetInstructions(200000, 100000n), PLACEHOLDER_LIFETIME);
  const fm = {
    ...fm0,
    messageHash: messageHashHex(fm0.messageBytes),
    lastValidBlockHeight: 100n,
    unitLimit: 200000,
    unitPrice: 100000n,
  };
  let locked = false,
    sends = 0;
  const venue = {
    ...pure,
    preview: async () => preview,
    build: async () => ({ fm, slot: '10' }),
    rpc: {
      ...pure.rpc,
      signatures: async () => [{ signature: 'boundary', slot: 5n, failed: false }],
      blockHeight: async () => 9n,
    },
    account: async () => ({
      registered: true,
      delegated: locked,
      equityMicro: '100',
      availableMicro: '100',
      initialMarginMicro: '0',
      maintenanceMarginMicro: '0',
      positions: [],
      orders: [],
      triggers: [],
    }),
    broadcast: async () => {
      sends++;
      throw new Error('lost response');
    },
  };
  const app = new Hono();
  app.onError((e, c) => {
    const r = fail(e);
    return c.json(r.body, r.status);
  });
  const config = loadConfig({ SIWS_DOMAIN: 'web.example', SESSION_SECRET: 'offline-test-value-'.repeat(3) });
  app.route(
    '/manual',
    manualRoutes({
      config,
      now: () => now,
      store,
      manual: { ops, venue, enabled: true },
      ownerOps: {},
    } as unknown as AppDeps),
  );
  const post = (path: string, body: unknown, cookie = token) =>
    app.request('/manual/' + path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://web.example',
        cookie: '__Host-4lpha-session=' + cookie,
      },
      body: JSON.stringify(body),
    });
  assert.equal((await post('orders/validate', input, 'x')).status, 401);
  const validation = await post('orders/validate', input);
  assert.equal(validation.status, 200);
  const { data: proof } = (await validation.json()) as { data: { expires: number; proof: string } };
  const request = {
    requestId: randomUUID(),
    draft: input,
    ticket: q.ticket,
    expires: proof.expires,
    proof: proof.proof,
  };
  assert.equal((await post('orders/prepare', { ...request, ticket: { ...q.ticket, size: '999' } })).status, 400);
  const r = await post('orders/prepare', request);
  assert.equal(r.status, 200);
  type ResponseData = { data: { operationId: string; transactions: [{ base64: string }] } };
  const { data } = (await r.json()) as ResponseData;
  // Served once: the same request ID does not return the bytes again (docs/specs/solflare-orders.md).
  assert.equal((await post('orders/prepare', request)).status, 409);
  assert.equal((await post('orders/prepare', { ...request, requestId: randomUUID() })).status, 409);
  const wire = getTransactionDecoder().decode(Buffer.from(data.transactions[0].base64, 'base64'));
  const signed = getBase64EncodedWireTransaction(await signTransaction([keys], wire));
  const send = { operationId: data.operationId, wire: signed };
  assert.equal((await post('submit', { ...send, wire: data.transactions[0].base64 })).status, 400);
  locked = true;
  assert.equal((await post('submit', send)).status, 409);
  locked = false;
  assert.equal((await post('submit', send)).status, 200);
  assert.equal((await post('submit', send)).status, 200);
  assert.equal(sends, 1);
  const op = await store.getOperation(data.operationId);
  assert.equal(op?.status, 'submitted');
  assert.equal(op.hints?.length, 1);
});

async function solflareWorld(opts: { flag: boolean; feeShown: boolean }) {
  const keys = await generateKeyPair(),
    owner = await getAddressFromPublicKey(keys.publicKey),
    store = createMemoryStore();
  const ops = createMemoryOwnerOps(store, createMemoryExecutionStore());
  const token = 'b'.repeat(64),
    now = Date.now();
  await store.createOwnerSession('offline-challenge', createHash('sha256').update(token).digest('hex'), owner, now + 100000, now);
  const pure = createManualVenue(rpcUrl, FIXTURE_API_URL, builder);
  const q = quoteOrder(readDraft(input), book);
  const preview = { ticket: q.ticket, fillPrice: q.fillPrice, feeMicro: q.feeMicro, marginMicro: q.marginMicro, liquidationPrice: null, trigger: null };
  const body = { programAddress: flight.FLIGHT_PROGRAM_ADDRESS, accounts: [{ address: owner, role: AccountRole.WRITABLE_SIGNER }], data: Uint8Array.of(9) };
  const lifetime = { blockhash: '5Gg9897qAgU8sndJ3ovNwmMuTkUx5jkQD2uyMQDiQTLY', lastValidBlockHeight: 100n };
  const fm0 = compileV0Message(owner, [...computeBudgetInstructions(200000, 100000n), body], lifetime);
  const fm = { ...fm0, messageHash: messageHashHex(fm0.messageBytes), lastValidBlockHeight: 100n, unitLimit: 200000, unitPrice: 100000n };
  const floor = Buffer.alloc(8);
  floor.writeBigUInt64LE(1_000_000n);
  const guard = { programAddress: address('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95'), accounts: [{ address: owner, role: AccountRole.READONLY }],
    data: Buffer.concat([Buffer.from(ORDER_GUARD.head, 'hex'), floor, Buffer.from(ORDER_GUARD.tail, 'hex')]) };
  const variant = (extra = 20000) => compileV0Message(owner, [...computeBudgetInstructions(200000 + extra, 100000n), body, guard], lifetime).messageBytes;
  let sends = 0, simulated = 0;
  const venue = {
    ...pure,
    preview: async () => preview,
    build: async () => ({ fm, slot: '10', createConditions: false }),
    rpc: { ...pure.rpc, signatures: async () => [{ signature: 'boundary', slot: 5n, failed: false }], blockHeight: async () => 9n },
    account: async () => ({ registered: true, delegated: false, equityMicro: '100', availableMicro: '100', initialMarginMicro: '0',
      maintenanceMarginMicro: '0', positions: [], orders: [], triggers: [] }),
    // The real grammar check; the RPC simulation is replaced offline and counted.
    verifyOrderVariant: async (o: string, stored: string, hash: string, _c: boolean, signed: Awaited<ReturnType<typeof pure.readSignedOrder>>) => {
      const original = decodeOwnerWire(stored, o, false);
      if (messageHashHex(Buffer.from(original.tx.messageBytes)) !== hash) throw new Error('baseline');
      try { checkOrderVariant(original, signed.candidate, o); } catch { throw new AppError('validation_failed', 'refused offline'); }
      simulated++;
    },
    broadcast: async () => { sends++; },
  };
  const app = new Hono();
  app.onError((e, c) => { const r = fail(e); return c.json(r.body, r.status); });
  const config = loadConfig({ SIWS_DOMAIN: 'web.example', SESSION_SECRET: 'offline-test-value-'.repeat(3) });
  app.route('/manual', manualRoutes({ config, now: () => now, store,
    manual: { ops, venue, enabled: true, orderWalletAssertions: opts.flag }, ownerOps: {} } as unknown as AppDeps));
  const post = (path: string, b: unknown) => app.request('/manual/' + path, { method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://web.example', cookie: '__Host-4lpha-session=' + token }, body: JSON.stringify(b) });
  const validation = (await (await post('orders/validate', input)).json()) as { data: { expires: number; proof: string; walletAssertions: boolean } };
  const prepared = (await (await post('orders/prepare', { requestId: randomUUID(), draft: input, ticket: q.ticket,
    expires: validation.data.expires, proof: validation.data.proof, feeShown: opts.feeShown })).json()) as
    { data: { operationId: string; walletAssertions: boolean; transactions: [{ base64: string }] } };
  const sign = async (bytes: Uint8Array) => getBase64EncodedWireTransaction(await signTransaction([keys],
    getTransactionDecoder().decode(Buffer.from(unsignedWireBase64(bytes), 'base64'))));
  return { store, post, prepared: prepared.data, quote: validation.data, variant, sign, fm, counts: () => ({ sends, simulated }) };
}

test('a Solflare-changed order is bound once after the grammar check, only with the flag and a shown fee', async () => {
  const w = await solflareWorld({ flag: true, feeShown: true });
  assert.equal(w.quote.walletAssertions, true);
  assert.equal(w.prepared.walletAssertions, true);
  const wire = await w.sign(w.variant());
  const send = { operationId: w.prepared.operationId, wire };
  assert.equal((await w.post('submit', { ...send, wire: await w.sign(w.variant(20001)) })).status, 400);
  assert.equal((await w.post('submit', send)).status, 200);
  assert.equal((await w.post('submit', send)).status, 200);
  assert.deepEqual(w.counts(), { sends: 1, simulated: 1 });
  const op = await w.store.getOperation(w.prepared.operationId);
  assert.equal(op?.status, 'submitted');
  assert.equal(op?.transactions[0]?.depositBinding?.hash, messageHashHex(w.variant()));
  // The original, now a different version than the bound one, conflicts and is never broadcast.
  assert.equal((await w.post('submit', { ...send, wire: await w.sign(w.fm.messageBytes) })).status, 409);
  assert.equal(w.counts().sends, 1);
});

test('an exact order also goes through the one bind and keeps its prepared hash', async () => {
  const w = await solflareWorld({ flag: true, feeShown: true });
  const send = { operationId: w.prepared.operationId, wire: await w.sign(w.fm.messageBytes) };
  assert.equal((await w.post('submit', send)).status, 200);
  const op = await w.store.getOperation(w.prepared.operationId);
  assert.equal(op?.transactions[0]?.depositBinding?.hash, w.fm.messageHash);
  assert.deepEqual(w.counts(), { sends: 1, simulated: 0 });
  assert.equal((await w.post('submit', { ...send, wire: await w.sign(w.variant()) })).status, 409);
});

for (const opts of [{ flag: false, feeShown: true }, { flag: true, feeShown: false }]) {
  test(`refuses a changed order without both the flag and the displayed fee (${JSON.stringify(opts)})`, async () => {
    const w = await solflareWorld(opts);
    assert.equal(w.prepared.walletAssertions, false);
    assert.equal((await w.post('submit', { operationId: w.prepared.operationId, wire: await w.sign(w.variant()) })).status, 400);
    const op = await w.store.getOperation(w.prepared.operationId);
    assert.equal(op?.status, 'awaiting_signatures');
    assert.equal(op?.transactions[0]?.depositRefusal?.count, 4);
    assert.deepEqual(w.counts(), { sends: 0, simulated: 0 });
  });
}

// docs/specs/phantom-wallet-guards.md: Phantom adds its assertion and leaves the compute budget alone.
test('a Phantom-style changed order (assertion added, compute budget untouched) is bound once under the same flag', async () => {
  const w = await solflareWorld({ flag: true, feeShown: true });
  const send = { operationId: w.prepared.operationId, wire: await w.sign(w.variant(0)) };
  assert.equal((await w.post('submit', send)).status, 200);
  assert.equal((await w.post('submit', send)).status, 200);
  assert.deepEqual(w.counts(), { sends: 1, simulated: 1 });
  const op = await w.store.getOperation(w.prepared.operationId);
  assert.equal(op?.transactions[0]?.depositBinding?.hash, messageHashHex(w.variant(0)));
  const off = await solflareWorld({ flag: false, feeShown: true });
  assert.equal((await off.post('submit', { operationId: off.prepared.operationId, wire: await off.sign(off.variant(0)) })).status, 400);
  assert.deepEqual(off.counts(), { sends: 0, simulated: 0 });
});

test('a Phoenix 429 during review answers 503 with a plain busy message, wrapped or not', async () => {
  const { isPhoenixRateLimit, PHOENIX_BUSY } = await import('../src/venue/phoenix/rate-limit.ts');
  const { VenueError } = await import('../src/venue/phoenix/types.ts');
  const limited = Object.assign(new Error('rate_limited'), { name: 'PhoenixHttpError', status: 429 });
  assert.equal(isPhoenixRateLimit(limited), true);
  assert.equal(isPhoenixRateLimit(new VenueError('phoenix', 'ownerAccount', limited)), true);
  assert.equal(isPhoenixRateLimit(Object.assign(new Error('x'), { name: 'PhoenixHttpError', status: 500 })), false);
  const keys = await generateKeyPair(), owner = await getAddressFromPublicKey(keys.publicKey), store = createMemoryStore();
  const token = 'c'.repeat(64), now = Date.now();
  await store.createOwnerSession('offline-challenge', createHash('sha256').update(token).digest('hex'), owner, now + 100000, now);
  for (const thrown of [limited, new VenueError('phoenix', 'ownerAccount', limited)]) {
    const venue = { ...createManualVenue(rpcUrl, FIXTURE_API_URL, builder), preview: async () => { throw thrown; } };
    const app = new Hono();
    app.onError((e, c) => { const r = fail(e); return c.json(r.body, r.status); });
    const config = loadConfig({ SIWS_DOMAIN: 'web.example', SESSION_SECRET: 'offline-test-value-'.repeat(3) });
    app.route('/manual', manualRoutes({ config, now: () => now, store,
      manual: { ops: createMemoryOwnerOps(store, createMemoryExecutionStore()), venue, enabled: true }, ownerOps: {} } as unknown as AppDeps));
    const res = await app.request('/manual/orders/validate', { method: 'POST', body: JSON.stringify(input),
      headers: { 'content-type': 'application/json', origin: 'https://web.example', cookie: '__Host-4lpha-session=' + token } });
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as { error: { message: string } }).error.message, PHOENIX_BUSY);
  }
});
