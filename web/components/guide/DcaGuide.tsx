"use client";
// Futures DCA, after 4lpha Base's DcaExplainer, rebuilt for a Phoenix round: a base order at market with a take profit
// and a stop on the whole position, add orders resting every 1 % on the losing side, exits re-priced to the average
// entry after each add, the take profit settling the round and the next round opening. Example long on SOL-PERP.
import { GuideShell, MONO, keyed, useTimeline, usd, type FeedItem, type GuideScene } from "./GuideShell";

const PER = 10, STEP = 1, TP = 2.5, SL = 10, LEV = 2;
const ORDERS = [
  { t: 1000, p: 60, kind: "base" as const },
  { t: 2400, p: 60 * (1 - STEP / 100), kind: "add" as const },
  { t: 3600, p: 60 * (1 - (2 * STEP) / 100), kind: "add" as const },
  { t: 4800, p: 60 * (1 - (3 * STEP) / 100), kind: "add" as const },
];
const QTY_ALL = ORDERS.reduce((a, o) => a + PER / o.p, 0);
const AVG_ALL = (ORDERS.length * PER) / QTY_ALL;
const TP_PRICE = AVG_ALL * (1 + TP / 100);
const SELL_AT = 8200, RESTART_AT = 9400, TOTAL = 11800, SPAN = 10800;
const RESTART_P = 60.6;
const KEYS: readonly (readonly [number, number])[] = [
  [0, 60.3], [1000, 60], [2400, ORDERS[1]!.p], [3600, ORDERS[2]!.p], [4800, ORDERS[3]!.p], [5500, 57.9],
  [SELL_AT, TP_PRICE], [8800, 60.35], [RESTART_AT, RESTART_P], [SPAN, 60.9],
];
const priceAt = (t: number) => keyed(KEYS, t, 0.12);

const SCENES: readonly GuideScene[] = [
  { t: 0, title: "You pick a side, a step and a take profit", body: "Example: long SOL-PERP at " + LEV + "x. Add orders wait every " + STEP + "% below the entry, the take profit is " + TP + "% and the stop " + SL + "%." },
  { t: 1000, title: "The base order opens the round", body: "One transaction opens the position at market and places a take profit and a stop loss on all of it." },
  { t: 2400, title: "Each " + STEP + "% drop fills an add order", body: "Add orders rest as maker orders on Phoenix. Each fill buys lower and pulls your average entry down." },
  { t: 4900, title: "The exits follow your average entry", body: "After every add the take profit moves to " + TP + "% above the new average entry, and the stop to " + SL + "% below it." },
  { t: SELL_AT, title: "Take profit settles the round", body: "The whole position closes at once. The fill, the fees and the result go in the activity log." },
  { t: RESTART_AT, title: "Then the next round opens", body: "After a short cooldown a new base order opens. A stop loss instead ends the agent. A short works the same way upside down." },
];

const VW = 700, VH = 292, X0 = 28, X1 = 452, RX = 492;
const xT = (t: number) => X0 + (Math.min(t, SPAN) / SPAN) * (X1 - X0);
const yP = (p: number) => 222 - (p - 57.4) * (182 / 4.2);
const ADD = "var(--cat-yield)";

