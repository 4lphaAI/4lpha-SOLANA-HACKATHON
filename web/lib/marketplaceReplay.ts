import data from "../fixtures/marketplace-ranked.json";
import type { Setup } from "./backtests";
import { marketplacePages } from "./marketplacePages";

export const replayPeriod = { from: "2026-01-02", until: "2026-11-28", days: 330 } as const;

export interface ReplayWindows {
  count: number; mean: number; median: number; winRate: number; p10: number; worst: number; best: number;
  stoppedShare: number; stressWorst: number | null; returns: number[];
}
export interface ReplayParams {
  bufferBps?: number; halfWidthBps?: number; gridCount?: number;
  side?: string; step?: number; tp?: number; base?: number; dca?: number; n?: number;
  sm?: number; am?: number; lev?: number; sl?: number; reinvest?: boolean; trigOn?: boolean;
}
export interface MarketplaceReplay extends Setup {
  label: string; source: string; note: string; params: ReplayParams;
  apr: number; netReturn: number; maxDrawdown: number; drawdownBasis: string;
  sharpeRatio: number | null; campaignCloseDrawdown?: number;
  rankable: boolean; prior2025: string; robustness: string | null;
  equity: number[][]; windows: ReplayWindows | null; simulationOnly: boolean;
  timeInMarket: number | null; timeInMode: {grid:number;carry:number;flat:number} | null;
  switches: number | null; annualHistory: Record<string,number>;
  yearlyFunding: {year:string;proxy:number|null;proxyCoverage:number;phoenix:number|null;phoenixCoverage:number}[];
  phoenixNote: string | null; selection: string;
}

// The offline catalog builder checks identities, chronology, return units and equity endpoints.
export const replayCatalog = data.rows as MarketplaceReplay[];
export const marketplaceRows = marketplacePages(replayCatalog.filter(r => r.rankable)).flat();
export function replayFor(s: Setup | null | undefined) {
  if (!s) return null;
  const preset = s.strategy === "neutral-carry" && s.market === "HYPE" &&
    (s.preset === "conservative" || s.preset === "standard") ? s.preset + "-hype" : s.preset;
  return replayCatalog.find(r => r.strategy === s.strategy && r.market === s.market &&
    r.preset === preset && r.leverage === s.leverage) ?? null;
}

export function dcaSettingsMatch(params: ReplayParams, actual: ReplayParams) {
  const keys = ["side","step","tp","base","dca","n","sm","am","lev","sl","reinvest","trigOn"] as const;
  return keys.every(k => params[k] !== undefined && params[k] === actual[k]);
}
