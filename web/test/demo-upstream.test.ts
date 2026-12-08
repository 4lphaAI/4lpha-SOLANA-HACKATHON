// Demo Mode's door to the plane: with DEMO_PLANE_URL set, the strategy catalog, its backtests and draft validation come
// from the read-only demo plane (no live agent ceiling); everything else, and any answer the demo plane cannot give,
// stays on the live plane (docs/specs/demo-mode.md, "Amounts").
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDemoDeps } from "../lib/demo/deps";
import { upstream } from "../lib/demo/upstream";

const LIVE = "http://127.0.0.1:4318";
const DEMO = "http://127.0.0.1:4320";
let calls: string[] = [];
let demoDown = false;

beforeEach(() => {
  setDemoDeps(null);
  calls = [];
  demoDown = false;
  vi.stubEnv("PLANE_URL", LIVE);
  vi.stubEnv("DEMO_PLANE_URL", DEMO);
  vi.stubGlobal("fetch", vi.fn(async (url: URL, init: RequestInit) => {
    calls.push(String(url));
    expect(init.credentials).toBe("omit");
    if (demoDown && String(url).startsWith(DEMO)) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ data: { from: String(url).startsWith(DEMO) ? "demo" : "live" } }), { status: 200 });
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const from = async (method: "GET" | "POST", path: string) => JSON.parse((await upstream(method, path, method === "POST" ? "{}" : undefined)).body).data.from;

describe("demo upstream", () => {
  it("sends the catalog, backtests and validation to the demo plane", async () => {
    expect(await from("GET", "strategies")).toBe("demo");
    expect(await from("GET", "strategies/grid/backtest")).toBe("demo");
    expect(await from("POST", "drafts/validate")).toBe("demo");
    expect(calls).toEqual([DEMO + "/v1/strategies", DEMO + "/v1/strategies/grid/backtest", DEMO + "/v1/drafts/validate"]);
  });

  it("keeps market reads and the Marketplace's running list on the live plane", async () => {
    expect(await from("GET", "marketplace/running")).toBe("live");
    expect(await from("GET", "markets")).toBe("live");
    expect(await from("POST", "markets/order-estimate")).toBe("live");
  });

  it("falls back to the live plane when the demo plane cannot be reached", async () => {
    demoDown = true;
    expect(await from("POST", "drafts/validate")).toBe("live");
    expect(calls).toEqual([DEMO + "/v1/drafts/validate", LIVE + "/v1/drafts/validate"]);
  });

  it("uses the live plane only when DEMO_PLANE_URL is unset or not an http URL", async () => {
    vi.stubEnv("DEMO_PLANE_URL", "");
    expect(await from("GET", "strategies")).toBe("live");
    vi.stubEnv("DEMO_PLANE_URL", "file:///etc/passwd");
    expect(await from("GET", "strategies")).toBe("live");
  });

  it("still refuses any path outside the allowlist, demo plane or not", async () => {
    const r = await upstream("POST", "deploy/prepare", "{}");
    expect(r.status).toBe(404);
    expect(calls).toEqual([]);
  });
});
