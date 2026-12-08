"use client";
// Grid, after 4lpha Base's GridLadderExplainer, on SOL-PERP and Phoenix: the price walks the whole ladder, down
// through three resting buys and back up through three sells. Each buy arms the sell one level above it, every fill
// leaves a marker on the tape, and the two stops sit outside the range. Sizes and prices are an example.
import { GuideShell, MONO, useTimeline, usd, type FeedItem, type GuideScene } from "./GuideShell";

type Side = "buy" | "sell";
const BUY = "var(--cat-lp)";
const SELL = "var(--warn)";
const QTY = 0.05;

const T = { ladder: 0, sides: 1700, fall: 2700, buy1: 3600, buy2: 4900, buy3: 6200, turn: 6900, sell1: 8400, sell2: 9700, sell3: 11000, stops: 12200 } as const;
const TOTAL = 14800;

const SCENES: readonly GuideScene[] = [
  { t: T.ladder, title: "Your range becomes a ladder", body: "You pick a lower and an upper price on SOL-PERP. The investment is split into limit orders across that range." },
  { t: T.sides, title: "Buys sit below, sells sit above", body: "The orders rest on Phoenix's order book as maker orders: buys under the price, sells over it." },
  { t: T.buy1, title: "The price falls into the first buy", body: "SOL trades down to $59.50. That buy fills and the agent places a sell one level up, at $60.50." },
  { t: T.buy2, title: "It keeps falling: $58.50 and $57.50 fill too", body: "Each level is bought on its own. Together they never use more than the investment you set." },
  { t: T.turn, title: "Every fill arms a sell one level up", body: "$60.50, $61.50 and $62.50 now wait above the three buys. The ladder is always two-sided." },
  { t: T.sell1, title: "The price turns and $60.50 fills", body: "One round trip closes: bought at $59.50, sold at $60.50. The spacing, minus fees, is the profit." },
  { t: T.sell2, title: "$61.50 and $62.50 fill on the way up", body: "Three round trips out of one swing. A price that moves sideways is what a grid works with." },
  { t: T.stops, title: "Stops sit outside the range", body: "If SOL breaks out past a stop, the agent closes the position and cancels its orders. Inside the range it re-arms and repeats." },
];

const LEVELS: readonly { p: number; side: Side }[] = [
  { p: 62.5, side: "sell" }, { p: 61.5, side: "sell" }, { p: 60.5, side: "sell" },
  { p: 59.5, side: "buy" }, { p: 58.5, side: "buy" }, { p: 57.5, side: "buy" },
];
const MID = 60;
const STOP_LO = 56, STOP_HI = 64;
const FILLED_AT: Record<string, number> = { "59.5": T.buy1, "58.5": T.buy2, "57.5": T.buy3, "60.5": T.sell1, "61.5": T.sell2, "62.5": T.sell3 };
const ARMED_AT: Record<string, number> = { "60.5": T.buy1 + 300, "61.5": T.buy2 + 300, "62.5": T.buy3 + 300 };
const FILLS: readonly { at: number; p: number; side: Side; text: string; sub: string }[] = [
  { at: T.buy1, p: 59.5, side: "buy", text: "Bought " + QTY + " SOL at $59.50", sub: "level 3 · maker" },
  { at: T.buy2, p: 58.5, side: "buy", text: "Bought " + QTY + " SOL at $58.50", sub: "level 2 · maker" },
  { at: T.buy3, p: 57.5, side: "buy", text: "Bought " + QTY + " SOL at $57.50", sub: "level 1 · maker" },
  { at: T.sell1, p: 60.5, side: "sell", text: "Sold " + QTY + " SOL at $60.50", sub: "round trip · +$0.05" },
  { at: T.sell2, p: 61.5, side: "sell", text: "Sold " + QTY + " SOL at $61.50", sub: "round trip · +$0.05" },
  { at: T.sell3, p: 62.5, side: "sell", text: "Sold " + QTY + " SOL at $62.50", sub: "round trip · +$0.05" },
];

const VW = 700, VH = 300, X0 = 66, X1 = 540, N = 150, SAMPLE = 98;
const PLO = 55.4, PHI = 64.6;
const y = (p: number) => 280 - ((p - PLO) / (PHI - PLO)) * 262;
const xAt = (i: number) => X0 + (i * (X1 - X0)) / (N - 1);
const KEYS = [0, T.fall, T.buy1, T.buy2, T.buy3, T.turn, T.sell1, T.sell2, T.sell3, TOTAL];
const VALS = [60.2, 60.15, 59.45, 58.45, 57.45, 57.6, 60.55, 61.55, 62.6, 62.75];
const ease = (u: number) => u * u * (3 - 2 * u);
function priceAt(ms: number): number {
  const t = Math.max(0, Math.min(TOTAL, ms));
  let base = VALS[VALS.length - 1] as number;
  for (let i = 1; i < KEYS.length; i++) {
    const k0 = KEYS[i - 1] as number, k1 = KEYS[i] as number;
    if (t <= k1) {
      const v0 = VALS[i - 1] as number, v1 = VALS[i] as number;
      base = v0 + (v1 - v0) * ease(k1 === k0 ? 1 : (t - k0) / (k1 - k0));
      break;
    }
  }
  const s = t / 1000;
  return base + Math.sin(s * 4.4) * 0.05 + Math.sin(s * 1.7) * 0.09 + Math.sin(s * 9.3) * 0.025;
}
const markerX = (now: number, at: number) => xAt(N - 1 - (now - at) / SAMPLE);

