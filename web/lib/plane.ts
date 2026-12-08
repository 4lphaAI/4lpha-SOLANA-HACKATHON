// Server-side client for the plane (docs/API.md).
// When PLANE_URL is not set: market/funding/candles come from live Phoenix (lib/livePlane.ts);
// strategy/backtest/agent/balances fall back to fixtures (web/fixtures/).
import type { ApiResponse, DraftRequest, DraftResult, Market, Strategy } from "./types";
import { fixtureGet, fixtureValidate } from "./fixturePlane";
import { liveCandles, liveFunding, liveMarkets } from "./livePlane";
import { liveUniverse } from "./copilot/markets";

export class PlaneError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

function base(): string | null {
  const url = process.env.PLANE_URL?.trim();
  return url ? url.replace(/\/$/, "") : null;
}

export function usingFixtures(): boolean {
  return base() === null;
}

export function planeBaseUrl(): string | null {
  return base();
}

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const root = base();
  if (!root) {
    if (method === "POST" && path === "/v1/drafts/validate") return fixtureValidate(body as DraftRequest) as T;
    // Live market data via Phoenix when no plane API is configured.
    if (method === "GET") {
      if (path === "/v1/markets") return (await liveMarkets()) as unknown as T;
      const fundingM = /^\/v1\/markets\/([^/]+)\/funding/.exec(path);
      if (fundingM) return (await liveFunding(fundingM[1]!)) as unknown as T;
      const candleM = /^\/v1\/markets\/([^/]+)\/candles\?interval=(1h|4h|1d)/.exec(path);
      if (candleM) return (await liveCandles(candleM[1]!, candleM[2] as "1h" | "4h" | "1d")) as unknown as T;
    }
    return fixtureGet<T>(path);
  }
  const res = await fetch(root + path, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  let json: ApiResponse<T>;
  try {
    json = (await res.json()) as ApiResponse<T>;
  } catch {
    throw new PlaneError("internal", "The 4lpha service returned an unreadable response.");
  }
  if (json.error) throw new PlaneError(json.error.code, json.error.message);
  if (!res.ok) throw new PlaneError("internal", "The 4lpha service is not available right now.");
  return json.data;
}

/** Contract: at most one active agent, plus stopped ones for history. Picks the active one, else the newest. */
export function ownerAgent(list: unknown): ({ agentId: string; state?: string } & Record<string, unknown>) | null {
  if (!Array.isArray(list)) return null;
  const agents = list.filter((x): x is { agentId: string; state?: string } & Record<string, unknown> => !!x && typeof (x as { agentId?: unknown }).agentId === "string");
  return agents.find((x) => x.state !== "stopped") ?? agents[0] ?? null;
}

export const plane = {
  /**
   * True when strategy, backtest and agent data are fixtures, not live.
   * Market prices and funding are always live from Phoenix.
   */
  get sample() {
    return usingFixtures();
  },
  /** Markets, funding and candles are live: from the plane, or from Phoenix when there is no plane. */
  liveMarkets: true,
  strategies: async () => (await call<Strategy[]>("GET", "/v1/strategies")).filter((s) => s.enabled),
  markets: () => call<Market[]>("GET", "/v1/markets"),
  funding: (symbol: string, source: string) =>
    call<unknown>("GET", `/v1/markets/${encodeURIComponent(symbol)}/funding?source=${encodeURIComponent(source)}&interval=1h`),
  balances: (owner: string) => call<unknown>("GET", `/v1/wallets/${encodeURIComponent(owner)}/balances`),
  candles: (symbol: string, interval: "1h" | "4h" | "1d" = "4h") =>
    call<unknown>("GET", `/v1/markets/${encodeURIComponent(symbol)}/candles?interval=${interval}&limit=${interval === "4h" ? 300 : 200}`),
  backtest: (strategyId: string) => call<unknown>("GET", `/v1/strategies/${encodeURIComponent(strategyId)}/backtest`),
  /** The owner's agents, newest first (docs/API.md `GET /v1/owners/:owner/agents`). */
  ownerAgents: (owner: string) => call<unknown[]>("GET", `/v1/owners/${encodeURIComponent(owner)}/agents`),
  /** The owner's active agent (or the newest one), or null when there is none. */
  agent: async (owner: string) => ownerAgent(await call<unknown[]>("GET", `/v1/owners/${encodeURIComponent(owner)}/agents`)),
  /** Activity of the owner's active agent (docs/API.md `GET /v1/agents/:agentId/activity`), or null. */
  activity: async (owner: string) => {
    const a = ownerAgent(await call<unknown[]>("GET", `/v1/owners/${encodeURIComponent(owner)}/agents`));
    return a ? call<unknown>("GET", `/v1/agents/${encodeURIComponent(a.agentId)}/activity`) : null;
  },
  validate: (draft: DraftRequest) => call<DraftResult>("POST", "/v1/drafts/validate", draft),
  /** Every active Phoenix market and the collateral registry, read live (the Trade screen's source). */
  universe: () => liveUniverse(),
};
