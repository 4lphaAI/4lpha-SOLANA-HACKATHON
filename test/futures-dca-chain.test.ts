import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeConditionalOrderCollection, decodeTrader } from '@ellipsis-labs/rise';
import { dcaConditionals } from '../src/venue/phoenix/dca-chain.ts';
import stopFixture from './fixtures/phoenix/chain-trader-active-stop.json' with { type: 'json' };

// Public mainnet bytes of the G3 burner (2026-12-04): a short of 1 lot with a 100 % position stop that buys back,
// greater trigger 8358, execution 8442.
const accounts: Record<string, string> = stopFixture.accounts;
const condBytes = Buffer.from(accounts[stopFixture.conditionalOrdersAddress]!, 'base64');
const trader = decodeTrader(Buffer.from(accounts[stopFixture.traderAddress]!, 'base64'));
const occupied = [...trader.occupiedConditionalOrderIndices];

test('reads the outer order and both legs of a real position stop', () => {
  const read = dcaConditionals(stopFixture.traderAddress, occupied, condBytes, 0);
  assert.equal(read.accountExists, true);
  assert.equal(read.occupied, occupied.length);
  assert.ok(read.capacity >= read.occupied);
  assert.equal(read.inMarket.length, 1);
  const c = read.inMarket[0]!;
  assert.equal(c.active, true);
  assert.equal(c.unattached, true);
  assert.equal(c.usePercent, true);
  assert.equal(c.percent, 100);
  assert.equal(c.greater.active, true);
  assert.equal(c.greater.kind, 'ioc');
  assert.equal(c.greater.tradeSide, 'buy');
  assert.equal(c.greater.direction, 'greater');
  assert.equal(c.greater.triggerTicks, BigInt(stopFixture.sentTriggerTicks));
  assert.equal(c.greater.executionTicks, BigInt(stopFixture.sentExecutionTicks));
  // The stop had one leg: the less leg is present in the account but inert.
  assert.equal(c.less.active, false);
  const raw = decodeConditionalOrderCollection(condBytes).orders[c.index]!;
  assert.equal(c.sequenceNumber, BigInt(raw.sequenceNumber));
  assert.equal(c.greater.positionSequenceNumber, raw.greaterTriggerOrder.positionSequenceNumber);
});

test('another market is left out; a missing account is an explicit state, not an empty success', () => {
  assert.equal(dcaConditionals(stopFixture.traderAddress, occupied, condBytes, 7).inMarket.length, 0);
  assert.deepEqual(dcaConditionals(stopFixture.traderAddress, [], null, 0), { accountExists: false, capacity: 0, occupied: 0, inMarket: [] });
  assert.throws(() => dcaConditionals(stopFixture.traderAddress, [1], null, 0), /inconsistent/);
});

test('a foreign collection or disagreeing index lists fail the read', () => {
  assert.throws(() => dcaConditionals('11111111111111111111111111111111', occupied, condBytes, 0), /foreign/);
  assert.throws(() => dcaConditionals(stopFixture.traderAddress, [...occupied, 9], condBytes, 0), /inconsistent/);
  assert.throws(() => dcaConditionals(stopFixture.traderAddress, [], condBytes, 0), /inconsistent/);
});
