// The setups the strategy pages' Ask AI offers, shared by the pages (client) and the Analyze route (server),
// so the model is only ever asked to choose among what the page can show.
//
// Operator rule (2026-12-07): Ask AI shows and picks only setups whose saved 2026 replay (the marketplace
// backtests, fixtures/marketplace-ranked.json) came out positive. Futures DCA: backtest APR, median and mean
// 30-day results above zero (every figure its card shows), at most 3x (the plane's Futures DCA ceiling). Grid:
// median 30-day result above zero (the figure its card leads with), setups with a positive APR first.
// Arbitrage and Smart Switch (no 30-day windows in the replay): backtest APR above zero. These are history,
// not expected returns. The chat's "Set up <agent> on <market>" uses the same pools (lib/copilot/analyze.ts).
import { replayCatalog, type MarketplaceReplay } from "./marketplaceReplay";
import { setupQuery } from "./backtests";

/** Futures DCA research shapes, for the named rows' titles. */
export const DCA_AI_SHAPES = {
  steady: { title: "Steady wide steps", lev: 1 },
  balanced: { title: "Balanced steps", lev: 2 },
  active: { title: "Active tight steps", lev: 2 },
} as const;

export type DcaShape = keyof typeof DCA_AI_SHAPES;
export type PickSide = "long" | "short";
export type PickStrategy = "futures-dca" | "grid" | "neutral-carry" | "regime";

/** The names users see (operator, 2026-12-07). */
export const PICK_NAMES: Record<PickStrategy, string> = { "neutral-carry": "Arbitrage", grid: "Grid", regime: "Smart Switch", "futures-dca": "Futures DCA" };

/** Markets with marketplace backtests for these pages. */
export const PICK_MARKETS = ["SOL", "BTC", "ETH", "HYPE"] as const;

/** The plane runs Futures DCA at 3x at most. */
export const DCA_MAX_LEVERAGE = 3;

/** How many setups the model chooses from. */
export const PICK_POOL = 8;

/** How long an Analyze result stays on screen before it expires. */
export const ANALYZE_TTL_MS = 30 * 60_000;

/** Mean of a row's yearly APRs (annualHistory); 0 when it has none. */
function historyMean(r: MarketplaceReplay): number {
  const v = Object.values(r.annualHistory ?? {}).filter((x) => Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0;
}

/** The 2026 replay rows with a positive result for this strategy and market, best first. */
export function positiveSetups(strategy: PickStrategy, market: string, limit = PICK_POOL): MarketplaceReplay[] {
  const all = replayCatalog.filter((r) => r.strategy === strategy && r.market === market && r.rankable);
  if (strategy === "neutral-carry" || strategy === "regime") {
    const pos = all.filter((r) => r.leverage === 1 && r.apr > 0).sort((a, b) => b.apr - a.apr);
    // Arbitrage with no positive 2026 replay on this market (operator, 2026-12-08): Analyze still recommends,
    // from the levels whose longer yearly history (2023 to 2026) averages positive.
    if (pos.length || strategy !== "neutral-carry") return pos.slice(0, limit);
    return all.filter((r) => r.leverage === 1 && historyMean(r) > 0).sort((a, b) => historyMean(b) - historyMean(a)).slice(0, limit);
  }
  const rows = all.filter((r) => r.windows);
  const kept =
    strategy === "futures-dca"
      ? rows
          .filter((r) => r.leverage <= DCA_MAX_LEVERAGE && r.apr > 0 && r.windows!.median > 0 && r.windows!.mean > 0 && (r.params.side === "long" || r.params.side === "short"))
          .sort((a, b) => b.apr - a.apr)
      : rows
          .filter((r) => r.leverage === 1 && r.windows!.median > 0)
          .sort((a, b) => Number(b.apr > 0) - Number(a.apr > 0) || b.windows!.median - a.windows!.median || b.windows!.winRate - a.windows!.winRate);
  return kept.slice(0, limit);
}

/** The market whose best positive setup leads, for a "Set up <agent>" with no market named; null when none. */
export function bestMarketFor(strategy: PickStrategy): string | null {
  let best: { market: string; apr: number } | null = null;
  for (const market of PICK_MARKETS) {
    const top = positiveSetups(strategy, market, 1)[0];
    if (top && (!best || top.apr > best.apr)) best = { market, apr: top.apr };
  }
  return best?.market ?? null;
}

/**
 * Where "Use this setup" goes: the agent's own page, which reads the setup from the query and opens its settings
 * with it (operator, 2026-12-07: the agent's settings, not the hire popup).
 */
export function setupHref(r: Pick<MarketplaceReplay, "strategy" | "market" | "preset" | "leverage">): string {
  const query = setupQuery({ strategy: r.strategy, market: r.market, preset: r.preset, leverage: r.leverage });
  const routes: Record<string, string> = { "neutral-carry": "/strategies/neutral-carry", grid: "/deploy/grid", regime: "/strategies/regime-switch", "futures-dca": "/strategies/futures-dca" };
  return `${routes[r.strategy] ?? "/"}?${query}`;
}

/** The side of a Futures DCA row. */
export function setupSide(r: MarketplaceReplay): PickSide {
  return r.params.side === "short" ? "short" : "long";
}

/** "Balanced steps" for a named shape, else the row's own label without its side ("3% steps / 1.5% TP"). */
export function setupTitle(r: MarketplaceReplay): string {
  if (r.strategy !== "futures-dca") return r.label;
  const named = (Object.keys(DCA_AI_SHAPES) as DcaShape[]).find((k) => r.preset.startsWith(`r2-${k}-`));
  return named ? DCA_AI_SHAPES[named].title : r.label.replace(/\s+(long|short)$/i, "");
}

/** Stable id of a row inside one strategy and market. */
export const setupId = (r: Pick<MarketplaceReplay, "preset" | "leverage">) => `${r.preset}@${r.leverage}`;
