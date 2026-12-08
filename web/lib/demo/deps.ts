// The demo backend's outside reads in one place, so the offline tests replace them (test/demo-flows.test.ts):
// live quotes, Phoenix funding history and candles, and the live plane's public reads.
import { phoenixCandles, phoenixFunding } from "../market/phoenix";
import type { Bar } from "../market/types";
import type { Symbol } from "./exchange";
import { phoenixReader, type MarketReader } from "./market";

export interface DemoDeps {
  reader: MarketReader;
  funding(symbol: Symbol, nowMs: number): Promise<{ points: readonly { time: number; aprPct: number }[] }>;
  candles4h(symbol: Symbol): Promise<readonly Bar[]>;
  /** null: use lib/demo/upstream.ts (the live plane). */
  upstream: null | ((method: "GET" | "POST", path: string, body?: string) => Promise<{ status: number; body: string }>);
}

const live: DemoDeps = {
  reader: phoenixReader,
  funding: (symbol, nowMs) => phoenixFunding(symbol, nowMs),
  candles4h: (symbol) => phoenixCandles(symbol, "4h"),
  upstream: null,
};

let current: DemoDeps = live;

export function deps(): DemoDeps {
  return current;
}

/** Tests only. */
export function setDemoDeps(next: Partial<DemoDeps> | null) {
  current = next ? { ...live, ...next } : live;
}
