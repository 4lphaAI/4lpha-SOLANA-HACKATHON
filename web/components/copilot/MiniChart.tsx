import { useId } from "react";

/** Price line with a soft area under it. Points come from code (plane candles), oldest first. */
export function Sparkline({ points, height = 72, tone }: { points: number[]; height?: number; tone?: "profit" | "loss" | "muted" }) {
  const gid = useId().replace(/:/g, "");
  if (points.length < 2) return <div className="mc-empty" style={{ height }}>Not enough price data</div>;
  const w = 300;
  const h = height;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const pad = 4;
  const xy = points.map((p, i) => [(i / (points.length - 1)) * w, pad + (1 - (p - min) / span) * (h - pad * 2)] as const);
  const line = xy.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const area = `${line} L${w},${h} L0,${h} Z`;
  const t = tone ?? (points.at(-1)! >= points[0]! ? "profit" : "loss");
  const color = t === "profit" ? "var(--profit)" : t === "loss" ? "var(--loss)" : "var(--ink-3)";
  const last = xy.at(-1)!;
  return (
    <svg className="mc-spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" width="100%" height={h} role="img" aria-label="Price chart">
      <defs>
        <linearGradient id={`g${gid}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.28" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#g${gid})`} />
      <path d={line} fill="none" stroke={color} strokeWidth="1.6" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
      <circle cx={last[0]} cy={last[1]} r="2.6" fill={color} />
    </svg>
  );
}

/** Vertical bars for by-year figures (fractions, 0.12 = 12 %). Negative bars point down in red. */
export function YearBars({ data, height = 64 }: { data: Array<{ label: string; value: number; text: string }>; height?: number }) {
  if (!data.length) return null;
  const hi = Math.max(...data.map((d) => Math.abs(d.value)), 0.0001);
  const hasNeg = data.some((d) => d.value < 0);
  const zone = hasNeg ? height / 2 : height;
  return (
    <div className="mc-bars" style={{ height: height + 34 }} role="img" aria-label="Figures by year">
      {data.map((d) => {
        const bh = Math.max(2, Math.round((Math.abs(d.value) / hi) * (zone - 4)));
        return (
          <div key={d.label} className="mc-bars__col">
            <span className={`mc-bars__val ${d.value < 0 ? "fl-num--loss" : d.value > 0 ? "fl-num--profit" : ""}`}>{d.text}</span>
            <div className="mc-bars__track" style={{ height }}>
              <div
                className={`mc-bars__bar${d.value < 0 ? " mc-bars__bar--neg" : ""}`}
                style={hasNeg ? (d.value < 0 ? { top: zone, height: bh } : { bottom: zone, height: bh }) : { bottom: 0, height: bh }}
              />
              {hasNeg && <div className="mc-bars__zero" style={{ top: zone }} />}
            </div>
            <span className="mc-bars__label">{d.label}</span>
          </div>
        );
      })}
    </div>
  );
}