export default function GridGuide() {
  const { e, playing, setPlaying, sceneIdx, jump } = useTimeline(TOTAL, SCENES);
  const pts: string[] = [];
  for (let i = 0; i < N; i++) pts.push(xAt(i).toFixed(1) + "," + y(priceAt(e - (N - 1 - i) * SAMPLE)).toFixed(1));
  const headY = y(priceAt(e));
  const trips = [T.sell1, T.sell2, T.sell3].filter((t) => e >= t).length;
  const flash = FILLS.find((f) => e >= f.at && e < f.at + 700);
  const sides = e > T.sides ? 1 : 0;
  const stops = e > T.stops - 400 ? 1 : 0.35;
  const feed: FeedItem[] = FILLS.filter((f) => e >= f.at).slice(-3)
    .map((f) => ({ t: f.at, text: f.text, sub: f.sub, tint: f.side === "buy" ? "var(--cat-lp-tint)" : "var(--warn-tint)" }));
  return (
    <GuideShell meta="Grid · SOL-PERP · Phoenix" playing={playing} setPlaying={setPlaying} scenes={SCENES} sceneIdx={sceneIdx} jump={jump}
      feed={feed} footer={["EXAMPLE · RANGE $56 - $64 · SPACING $1", <>ROUND TRIPS <b>{trips}</b></>,
        <>REALIZED <b className="qg-profit">+{usd(trips * QTY)}</b> BEFORE FEES</>, "MAKER ORDERS", "STOPS OUTSIDE THE RANGE"]}>
      <svg viewBox={`0 0 ${VW} ${VH}`} role="img" aria-label="Grid example on SOL-PERP">
        <rect x={X0} y={y(STOP_HI)} width={X1 - X0 + 8} height={y(MID) - y(STOP_HI)} fill="var(--warn-tint)" style={{ opacity: sides, transition: "opacity .6s ease" }} />
        <rect x={X0} y={y(MID)} width={X1 - X0 + 8} height={y(STOP_LO) - y(MID)} fill="var(--cat-lp-tint)" style={{ opacity: sides, transition: "opacity .6s ease" }} />
        <text x={X0 + 6} y={y(62.5) - 10} style={{ ...MONO, fill: SELL, opacity: sides }}>SELLS</text>
        <text x={X0 + 6} y={y(57.5) + 20} style={{ ...MONO, fill: BUY, opacity: sides }}>BUYS</text>
        {[STOP_HI, STOP_LO].map((p) => (
          <g key={p} style={{ opacity: stops, transition: "opacity .6s ease" }}>
            <line x1={X0} y1={y(p)} x2={X1 + 8} y2={y(p)} stroke="var(--loss)" strokeWidth="1.4" strokeDasharray="2 5" />
            <text x={X1 + 18} y={y(p) + 4} style={{ ...MONO, fill: "var(--loss)" }}>{usd(p, 0)} STOP</text>
          </g>
        ))}
        {LEVELS.map((lv, i) => {
          const filled = e >= (FILLED_AT[String(lv.p)] ?? Infinity);
          const armed = !filled && e >= (ARMED_AT[String(lv.p)] ?? Infinity);
          const c = lv.side === "buy" ? BUY : SELL;
          return (
            <g key={lv.p} style={{ opacity: e > 120 + i * 90 ? 1 : 0, transition: "opacity .5s ease" }}>
              <line x1={X0} y1={y(lv.p)} x2={X1 + 8} y2={y(lv.p)} stroke={c} strokeLinecap="round"
                strokeWidth={filled ? 2.6 : armed ? 2.2 : 1.6} strokeDasharray={filled ? undefined : armed ? "10 5" : "6 6"} opacity={filled || armed ? 1 : 0.55} />
              <text x={X1 + 18} y={y(lv.p) + 4} style={{ ...MONO, fill: c }}>{usd(lv.p)}{filled ? " FILLED" : armed ? " ARMED" : ""}</text>
            </g>
          );
        })}
        <polyline points={pts.join(" ")} fill="none" stroke="var(--ink-1)" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />
        {FILLS.map((f) => {
          const x = markerX(e, f.at);
          if (e < f.at || x < X0) return null;
          const c = f.side === "buy" ? BUY : SELL;
          return (
            <g key={f.at}>
              <circle cx={x} cy={y(f.p)} r={5.5} fill={c} stroke="var(--surface-card)" strokeWidth="2" />
              <text x={x} y={f.side === "buy" ? y(f.p) + 20 : y(f.p) - 12} textAnchor="middle" style={{ ...MONO, fill: c }}>{f.side === "buy" ? "BUY" : "SELL"}</text>
            </g>
          );
        })}
        {flash ? <circle cx={X1} cy={headY} r={9 + ((e - flash.at) / 700) * 24} fill="none" stroke={flash.side === "buy" ? BUY : SELL} strokeWidth="1.5" opacity={1 - (e - flash.at) / 700} /> : null}
        <circle cx={X1} cy={headY} r="4.5" fill="var(--ink-1)" />
        <circle cx={X1} cy={headY} r="11" fill="none" stroke="var(--line-3)" />
        {e >= T.sell1 ? (
          <g>
            <line x1={X0 + 22} y1={y(59.5)} x2={X0 + 22} y2={y(60.5)} stroke="var(--profit)" strokeWidth="2" />
            <text x={X0 + 30} y={(y(59.5) + y(60.5)) / 2 + 4} style={{ ...MONO, fill: "var(--profit)" }}>+$0.05 first round trip</text>
          </g>
        ) : null}
      </svg>
    </GuideShell>
  );
}
