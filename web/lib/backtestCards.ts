import { backtestFor, names, pct, setupQuery, type Setup } from "./backtests";
import { marketplaceRows, replayCatalog, replayFor, type MarketplaceReplay } from "./marketplaceReplay";
import { marketplacePages } from "./marketplacePages";
import type { RunningCounts } from "./marketplaceRunning";
import { strategyRoutes } from "./strategyRoutes";

function chart(points: number[][]) {
  if (points.length < 2) return "";
  const values = points.map(p => p[1]), low = Math.min(...values), span = Math.max(...values) - low;
  const first = points[0][0], duration = points[points.length - 1][0] - first;
  return points.map(([t, value]) => Math.round((t - first) * 640 / duration) + "," +
    Math.round(span ? 142 - (value - low) * 134 / span : 75)).join(" ");
}

export function cardFacts(setup: Setup) {
  const replay = replayFor(setup);
  if (replay) return replayFacts(replay);
  const result = backtestFor(setup);
  if (result?.kind === "neutral-carry") {
    const r = result.row, hl = r.hyperliquid, ph = r.phoenix;
    const years = (r: {byYear: Record<string,string>}) => Object.entries(r.byYear).map(([y,v]) => y + " " + pct(v,true)).join(" · ");
    return { metric: "Annualized backtest return", value: pct(hl.apr,true), poly: chart(r.equity),
      source: "Hyperliquid " + hl.from.slice(0,4) + "-" + hl.to.slice(0,4) + " · Phoenix " + pct(ph.apr,true) + "/yr",
      note: "Hyperliquid funding, " + hl.from + " to " + hl.to + ": " + years(hl) +
        ". Phoenix funding, " + ph.from + " to " + ph.to + ": " + years(ph) + ". Returns cover observed days in each year.",
      stats: [["Max drawdown",pct(hl.maxDrawdown)],["Time in market",pct(hl.timeInMarket)],["Buffer",pct(r.bufferBps / 10000)]] };
  }
  if (result?.kind === "grid") {
    const r = result.row;
    return { metric: "Median 30-day PnL", value: pct(r.median,true), poly: chart(r.returns.map((v,i) => [i,v])),
      source: r.windows + " windows · Binance prices / Hyperliquid funding",
      note: result.source + ", " + r.period.from + " to " + r.period.to +
        ". Overlapping 30-day windows. Stop two steps out. Stopped out " + pct(r.stoppedShare) +
        ". Fast-move worst " + pct(r.stress.worst,true) + ".",
      stats: [["Made money",pct(r.positiveShare)],["Worst 10%",pct(r.p10,true)],["Worst",pct(r.worst,true)]] };
  }
  if (result?.kind === "futures-dca") {
    const r = result.row;
    return { metric: "Median 30-day PnL", value: pct(r.median,true), poly: chart(r.returns.map((v,i) => [i,v])),
      source: "Mean " + pct(r.meanReturn,true) + " · " + r.windows + (r.holdout ? " windows in the 2026 test" : " windows") + " · Binance / Hyperliquid",
      note: result.assumptions.sample + " " + result.source + ", " + r.period.from + " to " + r.period.to + ". " + pct(r.spacing) + " steps. Take profit " + pct(r.takeProfit) +
        ", stop distance " + pct(r.stopLoss) + ". Reinvest after TP; stop ends the window. " + r.excluded + " incomplete windows excluded.",
      stats: [["Made money",pct(r.positiveShare)],["Worst 10%",pct(r.p10,true)],["Worst",pct(r.worst,true)]] };
  }
  if (result?.kind === "regime") {
    const r = result.row;
    return { metric: "Annualized backtest return", value: pct(r.apr,true), poly: chart(r.equity),
      source: "3 Dec 2026 research · Binance / Hyperliquid",
      note: result.source + ". " + r.period.from + " to " + r.period.to + ". ADX 4h, 1x Grid, 10% Carry buffer.",
      stats: [["Max drawdown",pct(r.maxDrawdown)],["Time in Grid",pct(r.timeInMode.grid)],["Switch rule","ADX 4h"]] };
  }
  const dca = setup.strategy === "futures-dca";
  return { metric: "Backtest", value: "No backtest yet", poly: "", source: "", note: "No backtest available for this setup.",
    stats: dca ? [["Take profit",setup.preset === "short" ? "-3%" : setup.preset === "dips" ? "+2.5%" : "+3%"],
      ["Stop loss",setup.preset === "short" ? "+12%" : setup.preset === "dips" ? "-10%" : "-12%"],["Leverage",setup.leverage + "x"]] : [] };
}

