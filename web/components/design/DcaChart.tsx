"use client";
// The Futures DCA screen's chart: Phoenix candles, the B and S fill markers (GridChart), and the DCA price lines. While
// the owner's DCA agent in this market is in a round, the lines are its own (average entry, each add, take profit and
// stop, from the plane's status block); otherwise they are the plane's round-1 plan for the form's setting. Display only.
import { useEffect, useState } from "react";
import GridChart from "./GridChart";
import { client } from "../../lib/agent/GridAgent";
import { dcaLevels, type ChartLevel } from "../../lib/agent/dca";
import { useWallet } from "../../lib/wallet/WalletProvider";
import type { AgentView } from "../../lib/agent/types";
import type { Timeframe } from "../../lib/market/types";

/** The owner's active Futures DCA agent in this market, polled every 10 s while the page is visible. */
function useActiveDca(owner: string | null, market: string): AgentView | null {
  const [found, setFound] = useState<{ key: string; agent: AgentView | null } | null>(null);
  const key = (owner ?? "") + ":" + market;
  useEffect(() => {
    if (!owner) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (!live) return;
      if (document.visibilityState === "visible") {
        try {
          const all = await client.agents(owner);
          const agent = all.find((a) => a.owner === owner && a.strategyId === "futures-dca" && a.market === market && a.state !== "stopped" && a.state !== "preparing") ?? null;
          if (live) setFound({ key, agent });
        } catch {
          // Signed out or a busy read: keep the plan lines.
        }
      }
      if (live) timer = setTimeout(tick, 10_000);
    };
    void tick();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [owner, market, key]);
  return found && found.key === key ? found.agent : null;
}

export default function DcaChart({ symbol, timeframe, planLevels }: { symbol: string; timeframe: Timeframe; planLevels: readonly ChartLevel[] }) {
  const { address } = useWallet();
  const agent = useActiveDca(address, symbol);
  const s = agent?.dca ?? null;
  const levels = s && s.roundPhase !== "idle"
    ? dcaLevels({ entry: s.basisPrice, entryTitle: "Avg", adds: s.adds, takeProfit: s.takeProfitPrice, stopLoss: s.stopLossPrice }, s.side)
    : planLevels;
  return <GridChart key={symbol + timeframe} symbol={symbol} timeframe={timeframe} levels={levels} fill />;
}
