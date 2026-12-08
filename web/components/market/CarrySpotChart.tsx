"use client";
// The Arbitrage screen's spot chart with the connected owner's spot leg on it (entry and PnL), when an Arbitrage agent
// (or Smart Switch in its Arbitrage mode) holds spot in this market. Read only: the agent list every 15 s.
import { useEffect, useState } from "react";
import LegChart, { type LegChartProps } from "./LegChart";
import { useWallet } from "../../lib/wallet/WalletProvider";
import { createAgentClient } from "../../lib/agent/client";
import { carryActive, spotLeg, useSpotEntry } from "../../lib/agent/carrySpot";
import type { AgentView } from "../../lib/agent/types";

const client = createAgentClient();

export default function CarrySpotChart(props: Omit<LegChartProps, "position" | "kind">) {
  const owner = useWallet().address;
  const [agent, setAgent] = useState<{ key: string; a: AgentView | null } | null>(null);
  const key = (owner ?? "") + ":" + props.symbol;
  useEffect(() => {
    if (!owner) return;
    let live = true;
    const read = () => client.agents(owner).then((list) => {
      const a = list.find((x) => x.owner === owner && x.market === props.symbol && carryActive(x)) ?? null;
      if (live) setAgent({ key, a });
    }).catch(() => undefined);
    void read();
    const t = setInterval(read, 15_000);
    return () => { live = false; clearInterval(t); };
  }, [owner, props.symbol, key]);
  const a = owner && agent?.key === key ? agent.a : null;
  const entry = useSpotEntry(a?.agentId ?? null, client.activity);
  return <LegChart {...props} kind="spot" position={spotLeg(a, entry)} />;
}
