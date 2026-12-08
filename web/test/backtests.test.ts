import { describe, expect, it } from "vitest";
import { backtestFor, copilotContext, matchingDcaRun, pct, type Setup } from "../lib/backtests";
import { marketplacePages } from "../lib/marketplacePages";
import { readRunningCounts } from "../lib/marketplaceRunning";
import { replayCatalog, replayFor } from "../lib/marketplaceReplay";
import { marketplaceCardPages, marketplaceCards } from "../lib/backtestCards";
import { historyCard } from "../lib/backtestHistory";
import { GET } from "../app/api/copilot/backtest/route";

describe("published backtests", () => {
  it("counts by strategy across markets and presets", () => {
    const counts = readRunningCounts([{strategyId:"futures-dca",market:"BTC",count:2},{strategyId:"futures-dca",market:"SOL",count:1},
      {strategyId:"regime",market:"BTC",count:1}]);
    const cards = marketplaceCardPages("all","",counts).flat();
    const dca = cards.filter(c => c.isDca);
    expect(new Set(dca.map(c => c.market)).size).toBeGreaterThan(1);
    expect(dca.every(c => c.stats.at(-1)?.value === "3")).toBe(true);
    const regime = cards.filter(c => c.isRegime);
    expect(regime.length).toBeGreaterThan(0);
    expect(regime.every(c => c.market !== "BTC" && c.stats.at(-1)?.value === "1")).toBe(true);
    expect(cards.filter(c => !c.isDca && !c.isRegime).every(c => c.stats.at(-1)?.value === "0")).toBe(true);
    expect(readRunningCounts([]).size).toBe(0);
    expect(() => readRunningCounts(null)).toThrow();
    expect(() => readRunningCounts([{strategyId:"grid",market:"SOL",count:"1"}])).toThrow();
  });
  it("balances all four families on page one and caps the catalog at eighteen unique cards", () => {
    const pages = marketplaceCardPages();
    expect(pages.map(page=>page.length)).toEqual([12,6]);
    const first = pages[0].map(card => card.setup);
    expect(new Set(first.map(setup => setup.strategy))).toEqual(new Set(["grid","regime","neutral-carry","futures-dca"]));
    for (const [market,count] of Object.entries({BTC:2,SOL:2,ETH:1,HYPE:7})) {
      expect(first.filter(setup => setup.market === market)).toHaveLength(count);
    }
    for (const page of pages) {
      const scores = page.map(c=>c.aprValue);
      expect(scores).toEqual([...scores].sort((a,b)=>b-a));
      expect(page.every(c=>c.metric==="Backtest APR")).toBe(true);
    }
    expect(new Set(pages.flat().map(c=>c.detail)).size).toBe(18);
  });
  it("preserves the APR floor for other families and caps filtered pages too", () => {
    const rows = [{strategy:"a",apr:0.0300001},{strategy:"b",apr:0.03},{strategy:"c",apr:0.0299999}];
    expect(marketplacePages(rows)).toEqual([[rows[0]]]);
    expect(marketplacePages(rows,true)).toEqual([rows]);
    expect(marketplacePages(rows.slice(1))).toEqual([[]]);
    expect(marketplacePages(replayCatalog,true).flat()).toHaveLength(18);
  });
  it("keeps the selected buffer, venue and coverage attached to Carry history", () => {
    const setup: Setup = {strategy:"neutral-carry",market:"SOL",preset:"standard",leverage:1};
    const result = backtestFor(setup);
    expect(result?.kind === "neutral-carry" && [result.row.hyperliquid.apr,result.row.phoenix.apr]).toEqual(["0.0999","0.0075"]);
    const replay = replayFor(setup)!;
    expect(replay.phoenixNote).toContain("hourly observations");
    expect(historyCard(setup)?.rows.at(-1)?.cells[0]).toBe("2026");
    expect(historyCard(setup)?.stats[0].value).toBe(pct(replay.apr,true));
    expect(backtestFor({...setup,market:"HYPE",preset:"efficient"})).toBeNull();
    const hype = marketplaceCards().find(c => c.setup.market === "HYPE" && c.isCarry);
    expect(hype?.apr).toBe("+2.99%");
    expect(replayFor(hype?.setup)?.params.bufferBps).toBe(2500);
    expect(backtestFor({...setup,leverage:2})).toBeNull();
  });
  it("shares the same matched results across surfaces, including research-only leverage", () => {
    for (const card of marketplaceCards()) {
      const measured = replayFor(card.setup)!;
      expect(card.stats.map(s => [s.label,s.value])).toEqual([
        ["330D Return",pct(measured.netReturn,true)],["Max Drawdown",pct(measured.maxDrawdown)],
        ["Running","N/A"],
      ]);
      expect(measured.drawdownBasis).toBe("hourly closes");
      if (card.isDca && card.setup.preset.startsWith("r2-manual-"))
        expect(card.presetLabel).toBe(measured.params.step+"%/"+measured.params.tp+"%");
      const hist = historyCard(card.setup);
      expect(copilotContext(card.setup).available).toBe(!!hist);
      const replay = replayFor(card.setup)!;
      expect(hist?.stats[0].value).toBe(card.apr);
      expect(card.aprValue).toBeCloseTo(replay.netReturn*365/330,6);
      if (card.isGrid || card.isDca) {
        expect(hist?.rows[0].cells[2]).toBe(pct(replay.windows!.median,true));
        expect(hist?.rows[0].cells[3]).toBe(pct(replay.windows!.mean,true));
        expect(card.researchOnly).toBe(card.isDca);
      }
    }
    expect(backtestFor({strategy:"regime",market:"SOL",preset:"standard",leverage:1})).toBeNull();
    expect(backtestFor({strategy:"grid",market:"BTC",preset:"standard",leverage:3})).toBeNull();
  });
  it("requires explicit lookup keys and distinguishes missing evidence from zero", async () => {
    const request = (query: string) => new Request("http://localhost/api/copilot/backtest?" + query);
    expect(GET(request("strategy=grid&market=BTC&preset=standard")).status).toBe(400);
    const { data } = await GET(request("strategy=grid&market=BTC&preset=standard&leverage=2")).json();
    expect(data.measurements.median).toBe(0.0148);
    const missing = await GET(request("strategy=futures-dca&market=ETH&preset=short&leverage=1")).json();
    expect(missing.data).toMatchObject({ available: false, card: null });
  });
  it("requires the tested ladder, direction, funding market and restart settings", () => {
    const params = { step:1,tp:2.5,base:20,dca:15,n:8,sm:1,am:1,lev:2,sl:10 };
    const run = matchingDcaRun("BTC","long",params,true,false);
    expect(run?.windows).toBe(166);
    expect(run?.median).toBeCloseTo(0.023965,6);
    expect(matchingDcaRun("BTC","short",params,true,false)).toBeNull();
    expect(matchingDcaRun("BTC","long",{...params,dca:12},true,false)).toBeNull();
    expect(matchingDcaRun("BTC","long",params,true,true)).toBeNull();
    expect(matchingDcaRun("BTC","long",params,false,false)).toBeNull();
  });
  it("distinguishes a full-period archived setup from the new ranked run", () => {
    expect(historyCard({strategy:"futures-dca",market:"ETH",preset:"short",leverage:2})?.rows[0].cells[2]).toBe("-12.78%");
    const lead = marketplaceCardPages()[0][0];
    expect(lead.setup).toMatchObject({strategy:"futures-dca",market:"HYPE",leverage:3});
    expect(lead.aprValue).toBeGreaterThan(5);
    const replay = replayFor(lead.setup)!;
    expect(replay.windows!.median).toBeLessThan(0);
    expect(replay.maxDrawdown).toBeGreaterThan(0.5);
    expect(lead.researchOnly).toBe(true);
    expect(replayCatalog.filter(r => r.strategy==="grid").every(r => r.leverage===1)).toBe(true);
    expect(replayFor({...lead.setup,leverage:5})).toBeNull();
  });
});
