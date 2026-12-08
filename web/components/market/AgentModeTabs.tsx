import { isMarket } from "../../lib/market/types";

const modes = [
  ["carry", "Arbitrage", "/strategies/neutral-carry"],
  ["grid", "Grid", "/deploy/grid"],
  ["regime", "Smart Switch", "/strategies/regime-switch"],
  ["dca", "Futures DCA", "/strategies/futures-dca"],
] as const;

export function linkedMarket() {
  const value = new URLSearchParams(window.location.search).get("market");
  return value && isMarket(value) ? value : null;
}

export default function AgentModeTabs({ active, market, running }: {
  active: typeof modes[number][0];
  market: string;
  running: number;
}) {
  return (
    <nav className="sol-mode-tabs" aria-label="Agent strategy">
      {modes.map(([id, label, path]) => id === active ? (
        <span key={id} aria-current="page" className="sol-tab sol-tab--on">{label} ({running})</span>
      ) : (
        <a key={id} className="sol-tab" href={path + "?market=" + encodeURIComponent(market)}>{label}</a>
      ))}
    </nav>
  );
}
