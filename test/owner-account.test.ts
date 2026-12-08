import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import { deriveTraderAddresses, getPhoenixProgramAddress, type Authority } from '@ellipsis-labs/rise';
import { generateKeyPair, getAddressFromPublicKey, getAddressEncoder, getBase58Decoder, signBytes } from '@solana/kit';
import { loadConfig } from '../src/config/env.ts';
import { createApp } from '../src/http/app.ts';
import { createMarketDataService } from '../src/services/market-data.ts';
import { createMemoryStore } from '../src/store/memory.ts';
import { createCarryValuation, createOwnerAccountReader } from '../src/venue/phoenix/owner-account.ts';
import { createReadClient, createRisePhoenixReader } from '../src/venue/phoenix/reader.ts';
import { FIXTURE_API_URL, installReplay, recordedBody, RECORDED_AT_MS } from './helpers/replay.ts';

const rpcUrl = 'https://rpc.offline.test';
const iso = new Date(RECORDED_AT_MS).toISOString();
const stop = { stopLossId: 's1', status: 'active', trigger: { triggerPriceTicks: '7000', executionPriceTicks: '7010', side: 'bid', kind: 'ioc' } };
const group = { symbol: 'SOL', takeProfitTriggers: [], stopLossTriggers: [stop], conditionalTakeProfitTriggers: [], conditionalStopLossTriggers: [] };
const main = {
  subaccountIndex: 0, sequence: 1, collateral: '20000000', spotCollaterals: [],
  positions: [{ ...group, positionSequenceNumber: '3', basePositionLots: '-100', entryPriceTicks: '6000',
    virtualQuotePositionLots: '60000000', unsettledFundingQuoteLots: '0', accumulatedFundingQuoteLots: '0' }],
  orders: [{ symbol: 'SOL', orders: [{ orderSequenceNumber: '18446744073709551001', side: 'bid', orderType: 'limit',
    priceTicks: '5500', priceUsd: '55', initialSizeLots: '50', sizeRemainingLots: '25', reduceOnly: true, status: 'active' }] }],
  triggers: [group],
};