export default function DcaGuide() {
  const { e, playing, setPlaying, sceneIdx, jump } = useTimeline(TOTAL, SCENES);
  const sold = e >= SELL_AT;
  const restarted = e >= RESTART_AT;
  const filled = ORDERS.filter((o) => e >= o.t);
  const open = sold ? (restarted ? [{ t: RESTART_AT, p: RESTART_P, kind: "base" as const }] : []) : filled;
  const qty = open.reduce((a, o) => a + PER / o.p, 0);
  const avg = open.length ? (open.length * PER) / qty : null;
  const tpP = avg ? avg * (1 + TP / 100) : null;
  const slP = avg ? avg * (1 - SL / 100) : null;
  const nextAdd = !sold && filled.length && filled.length < ORDERS.length ? ORDERS[filled.length]!.p : null;
  const et = Math.min(e, SPAN);
  const pts: string[] = [];
  for (let t = 0; t <= et; t += 60) pts.push(xT(t).toFixed(1) + "," + yP(priceAt(t)).toFixed(1));
  pts.push(xT(et).toFixed(1) + "," + yP(priceAt(et)).toFixed(1));
  const hx = xT(et), hy = yP(priceAt(et));
  const profit = QTY_ALL * (TP_PRICE - AVG_ALL);
  const FEED: FeedItem[] = [
    ...ORDERS.map((o, i) => ({ t: o.t, tint: o.kind === "base" ? "var(--live-tint)" : "var(--cat-yield-tint)",
      text: o.kind === "base" ? "Base order filled" : "Add order " + i + " filled", sub: (PER / o.p).toFixed(4) + " SOL at " + usd(o.p) })),
    { t: SELL_AT, tint: "var(--live-tint)", text: "Take profit · round closed", sub: "+" + usd(profit, 2) + " before fees · +" + TP + "% on " + usd(AVG_ALL) + " avg" },
    { t: RESTART_AT, tint: "var(--cat-yield-tint)", text: "Round 2 opened", sub: "base order at " + usd(RESTART_P) },
  ];
  const feed = FEED.filter((f) => e >= f.t).slice(-2);
  const pulse = FEED.find((f) => e >= f.t && e < f.t + 600);
  return (
    <GuideShell meta={"Futures DCA · SOL-PERP · Long " + LEV + "x"} playing={playing} setPlaying={setPlaying} scenes={SCENES} sceneIdx={sceneIdx} jump={jump}
      feed={feed} footer={["EXAMPLE · $" + PER + " NOTIONAL PER ORDER", "LONG OR SHORT", "UP TO 10 ADD ORDERS", "TP / STOP FROM THE AVERAGE ENTRY", "A STOP ENDS THE AGENT"]}>
      <svg viewBox={`0 0 ${VW} ${VH}`} role="img" aria-label="Futures DCA example on SOL-PERP">
        <text x={X0} y={24} style={{ ...MONO, fill: "var(--text-subtle)" }}>SOL-PERP · MARK</text>
        {ORDERS.map((o) => <line key={o.t} x1={xT(o.t)} x2={xT(o.t)} y1={40} y2={226} stroke="var(--line-1)" strokeDasharray="2 4" />)}
        <g style={{ opacity: avg ? 1 : 0, transition: "opacity .4s ease" }}>
          <g style={{ transform: `translateY(${tpP ? Math.max(yP(61.45), yP(tpP)) - yP(61) : 0}px)`, transition: "transform .6s var(--ease-out)" }}>
            <line x1={X0} x2={X1} y1={yP(61)} y2={yP(61)} stroke="var(--profit)" strokeWidth="1.5" />
            <text x={X1 - 2} y={yP(61) - 6} textAnchor="end" style={{ ...MONO, fill: "var(--profit)" }}>TP +{TP}%</text>
          </g>
          <g style={{ transform: `translateY(${avg ? yP(avg) - yP(59) : 0}px)`, transition: "transform .6s var(--ease-out)" }}>
            <line x1={X0} x2={X1} y1={yP(59)} y2={yP(59)} stroke="var(--line-3)" strokeDasharray="4 4" />
            <text x={X1 - 2} y={yP(59) - 6} textAnchor="end" style={{ ...MONO, fill: "var(--text-subtle)" }}>AVG ENTRY</text>
          </g>
        </g>
        {nextAdd ? (
          <g style={{ transform: `translateY(${yP(nextAdd) - yP(58)}px)`, transition: "transform .6s var(--ease-out)" }}>
            <line x1={X0} x2={X1} y1={yP(58)} y2={yP(58)} stroke={ADD} strokeDasharray="1 4" />
            <text x={X1 - 2} y={yP(58) + 14} textAnchor="end" style={{ ...MONO, fill: ADD }}>NEXT ADD −{STEP}%</text>
          </g>
        ) : null}
        <polyline points={pts.join(" ")} fill="none" stroke="var(--brand)" strokeWidth="1.8" strokeLinejoin="round" />
        {ORDERS.filter((o) => e >= o.t).map((o) => (
          <circle key={o.t} cx={xT(o.t)} cy={yP(o.p)} r="4.5" fill={o.kind === "base" ? "var(--ink-2)" : ADD} stroke="var(--surface-card)" strokeWidth="1.5" opacity={sold ? 0.45 : 1} />
        ))}
        {restarted ? <circle cx={xT(RESTART_AT)} cy={yP(RESTART_P)} r="4.5" fill="var(--ink-2)" stroke="var(--surface-card)" strokeWidth="1.5" /> : null}
        {sold ? (
          <g>
            <circle cx={xT(SELL_AT)} cy={yP(TP_PRICE)} r="5" fill="var(--profit)" stroke="var(--surface-card)" strokeWidth="1.5" />
            <text x={xT(SELL_AT)} y={yP(TP_PRICE) - 12} textAnchor="middle" style={{ ...MONO, fill: "var(--profit)" }}>TP</text>
          </g>
        ) : null}
        {pulse ? <circle cx={hx} cy={hy} r={9 + ((e - pulse.t) / 600) * 24} fill="none" stroke="var(--brand)" strokeWidth="1.5" opacity={1 - (e - pulse.t) / 600} /> : null}
        <circle cx={hx} cy={hy} r="4" fill="var(--brand)" />
        <g style={MONO}>
          <circle cx={X0 + 4} cy={258} r="4" fill="var(--ink-2)" /><text x={X0 + 14} y={262} style={{ fill: "var(--text-subtle)" }}>BASE ORDER</text>
          <circle cx={X0 + 114} cy={258} r="4" fill={ADD} /><text x={X0 + 124} y={262} style={{ fill: "var(--text-subtle)" }}>ADD ORDER</text>
          <circle cx={X0 + 214} cy={258} r="4" fill="var(--profit)" /><text x={X0 + 224} y={262} style={{ fill: "var(--text-subtle)" }}>TAKE PROFIT</text>
        </g>
        <line x1={RX - 12} x2={RX - 12} y1={14} y2={276} stroke="var(--line-1)" />
        <text x={RX} y={24} style={{ ...MONO, fill: "var(--text-subtle)" }}>POSITION</text>
        <text x={RX} y={52} className="qg-big">{qty.toFixed(4)}</text>
        <text x={RX} y={70} style={{ ...MONO, fill: "var(--text-muted)" }}>SOL · LONG {LEV}x</text>
        <text x={RX} y={102} style={{ ...MONO, fill: "var(--text-subtle)" }}>AVERAGE ENTRY</text>
        <text x={RX} y={120} style={{ ...MONO, fill: "var(--ink-1)" }}>{avg ? usd(avg) : "-"}</text>
        <text x={RX} y={152} style={{ ...MONO, fill: "var(--text-subtle)" }}>ORDERS FILLED</text>
        <rect x={RX} y={162} width={190} height={8} rx="2" fill="var(--raised-3)" />
        <rect x={RX} y={162} width={190 * (open.length / ORDERS.length)} height={8} rx="2" fill="var(--brand)" style={{ transition: "width .4s var(--ease-out)" }} />
        <text x={RX} y={188} style={{ ...MONO, fill: "var(--ink-1)" }}>{open.length} / {ORDERS.length} · BASE + {ORDERS.length - 1} ADDS</text>
        <text x={RX} y={220} style={{ ...MONO, fill: "var(--text-subtle)" }}>EXITS</text>
        <text x={RX} y={238} style={{ ...MONO, fill: sold && !restarted ? "var(--profit)" : "var(--ink-1)" }}>
          {sold && !restarted ? "CLOSED · +" + usd(profit) + " BEFORE FEES" : tpP && slP ? "TP " + usd(tpP) + " · STOP " + usd(slP) : "TP +" + TP + "% · STOP −" + SL + "%"}
        </text>
        <text x={RX} y={256} style={{ ...MONO, fill: "var(--text-subtle)" }}>{restarted ? "ROUND 2" : "FROM YOUR AVERAGE ENTRY"}</text>
      </svg>
    </GuideShell>
  );
}
