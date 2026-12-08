import assert from 'node:assert/strict';
import { it } from 'node:test';
import { getPhoenixProgramAddress, getPlaceMarketOrderDecoder, getPlacePostOnlyOrderDecoder, OrderFlags, Side } from '@ellipsis-labs/rise';
import { assertHistoryBaseline, fillExpectation, gateSpacing, measureHistory, probeOrders, probeOutcome, recoverG9 } from '../scripts/lib/g9-grid.ts';
import { createAgentBuilders } from '../src/venue/phoenix/agent-builders.ts';
import type { ObservedFill } from '../src/strategies/grid/io.ts';
import { installPhoenixReplay, newKey, phoenixClient } from './helpers/agent.ts';

for (const scenario of ['confirmed', 'pending first placement', 'pending after placement', 'cleanup fails', 'dry', 'before placement', 'previous run'] as const) {
  it('G9 failure recovery: ' + scenario, async () => {
    const calls: string[] = [];
    const messages: string[] = [];
    const placed = ['confirmed', 'pending after placement', 'cleanup fails', 'dry'].some(s => s === scenario);
    const sends = placed ? [{ label: 'place', status: 'confirmed' }] : [];
    await recoverG9({ live: scenario !== 'dry', sends, pending: scenario.startsWith('pending'), savedOrders: scenario === 'previous run' }, async () => {
      calls.push('flatten');
      if (scenario === 'cleanup fails') throw new Error('residual');
    }, async () => { calls.push('exposure'); return 'Orders [41], position -1 lot, stops [2]'; }, message => messages.push(message));
    if (scenario === 'confirmed') {
      assert.deepEqual(calls, ['flatten']);
      assert.match(messages.join(' '), /cleanup confirmed/);
    } else if (scenario === 'dry' || scenario === 'before placement') {
      assert.deepEqual(calls, []);
      assert.deepEqual(messages, []);
    } else {
      assert.deepEqual(calls, scenario === 'cleanup fails' ? ['flatten', 'exposure'] : ['exposure']);
      assert.deepEqual(messages.slice(-2), ['Orders [41], position -1 lot, stops [2]', 'npm run gate:g9 -- --cleanup --live']);
    }
  });
}

it('G9 records both owner paths and both raw first pages with the sent params and original field tokens', async () => {
  const urls: string[] = [];
  const fields = '"baseLotsDelta":"1","baseLotsBefore":0,"baseLotsAfter":1,"virtualQuoteLotsDelta":"-15","price":"15.00",' +
    '"placedOrder":{"clientOrderId":"99","orderSequenceNumber":18446744073709551615}';
  const raw = '{"data":[{"userId":3,"traderId":4,"traderPdaIndex":0,"subaccountIndex":0,"traderSubaccountIndex":0,' + fields + '}],"hasMore":false}';
  const result = await measureHistory('owner', 'pda', async sample => sample.traderId === 4 ? 'fixture-signature' : null, async input => {
    const url = new URL(String(input));
    urls.push(url.href);
    const hit = /pda\/trades_v2|owner\/orders_v2/.test(url.pathname);
    return new Response(hit ? raw : '{"data":[],"hasMore":false}');
  });
  assert.deepEqual(result.selected, { trades_v2: 'pda', orders_v2: 'owner' });
  assert.equal(urls.length, 4);
  assert.equal(new Set(urls).size, 4);
  for (const [i, p] of result.pages.entries()) {
    assert.equal(p.url, urls[i]);
    assert.deepEqual(Object.fromEntries(new URL(p.url).searchParams), { limit: '1000', trader_pda_index: '0', subaccount_index: '0' });
    assert.deepEqual(p.params, Object.fromEntries(new URL(p.url).searchParams));
    if (p.ownerRows === 0) { assert.equal(p.raw, '{"data":[],"hasMore":false}'); continue; }
    assert.equal(p.ownerSampleSignature, 'fixture-signature');
    assert.equal(p.raw, raw);
    assert.deepEqual(p.fields.map(f => [f.field, f.type, f.token]), [
      ['baseLotsDelta', 'string', '"1"'], ['baseLotsBefore', 'number', '0'], ['baseLotsAfter', 'number', '1'],
      ['virtualQuoteLotsDelta', 'string', '"-15"'], ['price', 'string', '"15.00"'], ['clientOrderId', 'string', '"99"'],
      ['orderSequenceNumber', 'number', '18446744073709551615'],
    ]);
  }
});

