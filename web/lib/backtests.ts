import { replayCatalog, replayFor } from "./marketplaceReplay";
import snapshot from "../fixtures/backtests.json";
import dca from "../fixtures/futures-dca-backtests.json";
import dcaStudy from "../fixtures/futures-dca-study.json";

export const markets = ["SOL", "BTC", "ETH", "HYPE"] as const;
export type Market = typeof markets[number];
export type Strategy = "neutral-carry" | "grid" | "regime" | "futures-dca";
export type Setup = { strategy: Strategy; market: string; preset: string; leverage: number };
export const names = { "neutral-carry": "Arbitrage", grid: "Grid", regime: "Smart Switch", "futures-dca": "Futures DCA" };
export const gridPresets = snapshot.gridPresets;
export const researchPreset = "adx-4h";
export const noBacktest = "No backtest available for this setup.";
export const pct = (value: number | string, signed = false) =>
  (signed && Number(value) > 0 ? "+" : "") + (Number(value) * 100).toLocaleString("en-US", { maximumFractionDigits: 2 }) + "%";

const historicalDca = dca.rows.map(row => ({ ...row, spacing: 0.01, holdout: false,
  meanReturn: row.returns.reduce((sum, r) => sum + r, 0) / row.windows }));
const selectedDca = dcaStudy.markets.map(({winner,heldOut,inputSha256}) => {
  const {setup,test,train,validation} = winner;
  const preset = [setup.side, "s"+Math.round(setup.spacing*10000), "tp"+Math.round(setup.takeProfit*10000),
    "sl"+Math.round(setup.stopLoss*10000)].join("-");
  return {...setup, preset, ...test, ...heldOut, inputSha256, holdout:true,
    trainMedian:train.median, validationMedian:validation.median,
    sensitivityMedian:winner.testPaths};
});
const dcaReports = [...historicalDca, ...selectedDca];

export function backtestFor({ strategy, market, preset, leverage }: Setup) {
  if (!markets.includes(market as Market)) return null;
  const runs = snapshot.markets[market as Market];
  if (strategy === "neutral-carry") {
    const level = market === "HYPE" && (preset === "conservative" || preset === "standard") ? preset + "-hype" : preset;
    const row = runs.carry.find(r => r.preset === level && r.leverage === leverage);
    if (row) return { kind: strategy, source: "Hyperliquid funding proxy and Phoenix funding", row } as const;
  }
  if (strategy === "grid") {
    const row = runs.grid.find(r => r.preset === preset && r.leverage === leverage);
    if (row) return { kind: strategy, source: "Binance USDT-M 1h prices and Hyperliquid hourly funding",
      asOf: snapshot.gridGeneratedAt, row, assumptions: snapshot.gridAssumptions } as const;
  }
  if (strategy === "futures-dca") {
    const row = dcaReports.find(r => r.market === market && r.preset === preset && r.leverage === leverage);
    if (row) return { kind: strategy, source: dca.source, row, assumptions: {...dca.assumptions,
      spacing: pct(row.spacing) + " of the initial reference price per level",
      sample: row.holdout ? "2026 chronological test. Six candidates per market, selected on 2023-24 and checked on 2025. Featured DCA presets have positive medians in all three periods." : "Full-period historical research"} } as const;
  }
  if (strategy === "regime" && preset === researchPreset && runs.regime.leverage === leverage) {
    return { kind: strategy, source: "4lpha research, 3 Dec 2026. Binance USDT-M 1h prices and Hyperliquid hourly funding",
      asOf: snapshot.regimeGeneratedAt, row: runs.regime } as const;
  }
  return null;
}

export function presetOptions(strategy: Strategy, market: string): string[] {
  if (!markets.includes(market as Market)) return [];
  const current = replayCatalog.filter(r => r.strategy === strategy && r.market === market).map(r => r.preset);
  const archive = strategy === "regime" ? [researchPreset] : strategy === "futures-dca" ? dcaReports.filter(r => r.market === market).map(r => r.preset) : [];
  return [...new Set([...current, ...archive])];
}

export function presetLabel(preset: string) {
  const tested = selectedDca.find(r => r.preset === preset);
  if (tested) return (tested.side === "short" ? "Short" : "Long") + " · " + pct(tested.spacing) + " steps · TP " + pct(tested.takeProfit);
  return preset === researchPreset ? "ADX 4h research preset" : preset.charAt(0).toUpperCase() + preset.slice(1);
}

/** Manual settings must still describe the run after edits in the detail screen. */
export function matchingDcaRun(market: string, side: string,
  params: {step:number; tp:number; base:number; dca:number; n:number; sm:number; am:number; lev:number; sl:number},
  reinvest: boolean, triggerEnabled: boolean) {
  const a = dca.assumptions;
  if (!reinvest || triggerEnabled || params.base !== a.baseMarginUsdc || params.dca !== a.addMarginUsdc ||
      params.n !== a.adds || params.sm !== a.stepMultiplier || params.am !== a.amountMultiplier) return null;
  return dcaReports.find(r => r.market === market && r.side === side && r.leverage === params.lev && r.spacing === params.step/100 &&
    r.takeProfit === params.tp/100 && r.stopLoss === params.sl/100) ?? null;
}

export function setupQuery(s: Setup) {
  return new URLSearchParams({ strategy: s.strategy, market: s.market, preset: s.preset, leverage: String(s.leverage) }).toString();
}

export function readSetup(p: URLSearchParams): Setup | null {
  const strategy = p.get("strategy"), market = p.get("market"), preset = p.get("preset"), lev = p.get("leverage");
  if (!strategy || !Object.hasOwn(names, strategy) || !markets.includes(market as Market) ||
      !preset || !/^[a-z0-9-]{1,32}$/.test(preset) || !lev || !/^[1-9]\d?$/.test(lev)) return null;
  return { strategy: strategy as Strategy, market: market!, preset, leverage: Number(lev) };
}

export function copilotContext(setup: Setup) {
  const replay = replayFor(setup);
  if (replay) {
    const {equity: _equity, windows, ...facts} = replay;
    const {returns: _returns,...distribution} = windows ?? {returns:[]};
    return {setup, available:true, source:replay.source, measurements:{...facts,...distribution}, period:{from:"2026-01-02",untilExclusive:"2026-11-28",days:330}, units:"Fractional net PnL. Simple backtest APR = net PnL × 365/330. Ranked after the replay. Window statistics are 30-day outcomes."};
  }
  const result = backtestFor(setup);
  if (!result) return { setup, available: false, message: noBacktest };
  const { row, ...metadata } = result;
  // The language model reads the measurements and their units, not chart coordinates.
  const measurements = Object.fromEntries(Object.entries(row).filter(([key]) => key !== "equity" && key !== "returns" && key !== "windowStarts"));
  return { setup, available: true, ...metadata, measurements, units: "Returns, drawdowns and shares are fractions. APR is annualized over the full run. Calendar-year returns cover observed days only. Grid and DCA outcomes are per 30-day window." };
}
