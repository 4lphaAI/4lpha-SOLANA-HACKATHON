import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exactDecimal, exactLots, exactMicro, exactTicks, nearestWithin } from '../src/venue/phoenix/dca-parse.ts';

// SOL on Phoenix: tickSize 100, baseLotsDecimals 2, so one tick is 100 x 10^2 = 10,000 micro-USDC ($0.01).
const SOL_TICK_MICRO = 10_000n;

test('exact decimals keep every digit, signs and exponents included', () => {
  assert.deepEqual(exactDecimal('67.14999999999999'), { num: 6714999999999999n, den: 10n ** 14n });
  assert.deepEqual(exactDecimal('-0.01'), { num: -1n, den: 100n });
  assert.deepEqual(exactDecimal('5.6e-7'), { num: 56n, den: 10n ** 8n });
  assert.deepEqual(exactDecimal('12e3'), { num: 12000n, den: 1n });
  for (const bad of ['', '1.', '.5', '1,5', 'NaN', '1e', '--1', ' ', 'Infinity']) assert.throws(() => exactDecimal(bad), RangeError, bad);
  assert.throws(() => exactDecimal(67.15), RangeError);
  assert.throws(() => exactDecimal(null), RangeError);
});

test('float-rendered prices recover their tick exactly (gate G9 shapes)', () => {
  assert.equal(exactTicks('67.14999999999999', SOL_TICK_MICRO), 6715n);
  assert.equal(exactTicks('67.15', SOL_TICK_MICRO), 6715n);
  assert.equal(exactTicks('67.15000000000001', SOL_TICK_MICRO), 6715n);
  assert.equal(exactTicks('0.01', SOL_TICK_MICRO), 1n);
});

test('a price off the tick, or ambiguous, is refused rather than rounded', () => {
  assert.throws(() => exactTicks('67.155', SOL_TICK_MICRO), RangeError); // half a tick
  assert.throws(() => exactTicks('67.1501', SOL_TICK_MICRO), RangeError); // 0.01 tick off
  assert.throws(() => exactTicks('67.150001', SOL_TICK_MICRO), RangeError); // 1e-4 tick off: beyond 1e-6
});

test('lots: whole-token decimals map to base lots within 1e-9 lot', () => {
  assert.equal(exactLots('0.5700000000000001', 2), 57n);
  assert.equal(exactLots('-0.01', 2), -1n);
  assert.equal(exactLots('0.57', 2), 57n);
  assert.throws(() => exactLots('0.575', 2), RangeError);
  assert.throws(() => exactLots('0.57', -1), RangeError);
});

test('USD amounts map to micro-USDC within 1e-3 micro', () => {
  assert.equal(exactMicro('1.234567'), 1_234_567n);
  assert.equal(exactMicro('-0.6688'), -668_800n);
  assert.equal(exactMicro('0.0000010000000001'), 1n);
  assert.throws(() => exactMicro('0.0000015'), RangeError);
});

test('nearestWithin checks both neighbours for negative values', () => {
  assert.equal(nearestWithin('-2.0000000001', 1n, 1n, 1_000n), -2n);
  assert.equal(nearestWithin('-1.9999999999', 1n, 1n, 1_000n), -2n);
  assert.throws(() => nearestWithin('1', 0n, 1n, 1n), RangeError);
});