it('G9 refuses to use rows without an owner-linked historical transaction', async () => {
  const result = await measureHistory('owner', 'pda', async () => null, async () => Response.json({ data: [
    { traderId: 7, traderPdaIndex: 0, traderSubaccountIndex: 0, subaccountIndex: 0 }], hasMore: false }));
  assert.deepEqual(result.selected, {});
  assert.ok(result.pages.every(p => p.mainAccountRows === 1 && p.ownerRows === 0));
});

it('G9 baseline requires complete owner trades strictly before the start slot', () => {
  const first: ObservedFill = { fillId: 'g3', symbol: 'SOL', tradeType: 'trade', side: 'sell', orderSeq: null, lots: 1n,
    baseLotsAfter: -1n, priceTicks: 100n, slot: 10n };
  const prior = [first, { ...first, fillId: 'g3b', slot: 20n }];
  assert.doesNotThrow(() => assertHistoryBaseline(true, prior, 30n, 'SOL'));
  assert.throws(() => assertHistoryBaseline(false, prior, 30n, 'SOL'));
  for (const rows of [[], [first], [first, first], prior.map(f => ({ ...f, symbol: 'BTC' })),
    [...prior, { ...first, slot: 30n }], [...prior, { ...first, slot: 31n }]]) {
    assert.throws(() => assertHistoryBaseline(true, rows, 30n, 'SOL'));
  }
});

it('G9 uses the nearest tick spacing satisfying both touch margins and discloses the unmeasured fill probability', () => {
  assert.equal(gateSpacing(1000n), 4n);
  assert.equal(gateSpacing(10000n), 8n);
  assert.equal(gateSpacing(9900n), 7n);
  assert.match(fillExpectation, /90 seconds.*unmeasured.*low/);
});

it('G9 pre-send probes build one crossing post-only bid and one unfillable reduce-only all-or-none IOC', async () => {
  const replay = installPhoenixReplay();
  try {
    const builders = createAgentBuilders(phoenixClient());
    const parties = { owner: (await newKey()).address, agent: (await newKey()).address, symbol: 'SOL' as const };
    await builders.market('SOL');
    const names: string[] = [];
    await probeOrders(builders, parties, { slot: 0, side: 'sell', priceTicks: 95n, lots: 3n, clientOrderId: 12n, lastValidSlot: 3000n },
      101n, 99n, (lots, ticks) => assert.deepEqual([lots, ticks], [1n, 103n]), async (name, ixs) => {
        names.push(name);
        if (name === 'crossingPostOnly') {
          assert.equal(ixs.length, 1);
          const p = getPlacePostOnlyOrderDecoder().decode(ixs[0]!.data!);
          assert.deepEqual([p.side, p.priceInTicks, p.numBaseLots, p.slide], [Side.Bid, 101n, 1n, false]);
        } else {
          assert.equal(ixs.length, 2);
          const setup = getPlaceMarketOrderDecoder().decode(ixs[0]!.data!);
          assert.deepEqual([setup.side, setup.numBaseLots, setup.minBaseLotsToFill, setup.priceInTicks, setup.orderFlags], [Side.Bid, 1n, 1n, 103n, OrderFlags.None]);
          const p = getPlaceMarketOrderDecoder().decode(ixs[1]!.data!);
          assert.deepEqual([p.side, p.priceInTicks, p.numBaseLots, p.minBaseLotsToFill, p.orderFlags], [Side.Ask, 102n, 1n, 1n, OrderFlags.ReduceOnly]);
        }
      });
    assert.deepEqual(names, ['crossingPostOnly', 'unfillableReduceIoc']);
    assert.equal(probeOutcome(false, getPhoenixProgramAddress(), 1, 1), 'Phoenix failed transaction');
    assert.equal(probeOutcome(false, getPhoenixProgramAddress(), 0, 1), 'inconclusive');
    assert.equal(probeOutcome(false, null, null, 0), 'inconclusive');
    assert.equal(probeOutcome(true, null, null, 0, 0), 'transaction succeeded; order dropped');
    assert.equal(probeOutcome(true, null, null, 0, 1), 'order rested; touch may have moved');
  } finally { replay.restore(); }
});