async function setup(t: TestContext, options: { fresh?: boolean; cashOnly?: boolean; delegated?: boolean; rpcError?: boolean; wrongSnapshot?: boolean;
  oldSnapshot?: boolean; positions?: typeof main.positions; spotCollaterals?: { assetIndex: number; symbol: string; balance: string; decimals: number }[] } = {}) {
  const keys = await generateKeyPair();
  const owner = await getAddressFromPublicKey(keys.publicKey);
  const other = await getAddressFromPublicKey((await generateKeyPair()).publicKey);
  const pda = await deriveTraderAddresses(owner as Authority, 0, 0).traderAccount();
  // Synthetic fixed trader header using the field layout of Rise 0.12.1, followed by an empty position map.
  const bytes = Buffer.alloc(240);
  createHash('sha256').update('account:trader').digest().copy(bytes, 0, 0, 8);
  bytes.set(getAddressEncoder().encode(pda), 24);
  bytes.set(getAddressEncoder().encode(owner), 56);
  bytes.set(getAddressEncoder().encode(options.delegated ? other : owner), 120);
  bytes.writeBigUInt64LE(100n, 16);
  const replay = installReplay((url, init) => {
    if (url.origin === rpcUrl) {
      const req = JSON.parse(String(init?.body)) as { method: string; id: string; params: [string] };
      assert.equal(req.method, 'getAccountInfo');
      assert.equal(req.params[0], pda);
      if (options.rpcError) return Response.json({ error: { code: -32000, message: 'internal.fixture' }, id: req.id, jsonrpc: '2.0' });
      const value = options.fresh ? null : { owner: getPhoenixProgramAddress(), lamports: 1, executable: false, space: bytes.length,
        rentEpoch: 0, data: [bytes.toString('base64'), 'base64'] };
      return Response.json({ jsonrpc: '2.0', id: req.id, result: { context: { slot: 123 }, value } });
    }
    if (url.pathname.startsWith('/v1/trader/state/')) {
      assert.equal(url.pathname, '/v1/trader/state/' + owner);
      assert.equal(url.searchParams.get('traderPdaIndex'), '0');
      const recorded = recordedBody('/v1/trader/state/') as { snapshot: object };
      return Response.json({ authority: options.wrongSnapshot ? other : owner, slot: options.oldSnapshot ? 50 : 123, slotIndex: 0, traderPdaIndex: 0,
        snapshot: { ...recorded.snapshot, subaccounts: [{ ...main, subaccountIndex: 1, collateral: '900000000' },
          { ...main, ...(options.cashOnly ? { orders: [], positions: [], triggers: [] } : { positions: options.positions ?? main.positions }),
            spotCollaterals: options.spotCollaterals ?? [] }] } });
    }
    return undefined;
  });
  t.after(() => replay.restore());
  const config = loadConfig({ SIWS_DOMAIN: 'example.test', SESSION_SECRET: 'offline-test-only'.repeat(3) });
  const store = createMemoryStore();
  const opts = { apiUrl: FIXTURE_API_URL };
  const client = createReadClient(opts);
  const reader = createOwnerAccountReader(rpcUrl, client, () => RECORDED_AT_MS);
  const app = createApp({ config, store, ownerAccount: reader, wallets: null, log() {}, now: () => RECORDED_AT_MS,
    marketData: createMarketDataService(createRisePhoenixReader(opts, client), { fundingHistory: async () => [] }) });
  const post = (path: string, body: unknown, cookie = '') => app.request('/v1/auth/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body),
  });
  const challenge = await post('nonce', { wallet: owner });
  const { data: { message } } = await challenge.json() as { data: { message: string } };
  const signature = getBase58Decoder().decode(await signBytes(keys.privateKey, Buffer.from(message)));
  const verified = await post('verify', { wallet: owner, message, signature }, challenge.headers.getSetCookie()[0]!.split(';')[0]);
  assert.equal(verified.status, 200);
  const cookie = verified.headers.getSetCookie().find((v) => v.startsWith('__Host-4lpha-session='))!.split(';')[0]!;
  const get = (who = owner, credentials = cookie) => app.request('/v1/owners/' + who + '/account', { headers: { Cookie: credentials } });
  const preview = (who: string, credentials: string = cookie) => app.request('/v1/owners/' + who + '/order-preview', {
    method: 'POST', headers: { Cookie: credentials, 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: 'SOL' }),
  });
  return { owner, other, get, preview, replay, store, logout: () => post('logout', {}, cookie) };
}

type Account = Omit<Awaited<ReturnType<ReturnType<typeof createOwnerAccountReader>>>, 'delegated'> & {
  owner: string; lockedByAgentId: string | null; manualLocked: boolean;
};
async function account(res: Response) {
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
  return (await res.json() as { data: Account }).data;
}

it('a newly signed-in wallet with no main trader gets an empty account from a confirmed RPC absence', async (t) => {
  const f = await setup(t, { fresh: true });
  assert.deepEqual(await account(await f.get()), { owner: f.owner, account: { portfolioIndex: 0, subaccountIndex: 0 },
    registered: false, depositEnabled: false, manualLocked: false, lockedByAgentId: null, asOf: iso, equityMicro: '0', availableMicro: '0',
    initialMarginMicro: '0', maintenanceMarginMicro: '0', positions: [], orders: [], triggers: [], orderWalletAssertions: false });
  assert.equal(f.replay.requests.length, 1);
});

