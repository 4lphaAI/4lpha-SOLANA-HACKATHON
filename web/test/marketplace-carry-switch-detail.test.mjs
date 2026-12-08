import { afterEach, describe, expect, it, vi } from "vitest";
import RegimeDetailScreen from "../components/design/RegimeDetail.jsx";
import CarryDetailScreen from "../components/design/CarryDetail.jsx";
import { replayCatalog } from "../lib/marketplaceReplay";
import { pct } from "../lib/backtests";

vi.mock("../lib/market/live", async original => ({
  ...await original(),
  subscribeCandles: () => () => {},
  subscribeTradeMarkets: () => () => {},
  subscribeFunding: () => () => {},
  subscribeTickers: () => () => {},
}));

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function open(Screen, setup) {
  vi.useFakeTimers();
  vi.stubGlobal("window", {location:{search:new URLSearchParams(setup).toString()},
    addEventListener:()=>{},removeEventListener:()=>{}});
  const view = new Screen({availableUsdc:null});
  view.setState = patch => Object.assign(view.state, typeof patch==="function" ? patch(view.state) : patch);
  view.componentDidMount();
  return view;
}

describe("selected-buffer detail replays", () => {
  it("hydrates the precise market and buffer for every carry and switch setup", () => {
    const reports=replayCatalog.filter(r=>r.strategy==="regime" || r.strategy==="neutral-carry");
    expect(reports).toHaveLength(22);
    for (const row of reports) {
      const isSwitch=row.strategy==="regime";
      const screen=open(isSwitch ? RegimeDetailScreen : CarryDetailScreen, {
        strategy:row.strategy,market:row.market,preset:row.preset,leverage:"1",
      });
      try {
        const v=screen.renderVals();
        expect(v.m.id).toBe(row.market);
        if (isSwitch) {
          // Smart Switch opens the real form at the card's safety level and 20 USDC; the replay stays in Backtest outcomes
          // (the history by year is in the review popup).
          expect(v.ticket.level).toBe(row.preset.replace(/^adx-4h-/,"").replace(/-hype$/,""));
          expect(v.ticket.levels.find(level=>level.id===v.ticket.level).buffer).toBe(pct(row.params.bufferBps/10000));
          expect(v.ticket.amount).toBe("20");
          expect(v.bt.stats.find(s=>s.label==="APR").value).toBe(pct(row.apr,true));
          expect(v.bt.stats.find(s=>s.label==="Net PnL").value).toBe(pct(row.netReturn,true));
          expect(v.hist).toBeUndefined();
        } else {
          // Arbitrage opens the real form at the card's level and the 10 USDC minimum; no backtest in the form (the
          // history by year is in the review popup).
          expect(v.ticket.level).toBe(row.preset.replace(/-hype$/,""));
          expect(v.ticket.levels.find(level=>level.id===v.ticket.level).buffer).toBe(pct(row.params.bufferBps/10000));
          expect(v.ticket.amount).toBe("10");
          expect(v.selectedHistory).toBeUndefined();
        }
      } finally { screen.componentWillUnmount(); }
    }
  });

  it("keeps the old research link distinct and leaves it when a new buffer is picked", () => {
    const screen=open(RegimeDetailScreen,{strategy:"regime",market:"HYPE",preset:"adx-4h",leverage:"1"});
    try {
      expect(screen.renderVals().bt.label).toContain("Archived");
      // The archived run has no safety level: the form opens at the market's default.
      expect(screen.renderVals().ticket.level).toBe("standard");
      const apr = () => screen.renderVals().bt.stats.find(s=>s.label==="APR").value;
      screen.renderVals().ticket.setLevel(screen.renderVals().ticket.levels.find(level=>level.buffer==="35%").id);
      expect(screen.renderVals().bt.label).not.toContain("Archived");
      expect(apr()).toBe("+5.18%");
      screen.renderVals().ticket.setLevel(screen.renderVals().ticket.levels.find(level=>level.buffer==="25%").id);
      expect(apr()).toBe("+4.84%");
    } finally {screen.componentWillUnmount();}
  });
});