function replayFacts(r: MarketplaceReplay) {
  const w = r.windows;
  const drawdown = pct(r.maxDrawdown) + " (" + r.drawdownBasis + ")";
  const stats: ["330D Return" | "Max Drawdown" | "Sharpe Ratio", string][] = [["330D Return",pct(r.netReturn,true)],["Max Drawdown",pct(r.maxDrawdown)],
    ["Sharpe Ratio",r.sharpeRatio === null ? "N/A" : r.sharpeRatio.toFixed(2)]];
  const distribution = w ? " · " + pct(w.winRate) + " profitable · P10 " + pct(w.p10,true) + " · Worst " + pct(w.worst,true) : "";
  return {metric:"Backtest APR",value:pct(r.apr,true),poly:chart(r.equity),stats,
    source:r.source + distribution + " · " + r.prior2025 + (r.phoenixNote ? " · " + r.phoenixNote : ""),
    note:r.label + ". Net PnL " + pct(r.netReturn,true) + " over 330 days. Drawdown " + drawdown + ". " +
      (w ? w.count + " overlapping 30-day windows. " : "") + (r.phoenixNote ?? "") + " " + r.note,
  };
}

function marketplaceCard(r: MarketplaceReplay) {
  const kinds = { "neutral-carry": "carry", grid: "grid", regime: "regime", "futures-dca": "dca" };
    const { market, strategy, preset, leverage } = r;
    const setup = {market,strategy,preset,leverage}, score = r.apr;
    const facts = replayFacts(r), kind = kinds[strategy], query = setupQuery(setup);
    const name = market + " " + names[strategy];
    const researchOnly = r.simulationOnly;
    const side = r.params.side === "short" ? "Short" : "Long";
    const detail = strategyRoutes[strategy] + "?" + query;
    const presetLabel = kind === "dca" && preset.startsWith("r2-manual-") ? r.params.step+"%/"+r.params.tp+"%" : r.label;
    return { ...facts, name, kind, market, setup, researchOnly, detail, presetLabel, aprValue:r.apr,
      href: detail + "&panel=ai",
      coin: "/assets/design/coin-" + market.toLowerCase() + ".svg", cat: kind === "carry" ? "Arbitrage" : names[strategy],
      hasSide: kind === "dca", side, sideColor: side === "Long" ? "var(--profit)" : "var(--loss)",
      sideBg: side === "Long" ? "rgb(47 212 140 / 0.14)" : "rgb(229 72 77 / 0.16)",
      t3: leverage + "x", levStyle: kind === "dca" ? "color: " + (side === "Long" ? "var(--profit); background: rgb(47 212 140 / 0.14)" : "var(--loss); background: rgb(229 72 77 / 0.16)") : "color: #FFFFFF; background-color: #3A3F43",
      isCarry: kind === "carry", isGrid: kind === "grid", isRegime: kind === "regime", isDca: kind === "dca",
      apr: facts.value, aprColor: score === null ? "var(--ink-3)" : score < 0 ? "var(--loss)" : "var(--profit)",
      hasChart: !!facts.poly, noChart: !facts.poly, area: facts.poly + " 640,150 0,150",
      line: score !== null && score < 0 ? "var(--loss)" : "var(--brand)", areaFill: score !== null && score < 0 ? "rgb(229 72 77 / 0.10)" : "rgb(134 220 87 / 0.10)",
      // 330D Return in profit or loss colors, like the APR above it (operator, 2026-12-07).
      stats: facts.stats.map(([label,value]) => ({label,value,color:label !== "330D Return" ? "var(--ink-1)" : value.startsWith("+") ? "var(--profit)" : value.startsWith("-") ? "var(--loss)" : "var(--ink-1)"})) };
}

export function marketplaceCardPages(family = "all", market = "", running?: RunningCounts) {
  const families: Record<string,string> = {carry:"neutral-carry",grid:"grid",regime:"regime",dca:"futures-dca"};
  const filtered = family !== "all" || Boolean(market);
  const rows = marketplaceRows.filter(r => (family === "all" || families[family] === r.strategy) && (!market || market === r.market));
  const pages = marketplacePages(rows,filtered);
  // Running counts every active agent of the card's strategy, in any market (operator, 2026-12-08).
  const byStrategy = new Map<string,number>();
  for (const [key,count] of running ?? []) {
    const strategy = key.slice(0,key.indexOf("/"));
    byStrategy.set(strategy,(byStrategy.get(strategy) ?? 0) + count);
  }
  return pages.map(page => page.map(r => {
    const card = marketplaceCard(r);
    const count = running ? String(byStrategy.get(r.strategy) ?? 0) : "N/A";
    return { ...card, stats: [...card.stats.slice(0,2), { label: "Running", value: count, color: "var(--ink-1)" }] };
  }));
}

export function marketplaceCards() {
  return marketplaceCardPages().flat();
}

// Keep one measured setup per alternative market. Use the same card facts and
// deep link as Marketplace, including the exact preset and leverage.
const rankedCatalog = replayCatalog.filter(r => r.rankable).sort((a,b) => b.apr-a.apr);
const relatedRanked = rankedCatalog.filter(r => r.apr > 0);
export function relatedMarketplaceCards(strategy: Setup["strategy"], currentMarket: string) {
  const seen = new Set([currentMarket]);
  const limit = strategy === "neutral-carry" ? 2 : 3;
  const cards = [];
  for (const row of relatedRanked) {
    if (row.strategy !== strategy || seen.has(row.market)) continue;
    seen.add(row.market);
    cards.push(marketplaceCard(row));
    if (cards.length === limit) break;
  }
  return cards;
}
