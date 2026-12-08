// The Smart Switch screen's state (docs/agents-ui/smart-switch.md, plane spec docs/specs/regime-switch-worker.md): it
// opens on Manual at SOL, Standard, 20 USDC with no simulation left, takes its limits and covers from the plane, blocks
// an amount above the server ceiling, feeds "Market now" from the plane's answer (the chart's own reading otherwise),
// picks the account tab by the running agent's mode and draws that agent's grid lines.
import { afterEach, describe, expect, it, vi } from "vitest";
import RegimeDetailScreen from "../components/design/RegimeDetail.jsx";

vi.mock("../lib/market/live", async original => ({
  ...await original(),
  subscribeCandles: () => () => {},
  subscribeTickers: () => () => {},
  subscribeTradeMarkets: () => () => {},
  subscribeFunding: () => () => {},
}));

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const catalog = (maxMicro) => ({ data: [{
  id: "regime", name: "Smart Switch", minAmountMicro: "10000000", maxAmountMicro: maxMicro,
  presets: [
    { id: "conservative", params: { bufferBps: 3000 }, bufferCoversRise: "0.428571" },
    { id: "standard", params: { bufferBps: 2000 }, bufferCoversRise: "0.25" },
    { id: "efficient", params: { bufferBps: 1200 }, bufferCoversRise: "0.136364" },
    { id: "conservative-hype", params: { bufferBps: 3500 }, bufferCoversRise: "0.538462" },
    { id: "standard-hype", params: { bufferBps: 2500 }, bufferCoversRise: "0.333333" },
  ],
  presetsByMarket: { SOL: ["conservative", "standard", "efficient"], BTC: ["conservative", "standard", "efficient"], ETH: ["conservative", "standard", "efficient"], HYPE: ["conservative-hype", "standard-hype"] },
  defaultPresetByMarket: { SOL: "standard", BTC: "standard", ETH: "standard", HYPE: "standard-hype" },
}] });

function openScreen({ search = "", body = null } = {}) {
  vi.useFakeTimers();
  vi.stubGlobal("window", { location: { search }, addEventListener: () => {}, removeEventListener: () => {}, history: { state: null, replaceState: () => {} } });
  vi.stubGlobal("fetch", () => body ? Promise.resolve({ ok: true, json: async () => body }) : Promise.reject(new Error("offline")));
  const screen = new RegimeDetailScreen({ availableUsdc: null });
  screen.setState = patch => { Object.assign(screen.state, typeof patch === "function" ? patch(screen.state) : patch); };
  screen.componentDidMount();
  screen.state.tickers = ["SOL", "BTC", "ETH", "HYPE"].map(symbol => ({ symbol, markPrice: 61.3, indexPrice: 61.2, fundingHourlyPct: 0.0013, volume24hUsd: 1e6, change24hPct: 2, timestampMs: Date.now() }));
  return screen;
}
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const planeAnswer = (market, now) => ({ ok: true, errors: [], normalized: { strategyId: "regime", market, preset: "standard", params: { bufferBps: 2000 }, amountMicro: "20000000" },
  summary: [], permissions: [], minimums: { amountMicro: "10000000" }, warnings: [], estimate: { markPrice: "61.3", asOf: "2026-12-06T15:00:00Z", now, grid: null, carry: null } });
const regimeAgent = (mode, market = "SOL") => ({ agentId: "ag_00000000-0000-4000-8000-000000000001", strategyId: "regime", market, state: "running",
  regime: { mode, legPhase: mode === "grid" ? "running" : "idle", grid: mode === "grid" ? { lowerPrice: "58.10", upperPrice: "66.20", gridCount: 4, stopLowerPrice: "54.05", stopUpperPrice: "70.25", qtyPerOrder: "0.05" } : null } });