it('values a funded short, open order and stop on the main cross account in quote micros and whole tokens', async (t) => {
  const f = await setup(t);
  const a = await account(await f.get());
  assert.equal(a.registered, true);
  assert.equal(a.manualLocked, false);
  assert.equal(a.equityMicro, '14890000');
  assert.equal(a.initialMarginMicro, '2604400');
  assert.equal(a.maintenanceMarginMicro, '1302200');
  assert.equal(a.availableMicro, '12285600');
  assert.equal(a.positions.length, 1);
  const p = a.positions[0]!;
  assert.equal(p.symbol, 'SOL');
  assert.equal(p.side, 'short');
  assert.equal(p.size, '1');
  assert.equal(p.markPrice, '65.11');
  assert.equal(p.entryPrice, '60');
  assert.equal(p.unrealizedPnlMicro, '-5110000');
  assert.ok(Number(p.liquidationPrice) > 65.11);
  assert.ok(Math.abs(Number(p.leverage) - 65.11 / 14.89) < 0.000001);
  assert.deepEqual(a.orders, [{ orderId: '18446744073709551001', symbol: 'SOL', side: 'buy', price: '55',
    size: '0.5', filled: '0.25', reduceOnly: true, placedAt: null }]);
  assert.deepEqual(a.triggers, [{ symbol: 'SOL', triggerId: 's1', kind: 'stop_loss', triggerPrice: '70', size: null, status: 'active', conditional: false }]);
});

it('distinguishes a registered USDC-only account from a new wallet without fetching market prices', async (t) => {
  const f = await setup(t, { cashOnly: true });
  const a = await account(await f.get());
  assert.equal(a.registered, true);
  assert.equal(a.equityMicro, '20000000');
  assert.equal(a.availableMicro, a.equityMicro);
  assert.deepEqual(a.positions, []);
  assert.equal(f.replay.requests.length, 2);
});

it('values spot at index for equity and with the Phoenix haircut for available margin', async (t) => {
  const f = await setup(t, { spotCollaterals: [{ assetIndex: 4294901760, symbol: 'SOL', decimals: 9, balance: '1000000000' }] });
  const a = await account(await f.get());
  assert.equal(a.equityMicro, '80040000'); // 14.89 USDC equity plus one SOL at the 65.15 index
  assert.equal(a.availableMicro, '64405600'); // 12.2856 free USDC plus 80% of 65.15
});

it('a running agent locks manual trading even while the owner remains position authority', async (t) => {
  const f = await setup(t);
  await f.store.insertAgent({ owner: f.owner, agentId: 'agent-1', agentKey: f.other, state: 'running', heldReason: null,
    strategyId: 'neutral-carry', market: 'SOL', preset: 'standard', params: {}, portfolioIndex: 0, subaccountIndex: 0,
    depositedMicro: 20000000n, createdAt: iso, updatedAt: iso, startedAt: iso, stoppedAt: null });
  const a = await account(await f.get());
  assert.equal(a.manualLocked, true);
  assert.equal(a.lockedByAgentId, 'agent-1');
  await f.store.updateAgent('agent-1', { state: 'stopped', stoppedAt: iso });
  assert.equal((await account(await f.get())).manualLocked, false);
});

it('on-chain delegation locks manual trading without a local agent record', async (t) => {
  const f = await setup(t, { delegated: true });
  const a = await account(await f.get());
  assert.equal(a.manualLocked, true);
  assert.equal(a.lockedByAgentId, null);
});

it('rejects unsigned, revoked and other-owner requests before any venue read', async (t) => {
  const f = await setup(t);
  assert.equal((await f.get(f.owner, '')).status, 401);
  const denied = await f.get(f.other);
  assert.equal((await f.preview(f.owner, '')).status, 401);
  assert.equal((await f.preview(f.other)).status, 403);
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('Cache-Control'), 'private, no-store');
  await f.logout();
  assert.equal((await f.preview(f.owner)).status, 401);
  assert.equal((await f.get()).status, 401);
  assert.equal(f.replay.requests.length, 0);
});

for (const options of [{ rpcError: true }, { wrongSnapshot: true }, { oldSnapshot: true }]) {
  it('fails closed on ' + Object.keys(options)[0], async (t) => {
    const f = await setup(t, options);
    const res = await f.get();
    assert.equal(res.status, 503);
    assert.equal((await res.json() as { error: { code: string } }).error.code, 'venue_unavailable');
  });
}

