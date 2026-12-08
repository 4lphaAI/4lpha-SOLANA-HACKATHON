import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { createHyperliquidFundingReader, mapHyperliquidRows } from '../src/venue/hyperliquid/funding.ts';
import { VenueError } from '../src/venue/phoenix/types.ts';

const URL_BASE = 'https://hl.offline.test';
const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

describe('Hyperliquid funding reader', () => {
  it('maps rows to hourly fractions without exponents and skips junk', () => {
    const pts = mapHyperliquidRows([
      { coin: 'SOL', fundingRate: '0.0000125', premium: '0', time: 1_796_288_400_123 },
      { coin: 'SOL', fundingRate: '1.2e-7', time: 1_796_292_000_000 },
      { coin: 'SOL', fundingRate: 'abc', time: 1 },
      null,
    ]);
    assert.deepEqual(pts, [
      { t: 1_796_288_400, rate1h: '0.0000125' },
      { t: 1_796_292_000, rate1h: '0.00000012' },
    ]);
  });

  it('pages by time until a short page', async () => {
    const bodies: Array<{ startTime: number }> = [];
    const start = 472_222 * 3_600_000; // on the hour
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body)) as { startTime: number; type: string; coin: string };
      assert.equal(req.type, 'fundingHistory');
      bodies.push(req);
      const count = bodies.length === 1 ? 500 : 10;
      const first = Math.ceil(req.startTime / 3_600_000) * 3_600_000; // real rows sit on the hour
      const rows = Array.from({ length: count }, (_, i) => ({ coin: req.coin, fundingRate: "0.00001", time: first + i * 3_600_000 }));
      return new Response(JSON.stringify(rows));
    }) as typeof fetch;
    const pts = await createHyperliquidFundingReader(URL_BASE).fundingHistory('SOL', start, start + 600 * 3_600_000);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1]?.startTime, start + 499 * 3_600_000 + 1);
    assert.equal(pts.length, 510);
  });

  it('wraps failures in VenueError', async () => {
    globalThis.fetch = (async () => new Response('nope', { status: 429 })) as typeof fetch;
    await assert.rejects(createHyperliquidFundingReader(URL_BASE).fundingHistory('SOL', 0, 3_600_000), VenueError);
  });
});
