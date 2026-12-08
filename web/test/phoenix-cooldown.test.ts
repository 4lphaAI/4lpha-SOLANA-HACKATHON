import { afterEach, describe, expect, it, vi } from "vitest";
import { phoenixCandles } from "../lib/market/phoenix";
import { clearMarketCache } from "../lib/market/cache";
import { resetPhoenixCooldown } from "../lib/market/phoenix-cooldown";

const bars = { bars: [{ time: 3600000, markOpen: 8, markHigh: 9, markLow: 7, markClose: 8.5, volume: 1 }] };

afterEach(() => {
  clearMarketCache();
  resetPhoenixCooldown();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Phoenix 429 handling", () => {
  it("serves the last good bars across a minute boundary and waits out Retry-After", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-07T00:00:10Z"));
    let limited = false;
    const fn = vi.fn(async () => limited
      ? new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "retry-after": "2" } })
      : new Response(JSON.stringify(bars), { status: 200 }));
    vi.stubGlobal("fetch", fn);

    const good = await phoenixCandles("SOL", "1m");
    expect(good).toHaveLength(1);
    limited = true;
    // Next minute: the request window moves, the last good bars are still served on a 429.
    vi.setSystemTime(new Date("2026-12-07T00:01:05Z"));
    expect(await phoenixCandles("SOL", "1m")).toEqual(good);
    const calls = fn.mock.calls.length;
    // Inside Retry-After: no call to Phoenix.
    vi.setSystemTime(new Date("2026-12-07T00:01:06Z"));
    expect(await phoenixCandles("SOL", "1m")).toEqual(good);
    expect(fn.mock.calls.length).toBe(calls);
    // After the wait, Phoenix is asked again.
    limited = false;
    vi.setSystemTime(new Date("2026-12-07T00:01:20Z"));
    await phoenixCandles("SOL", "1m");
    expect(fn.mock.calls.length).toBe(calls + 1);
  });
});
