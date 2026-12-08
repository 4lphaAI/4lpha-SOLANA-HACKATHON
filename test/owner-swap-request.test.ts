import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AppError } from '../src/http/envelope.ts';
import { OwnerSessionNotActive } from '../src/venue/phoenix/owner-session/service.ts';
import { PINNED_PHOENIX_API } from '../src/venue/phoenix/owner-session/key.ts';
import {
  fetchOwnerSwap, ownerSwapRequest, SWAP_PATH, swapTransport, SwapRequestRefused, type SwapSession,
} from '../src/venue/phoenix/owner-ops/swap-request.ts';

const OWNER = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const TRADER = '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T';

const req = (direction: 'buy' | 'sell' = 'buy', market: 'SOL' | 'ETH' = 'SOL') =>
  ownerSwapRequest({ owner: OWNER, traderAccount: TRADER, market, direction, amountInAtoms: 16_000_000n, unitPriceMicroLamports: 100_000n });

function session(): SwapSession & { readyCalls: number; tokens: string[] } {
  const s = {
    readyCalls: 0, tokens: [] as string[],
    async withAccessToken<T>(_o: string, fn: (t: string) => Promise<T>) { const t = `tok${s.tokens.length}`; s.tokens.push(t); return fn(t); },
    async ready() { s.readyCalls++; return 'active'; },
  };
  return s;
}

const respond = (seq: { status: number; body: unknown }[]) => {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const r = seq[Math.min(calls.length - 1, seq.length - 1)]!;
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { impl, calls };
};

describe('owner swap request', () => {
  it('builds the owner-signed request (section 3.3)', () => {
    const r = req();
    assert.equal(r.authority, OWNER);
    assert.equal(r.positionAuthority, OWNER);
    assert.equal(r.feePayer, OWNER);
    assert.equal(r.traderAccount, TRADER);
    assert.equal(r.traderPdaIndex, 0);
    assert.equal(r.traderSubaccountIndex, 0);
    assert.equal(r.assetIn, 'quote');
    assert.equal(r.assetOut, 'sol');
    assert.equal(r.slippageBps, 50);
    assert.equal(r.computeUnitPriceMicroLamports, 100_000);
    assert.equal(r.transactionVersion, 0);
    const sell = req('sell', 'ETH');
    assert.deepEqual(sell.assetIn, { spot: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs' });
    assert.equal(sell.assetOut, 'quote');
    assert.throws(() => ownerSwapRequest({ owner: OWNER, traderAccount: TRADER, market: 'SOL', direction: 'buy', amountInAtoms: 0n, unitPriceMicroLamports: 1n }), RangeError);
    assert.throws(() => ownerSwapRequest({ owner: OWNER, traderAccount: TRADER, market: 'SOL', direction: 'buy', amountInAtoms: 2n ** 60n, unitPriceMicroLamports: 1n }), RangeError);
  });

  it('serves only POST /v1/ix/swap on the pinned host, with the bearer', async () => {
    assert.throws(() => swapTransport('https://evil.example', 't', { status: null, payload: null }), /pinned/);
    const { impl, calls } = respond([{ status: 200, body: { ok: true } }]);
    const capture = { status: null as number | null, payload: null as unknown };
    const t = swapTransport(PINNED_PHOENIX_API, 'secret-token', capture, impl);
    await assert.rejects(t.fetch('GET', SWAP_PATH), /route not allowed/);
    await assert.rejects(t.fetch('POST', '/v1/ix/withdraw', undefined, {}), /route not allowed/);
    await t.fetch('POST', SWAP_PATH, undefined, { a: 1 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, PINNED_PHOENIX_API + SWAP_PATH);
    assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, 'Bearer secret-token');
    assert.equal(calls[0]!.init.redirect, 'error');
    assert.equal(capture.status, 200);
    assert.deepEqual(capture.payload, { ok: true });
  });

  it('retries once after a forced refresh on 401, then reports the session missing', async () => {
    const s = session();
    const { impl, calls } = respond([{ status: 401, body: { error: 'x' } }]);
    await assert.rejects(fetchOwnerSwap(s, PINNED_PHOENIX_API, req(), impl), (e: unknown) => e instanceof AppError && e.code === 'phoenix_session_missing');
    assert.equal(calls.length, 2);
    assert.equal(s.readyCalls, 1);
    assert.deepEqual(s.tokens, ['tok0', 'tok1']);
  });

  it('maps a lost session, a transient failure and a refusal', async () => {
    const lost: SwapSession = { async withAccessToken() { throw new OwnerSessionNotActive('lost'); }, async ready() { return 'lost'; } };
    await assert.rejects(fetchOwnerSwap(lost, PINNED_PHOENIX_API, req(), respond([]).impl), (e: unknown) => e instanceof AppError && e.code === 'phoenix_session_missing');
    for (const status of [500, 503, 429]) {
      await assert.rejects(fetchOwnerSwap(session(), PINNED_PHOENIX_API, req(), respond([{ status, body: {} }]).impl),
        (e: unknown) => e instanceof AppError && e.code === 'venue_unavailable', String(status));
    }
    await assert.rejects(fetchOwnerSwap(session(), PINNED_PHOENIX_API, req(), respond([{ status: 403, body: {} }]).impl),
      (e: unknown) => e instanceof SwapRequestRefused && e.reason === 'phoenix_403');
    // A 200 without a transaction is refused; one with a transaction is passed on with the SDK's verdict recorded
    // (swap-check.ts judges it on the resolved message).
    await assert.rejects(fetchOwnerSwap(session(), PINNED_PHOENIX_API, req(), respond([{ status: 200, body: { nope: 1 } }]).impl),
      (e: unknown) => e instanceof SwapRequestRefused && e.reason === 'payload');
    const passed = await fetchOwnerSwap(session(), PINNED_PHOENIX_API, req(), respond([{ status: 200, body: { transaction: 'x' } }]).impl);
    assert.equal(passed.payload.transaction, 'x');
    assert.notEqual(passed.sdkOnOriginal, 'validated');
    const down = (async () => { throw new TypeError('network'); }) as typeof fetch;
    await assert.rejects(fetchOwnerSwap(session(), PINNED_PHOENIX_API, req(), down), (e: unknown) => e instanceof AppError && e.code === 'venue_unavailable');
  });
});
