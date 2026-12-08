import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { address, getAddressEncoder } from '@solana/kit';
import {
  deriveTraderAddresses,
  flight,
  getPhoenixProgramAddress,
  type Authority,
  type ExchangeMarketConfig,
} from '@ellipsis-labs/rise';
import { createManualVenue } from '../src/venue/phoenix/manual.ts';
import { createDisplayEstimates } from '../src/venue/phoenix/display-estimates.ts';
import { installReplay, FIXTURE_API_URL, recordedBody } from './helpers/replay.ts';

test('real venue preview and build use the owner snapshot, tier, order book, projected margin, builder and simulation', async () => {
  const owner = address('7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU') as Authority;
  const builder = address('ESpvQ1JEN7VtgYMdsqVLkX5WSCEqcNs8iW2DNVpiNgNT') as Authority;
  const builderPda = await flight.getFlightBuilderStateAddress(builder);
  const trader = await deriveTraderAddresses(owner, 0, 0).traderAccount();
  const traderData = Buffer.alloc(240),
    builderData = Buffer.alloc(216);
  createHash('sha256').update('account:trader').digest().copy(traderData, 0, 0, 8);
  createHash('sha256').update('account:builder_state').digest().copy(builderData, 0, 0, 8);
  const addr = getAddressEncoder();
  traderData.set(addr.encode(trader), 24);
  traderData.set(addr.encode(owner), 56);
  traderData.set(addr.encode(owner), 120);
  builderData.set(addr.encode(builder), 8);
  builderData.writeBigUInt64LE(1n, 72);
  const markets = recordedBody('/v1/view/exchange/markets') as ExchangeMarketConfig[];
  const stats = (
    recordedBody('/v1/markets/stats/latest') as {
      markets: { symbol: string; mark_price: number; timestamp_ms: string }[];
    }
  ).markets.find((x) => x.symbol === 'SOL')!;
  const book = recordedBody('/v1/view/orderbook/SOL') as { slot: number };
  const base = recordedBody('/v1/trader/state/') as { snapshot: object };
  const rpc = 'https://manual-rpc.invalid';
  let clock = Number(stats.timestamp_ms);
  let limited = false;
  const replay = installReplay((url, init) => {
    if (limited && url.origin !== rpc)
      return Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '0' } });
    if (url.origin === rpc) {
      const r = JSON.parse(String(init?.body));
      let result: unknown;
      if (r.method === 'getSlot') result = book.slot;
      else if (r.method === 'getLatestBlockhash')
        result = {
          context: { slot: book.slot },
          value: { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 123 },
        };
      else if (r.method === 'simulateTransaction')
        result = { context: { slot: book.slot }, value: { err: null, unitsConsumed: 110000, logs: [] } };
      else {
        assert.equal(r.method, 'getAccountInfo');
        const raw = r.params[0] === builderPda ? builderData : r.params[0] === trader ? traderData : null;
        result = {
          context: { slot: book.slot },
          value: raw
            ? {
                owner: r.params[0] === builderPda ? flight.FLIGHT_PROGRAM_ADDRESS : getPhoenixProgramAddress(),
                lamports: 10000,
                executable: false,
                space: raw.length,
                rentEpoch: 0,
                data: [raw.toString('base64'), 'base64'],
              }
            : null,
        };
      }
      return Response.json({ jsonrpc: '2.0', id: r.id, result });
    }
    if (url.pathname === '/v1/view/exchange/market/SOL')
      return Response.json(markets.find((m) => m.symbol === 'SOL'));
    if (url.pathname === '/v1/market/SOL/stats/latest') return Response.json(stats);
    if (url.pathname.startsWith('/v1/trader/state/'))
      return Response.json({
        authority: owner,
        traderPdaIndex: 0,
        slot: book.slot,
        slotIndex: 0,
        snapshot: {
          ...base.snapshot,
          subaccounts: [
            {
              subaccountIndex: 0,
              sequence: 1,
              collateral: '20000000',
              spotCollaterals: [],
              orders: [],
              positions: [],
              triggers: [],
            },
          ],
        },
      });
    return undefined;
  });
  try {
    const venue = createManualVenue(rpc, FIXTURE_API_URL, builder, () => clock);
    const draft = {
      action: 'order',
      symbol: 'SOL',
      side: 'buy',
      type: 'market',
      margin: '10',
      leverage: 2,
      slippageBps: 100,
      stopLoss: '60',
    };
    const q = await venue.preview(owner, draft);
    // During a Phoenix 429 a review reuses its last good reads for a short while, then refuses.
    limited = true;
    clock += 3000;
    assert.deepEqual((await venue.preview(owner, draft)).ticket, q.ticket);
    clock += 31000;
    await assert.rejects(venue.preview(owner, draft));
    limited = false;
    clock -= 34000;
    const publicView = await venue.estimate(draft);
    const paired = createDisplayEstimates(rpc, FIXTURE_API_URL, () => clock);
    await Promise.all([paired({symbol:'SOL'}, owner), paired({symbol:'SOL'}, owner)]);
    const reads = replay.requests.length;
    const crossPair = await paired(draft, owner);
    const budgetPair = await paired(draft, null);
    const changed = await paired({...draft,leverage:3},owner);
    const smaller = await paired({...draft,margin:'5'},owner);
    assert.equal(replay.requests.length,reads,'new drafts should only recompute over the warm snapshots');
    assert.equal(crossPair.sides?.length,2);
    assert.equal(crossPair.sides?.[0]?.scope,'account');
    for (const key of ['fillPrice','feeMicro','notionalMicro','liquidationPrice'] as const) {
      assert.equal(crossPair.sides?.[0]?.estimate?.[key],q[key],key);
      assert.equal(budgetPair.sides?.[0]?.estimate?.[key],publicView[key],key);
    }
    assert.ok(Number(changed.sides?.[0]?.estimate?.ticket.size)>Number(q.ticket.size));
    assert.ok(Number(smaller.sides?.[1]?.estimate?.ticket.size)<Number(crossPair.sides?.[1]?.estimate?.ticket.size));
    assert.ok(!JSON.stringify(crossPair).includes('"proof"'));
    assert.equal(publicView.ticket.size, q.ticket.size);
    assert.equal(publicView.notionalMicro, q.notionalMicro);
    assert.equal(publicView.feeMicro, q.feeMicro);
    assert.ok(publicView.feeRateBps > 0);
    assert.ok(Number(publicView.liquidationPrice)>0);
    assert.ok(!('proof' in publicView));
    await assert.rejects(venue.estimate({...draft,action:'close'}));
    assert.ok(Number(q.fillPrice) > 0);
    assert.ok(Number(q.ticket.size) > 0);
    assert.equal(q.ticket.stopLoss, '60');
    const built = await venue.build(owner, q.ticket);
    assert.ok(built.fm.messageBytes.length > 100);
    assert.equal(built.fm.lastValidBlockHeight, 123n);
    const deposit=await venue.buildDeposit(owner,1000001n);
    assert.ok(deposit.messageBytes.length>100);
    assert.equal(deposit.lastValidBlockHeight,123n);
    builderData.writeBigUInt64LE(1n, 80);
    await assert.rejects(venue.preview(owner, draft), /builder fee/);
    builderData.writeBigUInt64LE(0n, 80);
    clock += 61000;
    await assert.rejects(paired(draft,owner),'expired snapshots may not produce a price');
    await assert.rejects(venue.preview(owner, draft), /stale/);
    traderData.set(addr.encode(builder), 120);
    // Review reads may be up to 2.5 s old; the submission gate reads the account fresh (manual-orders tests).
    clock += 3000;
    await assert.rejects(venue.preview(owner, draft), /delegated/);
  } finally {
    replay.restore();
  }
});