it('values carry at its guarded mark, includes unsettled funding once and rejects stale quote evidence', async t => {
  const index = 4294901760;
  const f = await setup(t, { positions: [{ ...main.positions[0]!, unsettledFundingQuoteLots: '130000' }],
    spotCollaterals: [{ assetIndex: index, symbol: 'SOL', decimals: 9, balance: '1000000000' }] });
  const client = createReadClient({ apiUrl: FIXTURE_API_URL });
  const value = createCarryValuation(client, () => RECORDED_AT_MS);
  const chain = { slot: 123n, lastUpdateSlot: 100n, authority: f.owner, positionAuthority: f.other, exists: true, traderAddress: '',
    conditionalOrdersAddress: '', conditionalOrdersExists: true, positions: new Map([[0, -100n]]), spotCollateral: new Map([[index, 1000000000n]]),
    stops: new Map<number, number>(), occupiedConditionalOrderIndices: [], quoteMicro: 20000000n };
  const pricing = { markMicro: 65000000n, index, decimals: 9 };
  const result = await value(f.owner, chain, 'SOL', 0, 100n, pricing);
  assert.equal(result.buffer, 15130000n);
  assert.equal(result.equity, 80130000n);
  assert.ok(result.initial > result.maintenance && result.resting);
  await assert.rejects(value(f.owner, { ...chain, quoteMicro: 9n }, 'SOL', 0, 100n, pricing), /quote/);
  await assert.rejects(value(f.owner, chain, 'SOL', 0, 124n, pricing), /slot_behind/);
});

it('shares one account read per owner inside the ttl window, then reads again', async (t) => {
  const f = await setup(t, { cashOnly: true });
  let clock = RECORDED_AT_MS;
  const reader = createOwnerAccountReader(rpcUrl, createReadClient({ apiUrl: FIXTURE_API_URL }), () => clock, { ttlMs: 3000 });
  const before = f.replay.requests.length;
  const [a, b] = await Promise.all([reader(f.owner), reader(f.owner)]);
  assert.deepEqual(a, b);
  const one = f.replay.requests.length - before;
  assert.ok(one > 0);
  await reader(f.owner);
  assert.equal(f.replay.requests.length - before, one, 'a second caller inside the window reuses the read');
  clock += 3001;
  await reader(f.owner);
  assert.equal(f.replay.requests.length - before, 2 * one, 'after the window the account is read again');
});

it('after a Phoenix 429, serves the last good read and waits out Retry-After before calling again', async (t) => {
  const f = await setup(t, { cashOnly: true });
  let clock = RECORDED_AT_MS;
  const real = createReadClient({ apiUrl: FIXTURE_API_URL });
  let limited = false;
  let calls = 0;
  const traders = real.api.traders();
  const limit = Object.assign(new Error('rate limited'), { name: 'PhoenixHttpError', status: 429, retryAfterSeconds: 2 });
  const client = { ...real, api: { ...real.api, traders: () => ({ ...traders,
    getTraderStateSnapshot: (...a: Parameters<typeof traders.getTraderStateSnapshot>) => {
      calls++;
      if (limited) return Promise.reject(limit);
      return traders.getTraderStateSnapshot(...a);
    } }) } } as typeof real;
  const reader = createOwnerAccountReader(rpcUrl, client, () => clock, { ttlMs: 3000, staleMs: 30_000 });
  const good = await reader(f.owner);
  limited = true;
  clock += 3001;
  assert.deepEqual(await reader(f.owner), good, 'the 429 is answered with the last good read');
  const after429 = calls;
  clock += 1000;
  assert.deepEqual(await reader(f.owner), good);
  assert.equal(calls, after429, 'no call to Phoenix inside the Retry-After window');
  clock += 1001;
  await reader(f.owner);
  assert.equal(calls, after429 + 1, 'calls again once the wait is over');
  clock += 40_000;
  await assert.rejects(reader(f.owner), (e: Error) => (e.cause as { status?: number }).status === 429, 'a read older than staleMs is not served');
});
