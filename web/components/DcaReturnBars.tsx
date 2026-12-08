import { pct } from "../lib/backtests";

export function DcaReturnBars({ returns, bins }: { returns: number[]; bins: number }) {
  const low = Math.min(...returns), width = (Math.max(...returns) - low || 1) / bins;
  const counts = Array<number>(bins).fill(0);
  for (const value of returns) counts[Math.min(bins - 1, Math.floor((value - low) / width))]++;
  const maximum = Math.max(...counts, 1);
  return <div role="img" aria-label="Distribution of net 30-day returns" style={{
    display: "flex", gap: "4px", height: "60px", alignItems: "end", borderBottom: "1px solid var(--line-2)",
  }}>
    {counts.map((count, i) => <div key={i}
      title={pct(low+i*width) + " to " + pct(low+(i+1)*width) + ": " + count + " windows"}
      style={{ flex: 1, borderRadius: "2px", height: (100*count/maximum)+"%", background: "oklch(0.7 0.1 305 / 0.45)" }} />)}
  </div>;
}