describe("Smart Switch screen", () => {
  it("opens on Manual at SOL, Standard, 20 USDC, with no simulation left", () => {
    const screen = openScreen();
    try {
      const v = screen.renderVals();
      expect([screen.state.mode, screen.state.market, screen.state.level, screen.state.amount]).toEqual(["manual", "SOL", "standard", "20"]);
      expect(v.ticket.draft).toEqual({ strategyId: "regime", market: "SOL", preset: "standard", amountMicro: "20000000" });
      expect(v.ticket.deployHint).toBeNull();
      expect(v.ticket.levels.map(l => [l.id, l.buffer])).toEqual([["conservative", "30%"], ["standard", "20%"], ["efficient", "12%"]]);
      expect(v.ticket.honest).toBe("Over 2023 to 2026 it returned less than Arbitrage alone.");
      expect(v.ticket.rows).toEqual([]);
      // The simulation is gone: no local agents, no toast, no "Start simulation", no replay APR block in the form.
      expect(screen.state.agents).toBeUndefined();
      expect(screen.state.toast).toBeUndefined();
      expect([v.create, v.createLabel, v.hist, v.showToast]).toEqual([undefined, undefined, undefined, undefined]);
      expect(v.chartTabs.map(t => t.label)).toEqual(["Chart", "Backtest outcomes"]);
      // No Ask AI on Smart Switch (operator, 2026-12-07): the panel has only the Manual form.
      expect(v.modeTabs.map(t => t.label)).toEqual(["Manual"]);
    } finally { screen.componentWillUnmount(); }
  });

  it("shows the plane's maximum and blocks a larger amount", async () => {
    const screen = openScreen({ body: catalog("20000000") });
    try {
      await settle();
      let v = screen.renderVals();
      expect(v.ticket.maxText).toBe("Max 20.00 USDC");
      expect(v.ticket.minText).toBe("Min 10.00 USDC");
      expect(v.ticket.amount).toBe("20");
      expect(v.ticket.levels.find(l => l.id === "standard").cover).toBe("+25%");
      v.ticket.setAmount("25");
      v = screen.renderVals();
      expect(v.ticket.amtHint).toBe("Maximum 20 USDC on this server");
      expect(v.ticket.deployHint).toBe("Maximum 20 USDC on this server");
      expect(v.ticket.draft).toBeNull();
      v.ticket.setAmount("5");
      expect(screen.renderVals().ticket.amtHint).toBe("Minimum 10 USDC");
    } finally { screen.componentWillUnmount(); }
  });

  it("opens at the plane's maximum when it is below 20 USDC", async () => {
    const screen = openScreen({ body: catalog("15000000") });
    try {
      await settle();
      const v = screen.renderVals();
      expect(v.ticket.amount).toBe("15");
      expect(v.ticket.maxText).toBe("Max 15.00 USDC");
    } finally { screen.componentWillUnmount(); }
  });

  it("offers two levels on HYPE and falls back to Standard", () => {
    const screen = openScreen();
    try {
      screen.renderVals().ticket.setLevel("efficient");
      screen.renderVals().setMarket({ target: { value: "HYPE" } });
      const v = screen.renderVals();
      expect(v.ticket.levels.map(l => [l.id, l.buffer])).toEqual([["conservative", "35%"], ["standard", "25%"]]);
      expect(v.ticket.level).toBe("standard");
      expect(v.ticket.draft).toEqual({ strategyId: "regime", market: "HYPE", preset: "standard-hype", amountMicro: "20000000" });
    } finally { screen.componentWillUnmount(); }
  });

  it("feeds Market now and the header from the plane, in the plane's units", () => {
    const screen = openScreen();
    try {
      screen.onValidation(planeAnswer("SOL", { regime: "range", adx: 17.42, atr: 0.6, fundingApr7d: "0.075", mode: "grid", reason: "Range: ADX 17.42 below 25." }));
      const v = screen.renderVals();
      expect([v.marketNow.regime, v.marketNow.mode]).toEqual(["Range", "Grid"]);
      const row = (label) => v.marketNow.rows.find(r => r.label === label);
      expect(row("ADX(14, 4h)").value).toBe("17.4");
      expect(row("7d funding").value).toBe("+7.5%");
      expect(row("7d funding").tip).toBe("Annualized, history. Not a return.");
      expect(row("Why").value).toBe("Range: ADX 17.42 below 25.");
      const stat = (label) => v.stats.find(s => s.label === label);
      expect([stat("ADX(14, 4h)").value, stat("Regime").value, stat("7d funding").value]).toEqual(["17.4", "Range", "+7.5%"]);
      expect(stat("7d funding").tip).toBe("Annualized, history. Not a return.");
      screen.onValidation(planeAnswer("SOL", { regime: "trend", adx: 47.04, atr: 2.6, fundingApr7d: "0.0835", mode: "carry", reason: "Trend: ADX 47.04, funding high enough." }));
      expect(screen.renderVals().marketNow.mode).toBe("Arbitrage");
      // Another market's answer is not used here.
      screen.setState({ market: "BTC" });
      expect(screen.renderVals().marketNow.mode).toBe("--");
    } finally { screen.componentWillUnmount(); }
  });

  it("falls back to the chart's own funding average, already in percent", () => {
    const screen = openScreen();
    try {
      screen.state.fund = { SOL: { points: [{ time: Math.floor(Date.now() / 1000) - 600, aprPct: 7.5 }], apr7d: 7.5 } };
      const v = screen.renderVals();
      expect(v.marketNow.rows.find(r => r.label === "7d funding").value).toBe("+7.5%");
      expect(v.marketNow.rows.find(r => r.label === "Why").value).toBe("Waiting for Phoenix candles.");
    } finally { screen.componentWillUnmount(); }
  });

  it("picks the account tab by the running agent's mode and falls back to Running when it changes", () => {
    const screen = openScreen();
    try {
      let v = screen.renderVals();
      expect(v.acctTab).toBe("orders");
      v.posTabs.find(t => t.key === "orders").pick();
      screen.onAgent(regimeAgent("grid"));
      v = screen.renderVals();
      expect([v.acctTab, v.posTab]).toEqual(["orders", "orders"]);
      screen.onAgent(regimeAgent("carry"));
      v = screen.renderVals();
      expect([v.acctTab, v.posTab]).toEqual(["positions", "running"]);
      expect(v.posTabs.map(t => t.key)).toEqual(["running", "history", "positions", "funding"]);
      expect(v.posTabs[2].label).toBe("Positions");
      screen.onAgent(regimeAgent("flat"));
      expect(screen.renderVals().acctTab).toBe("orders");
    } finally { screen.componentWillUnmount(); }
  });

  it("draws the running agent's grid on its market in Grid mode only, and ADX on 4H only", () => {
    const screen = openScreen();
    try {
      expect(screen.renderVals().levels).toEqual([]);
      screen.onAgent(regimeAgent("grid"));
      const first = screen.renderVals().levels;
      expect(first.map(l => +l.price.toFixed(3))).toEqual([58.1, 60.125, 62.15, 64.175, 66.2, 54.05, 70.25]);
      // The same lines keep the same array, so the chart does not redraw them every second.
      expect(screen.renderVals().levels).toBe(first);
      screen.onAgent(regimeAgent("grid", "BTC"));
      expect(screen.renderVals().levels).toEqual([]);
      screen.onAgent(regimeAgent("flat"));
      expect(screen.renderVals().levels).toEqual([]);
      expect(screen.renderVals().chartTf).toBe("5m");
      expect(screen.renderVals().indicator).toBeUndefined();
      screen.renderVals().tfs.find(t => t.label === "4H").pick();
      expect(screen.renderVals().indicator).toEqual([]);
      screen.renderVals().tfs.find(t => t.label === "1H").pick();
      expect(screen.renderVals().indicator).toBeUndefined();
    } finally { screen.componentWillUnmount(); }
  });

  it("opens the Manual form from an Ask AI link", () => {
    const screen = openScreen({ search: "?strategy=regime&market=ETH&preset=adx-4h-efficient&leverage=1&panel=ai" });
    try {
      const v = screen.renderVals();
      expect(screen.state.mode).toBe("manual");
      expect([v.m.id, v.ticket.level]).toEqual(["ETH", "efficient"]);
      expect([v.isAi, v.aiIntro, v.toManual]).toEqual([undefined, undefined, undefined]);
    } finally { screen.componentWillUnmount(); }
  });
});
