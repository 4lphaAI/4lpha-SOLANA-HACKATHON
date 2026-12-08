// The owner-signed swap builder end to end, offline: Phoenix and the plane RPC are replaced by the G5 captures of
// 2026-12-06 (test/fixtures/phoenix/swap/), so the request, the lookup tables, the chain mark, the simulation and
// every check run on real bytes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { SwapRefusal } from '../src/chain/deploy/swap-ops.ts';
import { AppError } from '../src/http/envelope.ts';
import type { Market } from '../src/domain/markets.ts';
import { createOwnerSwapBuilder, OWNER_SWAP_READY } from '../src/venue/phoenix/owner-ops/swap-builder.ts';
import type { SwapRpc } from '../src/venue/phoenix/owner-ops/swap-rpc.ts';
import type { SwapEffects } from '../src/venue/phoenix/owner-ops/swap-check.ts';
import { PINNED_PHOENIX_API } from '../src/venue/phoenix/owner-session/key.ts';

const DIR = new URL('./fixtures/phoenix/swap/', import.meta.url);
const load = (name: string) => JSON.parse(readFileSync(new URL(name, DIR), 'utf8'));

function harness(file: string, over: { status?: number; effects?: (e: SwapEffects) => SwapEffects; rpcDown?: boolean } = {}) {
  const f = load(file);
  const m = f.chainMarkAtCapture;
  const requests: unknown[] = [];
  const rpc: SwapRpc = {
    async lookupTables(addresses) {
      if (over.rpcDown) throw new Error('rpc down');
      return Object.fromEntries(addresses.map((a) => [a, f.lookupTables.addresses[a]]));
    },
    async chainMark() { return { ticks: BigInt(m.ticks), markSlot: BigInt(m.markSlot), readSlot: BigInt(m.contextSlot), tickSize: BigInt(m.tickSize), baseLotDecimals: m.baseLotDecimals }; },
    async simulateEffects() {
      const e: SwapEffects = { ok: f.simulation.ok, replacedBlockhash: f.simulation.replacedBlockhash, accounts: f.simulation.accounts };
      return over.effects ? over.effects(e) : e;
    },
  };
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(f.payload), { status: over.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const builder = createOwnerSwapBuilder({
    session: { async withAccessToken(_o, fn) { return fn('token'); }, async ready() { return 'active'; } },
    apiUrl: PINNED_PHOENIX_API, rpc, apiMark: async () => String(f.markUsdAtCapture), unitPriceMicroLamports: 100_000n, log: () => {}, fetchImpl,
  });
  const run = () => builder.build({ owner: f.owner, market: f.market as Market, direction: f.leg === 'usdc-to-spot' ? 'buy' : 'sell', amountInAtoms: BigInt(f.request.amountAtoms) });
  return { f, builder, run, requests };
}

describe('owner swap builder (real captures)', () => {
  it('builds and checks the SOL buy: the owner signs Phoenix\'s exact message; the receipt is the trader\'s lamports', async () => {
    const h = harness('sol-usdc-to-spot-owner-signs.json');
    const b = await h.run();
    assert.equal(b.receiptKind, 'lamports');
    assert.equal(b.receiptAccount, h.f.traderAddress);
    assert.equal(Buffer.from(b.messageBytes).toString('base64'), Buffer.from(Buffer.from(h.f.payload.transaction, 'base64').subarray(65)).toString('base64'));
    assert.deepEqual(Object.keys(b.lookupTables).sort(), Object.keys(h.f.lookupTables.addresses).sort());
    const sent = h.requests[0] as Record<string, unknown>;
    assert.equal(sent.authority, h.f.owner);
    assert.equal(sent.positionAuthority, h.f.owner);
    assert.equal(sent.feePayer, h.f.owner);
    assert.equal(sent.slippageBps, 50);
  });

  it('builds and checks the ETH buy (an SPL market the SDK alone would refuse); the receipt is the custody account', async () => {
    const b = await harness('diagnostic/eth-usdc-to-spot-owner-signs.json').run();
    assert.equal(b.receiptKind, 'token');
    assert.ok(b.minOutAtoms > 0n);
  });

  it('a failed check is a refusal; a read failure or a Phoenix outage is transient', async () => {
    const tampered = harness('sol-usdc-to-spot-owner-signs.json', { effects: (e) => ({ ...e, ok: false }) });
    await assert.rejects(tampered.run(), (e: unknown) => e instanceof SwapRefusal && e.reason === 'effects');
    await assert.rejects(harness('sol-usdc-to-spot-owner-signs.json', { rpcDown: true }).run(), (e: unknown) => e instanceof AppError && e.code === 'venue_unavailable');
    await assert.rejects(harness('sol-usdc-to-spot-owner-signs.json', { status: 503 }).run(), (e: unknown) => e instanceof AppError && e.code === 'venue_unavailable');
    await assert.rejects(harness('sol-usdc-to-spot-owner-signs.json', { status: 403 }).run(), (e: unknown) => e instanceof SwapRefusal && e.reason === 'phoenix_403');
  });

  it('every market with passing captures is ready', () => {
    for (const m of ['SOL', 'BTC', 'ETH', 'HYPE'] as const) assert.ok(OWNER_SWAP_READY.has(m));
  });
});
