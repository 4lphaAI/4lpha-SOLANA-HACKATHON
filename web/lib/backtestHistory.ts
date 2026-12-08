import { backtestFor, names, pct, presetLabel, setupQuery, type Setup } from "./backtests";
import { replayFor } from "./marketplaceReplay";

/** Plain data for the existing Copilot history card and the model's tool result. */
export function historyCard(setup: Setup) {
  const replay = replayFor(setup);
  if (replay) {
    const w = replay.windows;
    const card = {
      cardId:"report_"+setupQuery(setup), eyebrow:"Historical replay · 2 Jan to 27 Nov 2026 UTC",
      title:replay.market+" "+names[replay.strategy]+" · "+replay.label+" · "+replay.leverage+"x",
      subtitle:replay.source, columns:[] as string[], rows:[] as {cells:string[]}[],
      stats:[{label:"Backtest APR",value:pct(replay.apr,true)},{label:"330-day net PnL",value:pct(replay.netReturn,true)},
        {label:"Max drawdown ("+replay.drawdownBasis+")",value:pct(replay.maxDrawdown)}],
      notes:["Ranked after backtesting. Net APR is the realized 330-day net return multiplied by 365/330.",
        replay.prior2025,replay.selection,replay.note],
    };
    if (w) {
      card.columns = ["30-day windows","Made money","Median","Mean","Worst 10%","Worst"];
      card.rows = [{cells:[String(w.count),pct(w.winRate),pct(w.median,true),pct(w.mean,true),pct(w.p10,true),pct(w.worst,true)]}];
      card.notes.push("43 overlapping weekly starts. The APR comes from 11 consecutive 30-day campaigns.");
      if (w.stressWorst !== null) card.notes.push("Fast-move worst window: "+pct(w.stressWorst,true)+".");
    } else {
      const hasPhoenix = replay.yearlyFunding.some(y => y.phoenix !== null);
      const observed = (value: number | null, coverage:number) => value === null ? "No data" : pct(value,true) +
        " ("+pct(coverage)+" coverage)";
      card.columns = hasPhoenix ? ["Year","Funding proxy","Phoenix funding"] : ["Year","Funding proxy"];
      card.rows = replay.yearlyFunding.map(y => ({cells:[y.year,observed(y.proxy,y.proxyCoverage),
        ...(hasPhoenix ? [observed(y.phoenix,y.phoenixCoverage)] : [])]}));
      card.notes.push("Calendar-year figures cover observed segments. Boundary dates can be partial.");
    }
    if (replay.phoenixNote) card.notes.push(replay.phoenixNote);
    if (replay.robustness) card.notes.push(replay.robustness);
    if (replay.simulationOnly) card.notes.push("Simulation only.");
    return card;
  }
  const result = backtestFor(setup);
  if (!result) return null;
  const card = {
    cardId: "report_" + setupQuery(setup), eyebrow: "Historical backtest",
    title: setup.market + " " + names[setup.strategy] + " · " + presetLabel(setup.preset) + " · " + setup.leverage + "x",
    subtitle: result.source, columns: [] as string[], rows: [] as {cells: string[]}[],
    stats: [] as {label: string; value: string}[], notes: [] as string[],
  };
  if (result.kind === "neutral-carry") {
    const { hyperliquid: hl, phoenix: ph, bufferBps } = result.row;
    const cell = (series: { byYear: Record<string,string>; byYearDays: Record<string,number> }, y: string) =>
      series.byYear[y] === undefined ? "No data" : pct(series.byYear[y],true) + " (" + series.byYearDays[y] + " days)";
    card.columns = ["Year", "Hyperliquid proxy", "Phoenix"];
    card.rows = Object.keys(hl.byYear).map(y => ({cells: [y, cell(hl,y), cell(ph,y)]}));
    card.stats = [{label:"Hyperliquid annualized", value:pct(hl.apr,true)}, {label:"Phoenix annualized", value:pct(ph.apr,true)}, {label:"Buffer",value:pct(bufferBps/10000)}];
    card.notes = ["Hyperliquid funding from " + hl.from + " to " + hl.to + ". Phoenix funding from " + ph.from + " to " + ph.to + ". Calendar-year returns cover observed days."];
  } else if (result.kind === "futures-dca") {
    const r = result.row;
    card.columns = ["Windows", "Made money", "Median", "Worst 10%", "Worst"];
    card.rows = [{ cells: [String(r.windows),pct(r.positiveShare),pct(r.median,true),pct(r.p10,true),pct(r.worst,true)] }];
    card.stats = [{label:"Mean 30-day PnL",value:pct(r.meanReturn,true)}, {label:"Stopped out",value:pct(r.stoppedShare)}, {label:"Stop distance",value:pct(r.stopLoss)}];
    card.notes = [r.period.from + " to " + r.period.to + ". Overlapping 30-day windows, started weekly. " + r.excluded + " windows excluded for missing data.",
      result.assumptions.sample, "20 USDC base margin plus eight 15 USDC adds spaced " + pct(r.spacing) + " apart. Reinvest after a " + pct(r.takeProfit) + " take profit on the next hourly open. A stop ends the window. Includes assumed trading fees, slippage and funding."];
  } else if (result.kind === "grid") {
    const r = result.row;
    card.columns = ["Windows","Made money","Median","Worst 10%","Worst"];
    card.rows = [{ cells: [String(r.windows),pct(r.positiveShare),pct(r.median,true),pct(r.p10,true),pct(r.worst,true)] }];
    card.stats = [{label:"Stopped out",value:pct(r.stoppedShare)}, {label:"Fast-move worst",value:pct(r.stress.worst,true)}];
    card.notes = [r.period.from + " to " + r.period.to + ". Overlapping 30-day windows started weekly. Range stop two steps out. Hourly fills assume instant refills.",
      r.offered ? "Grid is offered at 1x." : "Research-only leverage. Grid deployment supports 1x."];
  } else {
    const r = result.row;
    card.columns = ["Year", "Return"];
    card.rows = Object.entries(r.returnByYear).map(([year,value]) => ({cells: [year,pct(value,true)]}));
    card.stats = [{label:"Annualized return",value:pct(r.apr,true)}, {label:"Max drawdown",value:pct(r.maxDrawdown)}, {label:"In Grid",value:pct(r.timeInMode.grid)}];
    card.notes = [r.period.from + " to " + r.period.to + ". ADX(14) on closed 4h bars. 1x Grid notional and 10% Carry buffer in the archived run."];
  }
  return card;
}
