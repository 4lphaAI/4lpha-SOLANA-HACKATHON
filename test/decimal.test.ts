import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatScaled, numberToDecimal, numberToPlain, parseScaled, parseUInt, ratioToDecimal, shiftDecimal, usdcForText } from '../src/lib/decimal.ts';

describe('decimal helpers', () => {
  it('parseUInt accepts digits only', () => {
    assert.equal(parseUInt('100000000'), 100_000_000n);
    assert.equal(parseUInt('0'), 0n);
    for (const bad of ['', '1e8', '-5', '10.5', ' 1', '0x10', '1'.repeat(31)]) assert.equal(parseUInt(bad), null, bad);
    assert.equal(parseUInt(100), null);
    assert.equal(parseUInt(undefined), null);
  });

  it('formatScaled and parseScaled round-trip', () => {
    assert.equal(formatScaled(79_692_000n, 6), '79.692');
    assert.equal(formatScaled(120n, 2), '1.2');
    assert.equal(formatScaled(-5n, 3), '-0.005');
    assert.equal(formatScaled(0n, 6), '0');
    assert.equal(parseScaled('66.41', 6), 66_410_000n);
    assert.equal(parseScaled('66.4123456789', 6), 66_412_345n);
    assert.equal(parseScaled('-1.5', 2), -150n);
    assert.equal(parseScaled('1e3', 2), null);
  });

  it('shiftDecimal divides percent strings exactly', () => {
    assert.equal(shiftDecimal('0.001268', -2), '0.00001268');
    assert.equal(shiftDecimal('-0.002979', -2), '-0.00002979');
    assert.equal(shiftDecimal('0.000000', -2), '0');
    assert.equal(shiftDecimal('10.99', -2), '0.1099');
    assert.equal(shiftDecimal('12', 3), '12000');
  });

  it('numberToDecimal never uses exponent notation', () => {
    assert.equal(numberToDecimal(5.6467399488e-7, 14), '0.00000056467399');
    assert.equal(numberToDecimal(-0, 4), '0');
    assert.equal(numberToDecimal(71.06, 8), '71.06');
    assert.doesNotMatch(numberToDecimal(1e-12, 14), /e/i);
    assert.throws(() => numberToDecimal(Number.NaN, 2));
  });

  it('numberToPlain expands exponent notation exactly, with no float noise', () => {
    assert.equal(numberToPlain(5.6467399488e-7), '0.00000056467399488');
    assert.equal(numberToPlain(1.5e21), '1500000000000000000000');
    assert.equal(numberToPlain(64.94), '64.94');
    assert.equal(numberToPlain(-0), '0');
    assert.equal(numberToPlain(-1.2e-8), '-0.000000012');
  });

  it('ratioToDecimal rounds half away from zero', () => {
    assert.equal(ratioToDecimal(3000n, 7000n, 2), '0.43');
    assert.equal(ratioToDecimal(2000n, 8000n, 2), '0.25');
    assert.equal(ratioToDecimal(1200n, 8800n, 2), '0.14');
    assert.equal(ratioToDecimal(1n, 8n, 2), '0.13');
    assert.equal(ratioToDecimal(-1n, 8n, 2), '-0.13');
    assert.equal(usdcForText(20_310_000n), '20.31');
  });
});
