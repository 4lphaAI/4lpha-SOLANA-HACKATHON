"use client";
// Smart Switch (Regime Switch), in the style of 4lpha Base's explainers: ADX(14) on closed 4h candles picks the mode,
// a range runs Grid, a trend runs Arbitrage when 7-day funding is above 5 % a year and waits in USDC otherwise, and a
// switch needs 3 candles to agree. Rules from lib/agent/regime.ts (SWITCH_RULES, SWITCH_HONEST); prices and funding
// are an example on SOL.
import { SWITCH_HONEST } from "../../lib/agent/regime";
import { GuideShell, MONO, keyed, useTimeline, usd, type FeedItem, type GuideScene } from "./GuideShell";

type Mode = "read" | "grid" | "arb" | "usdc";
const T = { read: 0, grid: 1400, trend: 5200, arb: 7200, usdc: 9800, range: 11800, back: 13200 } as const;
const TOTAL = 15600, CANDLE = 600;

const SCENES: readonly GuideScene[] = [
  { t: T.read, title: "It reads SOL every 4 hours", body: "ADX(14) on closed 4h candles measures how strongly SOL is trending, not which way." },
  { t: T.grid, title: "A range runs Grid", body: "ADX below 20: SOL moves sideways, so the agent runs a grid of maker orders inside the range." },
  { t: T.trend, title: "A trend needs 3 candles to agree", body: "ADX climbs above 25. The agent waits for 3 closed candles above it before it switches, so one spike does not flip it." },
  { t: T.arb, title: "Trend with funding: it runs Arbitrage", body: "With 7-day funding above 5% a year, it closes the grid first, then holds spot and a short for funding. You sign each swap." },
  { t: T.usdc, title: "Trend without funding: it waits in USDC", body: "Funding falls under 5%. It closes Arbitrage and holds USDC instead of chasing the move." },
  { t: T.range, title: "Back to a range, back to Grid", body: "3 candles below 20 and the grid returns. " + SWITCH_HONEST },
];

const modeAt = (t: number): Mode => (t < T.grid ? "read" : t < T.arb ? "grid" : t < T.usdc ? "arb" : t < T.back ? "usdc" : "grid");
const MODE_TEXT: Record<Mode, string> = { read: "READING", grid: "GRID", arb: "ARBITRAGE", usdc: "USDC" };
const MODE_COLOR: Record<Mode, string> = { read: "var(--line-3)", grid: "var(--cat-grid)", arb: "var(--cat-yield)", usdc: "var(--ink-3)" };

const TREND: readonly (readonly [number, number])[] = [[T.trend, 0], [9600, 7.4], [T.range, 8.2], [T.back, 8.4], [TOTAL, 8.6]];
function priceAt(t: number): number {
  const range = 60 + Math.sin(t / 520) * 1.5 + Math.sin(t / 170) * 0.25;
  if (t < T.trend) return range;
  const settle = t > T.range ? Math.min(1, (t - T.range) / 1400) : 0;
  return 60 + Math.sin(T.trend / 520) * 1.5 + keyed(TREND, t, 0.25) + Math.sin(t / 380) * 0.9 * settle;
}
const ADX: readonly (readonly [number, number])[] = [
  [0, 16], [4800, 15], [5600, 23], [6000, 27], [7200, 31], [9800, 29], [11200, 23], [12000, 18.5], [13200, 15.5], [TOTAL, 16],
];
const adxAt = (t: number) => keyed(ADX, t, 0.3);
const FUNDING: readonly (readonly [number, number])[] = [[0, 6], [5200, 9], [8800, 8.6], [9800, 3], [TOTAL, 2.6]];
const fundingAt = (t: number) => keyed(FUNDING, t);

const VW = 700, VH = 300, X0 = 28, X1 = 452, RX = 492;
const xT = (t: number) => X0 + (t / TOTAL) * (X1 - X0);
const yP = (p: number) => 146 - (p - 57.6) * (106 / 12);
const yA = (a: number) => 264 - (a - 10) * (78 / 25);

/** Consecutive closed candles meeting the test, counted back from the last close before t (capped at 3). */
function agreeing(t: number, test: (adx: number) => boolean): number {
  let n = 0;
  for (let c = Math.floor(t / CANDLE) * CANDLE; c > 0 && n < 3; c -= CANDLE) {
    if (!test(adxAt(c))) break;
    n++;
  }
  return n;
}

export default function SwitchGuide() {
  const { e, playing, setPlaying, sceneIdx, jump } = useTimeline(TOTAL, SCENES);
  const mode = modeAt(e);
  const pts: string[] = [], adxPts: string[] = [];
  for (let t = 0; t <= e; t += 50) {
    pts.push(xT(t).toFixed(1) + "," + yP(priceAt(t)).toFixed(1));
    adxPts.push(xT(t).toFixed(1) + "," + yA(adxAt(t)).toFixed(1));
  }
  const segments: { from: number; to: number; m: Mode }[] = [];
  for (const [from, to] of [[T.read, T.grid], [T.grid, T.arb], [T.arb, T.usdc], [T.usdc, T.back], [T.back, TOTAL]] as const) {
    if (e > from) segments.push({ from, to: Math.min(e, to), m: modeAt(from) });
  }
  const adx = adxAt(e);
  const funding = fundingAt(e);
  const switches = [T.arb, T.usdc, T.back].filter((t) => e >= t).length;
  const confirm = e >= 5600 && e < T.arb ? { label: "CANDLES ABOVE 25", n: agreeing(e, (a) => a > 25) }
    : e >= 11800 && e < T.back ? { label: "CANDLES BELOW 20", n: agreeing(e, (a) => a < 20) } : null;
  const candles: number[] = [];
  for (let c = CANDLE; c <= e; c += CANDLE) candles.push(c);
  const gridLevels = (center: number) => [-2, -1, 0, 1, 2].map((k) => center + k * 0.9);
  const FEED: FeedItem[] = [
    { t: T.grid, tint: "var(--cat-grid-tint)", text: "Range · Grid on", sub: "ADX " + adxAt(T.grid).toFixed(0) + " below 20" },
    { t: T.arb, tint: "var(--cat-yield-tint)", text: "Switched to Arbitrage", sub: "grid closed first · 7d funding " + fundingAt(T.arb).toFixed(1) + "%" },
    { t: T.usdc, tint: "var(--warn-tint)", text: "Switched to USDC", sub: "7d funding " + fundingAt(T.usdc).toFixed(1) + "% under 5%" },
    { t: T.back, tint: "var(--cat-grid-tint)", text: "Range again · Grid on", sub: "3 candles below 20" },
  ];
  const feed = FEED.filter((f) => e >= f.t).slice(-2);
  const pulse = [T.arb, T.usdc, T.back].find((t) => e >= t && e < t + 700);
  return (
    <GuideShell meta="Smart Switch · SOL · Phoenix" playing={playing} setPlaying={setPlaying} scenes={SCENES} sceneIdx={sceneIdx} jump={jump}
      feed={feed} footer={["EXAMPLE · SOL-PERP", "ADX(14) ON 4H CANDLES", "RANGE < 20 · TREND > 25", "3 CANDLES TO SWITCH", "YOU SIGN EACH ARBITRAGE SWAP"]}>
      <svg viewBox={`0 0 ${VW} ${VH}`} role="img" aria-label="Smart Switch example on SOL">
        <text x={X0} y={22} style={{ ...MONO, fill: "var(--text-subtle)" }}>SOL PRICE</text>
        {segments.map((s) => (
          <g key={s.from}>
            <rect x={xT(s.from)} y={30} width={Math.max(0, xT(s.to) - xT(s.from))} height={124}
              fill={s.m === "arb" ? "var(--cat-yield-tint)" : s.m === "usdc" ? "var(--raised-3)" : "transparent"} opacity="0.7" />
            {s.m === "grid" ? gridLevels(s.from < T.arb ? 60 : priceAt(T.back) - 0.2).map((p) => (
              <line key={p} x1={xT(s.from)} x2={xT(s.to)} y1={yP(p)} y2={yP(p)} stroke="var(--cat-grid)" strokeDasharray="4 4" opacity="0.55" />
            )) : null}
            <rect x={xT(s.from)} y={160} width={Math.max(0, xT(s.to) - xT(s.from) - 1)} height={6} rx="2" fill={MODE_COLOR[s.m]} />
            {xT(s.to) - xT(s.from) > 50 ? (
              <text x={xT(s.from) + 4} y={44} style={{ ...MONO, fill: MODE_COLOR[s.m] }}>{MODE_TEXT[s.m]}</text>
            ) : null}
          </g>
        ))}
        <polyline points={pts.join(" ")} fill="none" stroke="var(--ink-1)" strokeWidth="1.8" strokeLinejoin="round" />
        <circle cx={xT(e)} cy={yP(priceAt(e))} r="4" fill="var(--ink-1)" />
        {pulse ? <circle cx={xT(e)} cy={yP(priceAt(e))} r={9 + ((e - pulse) / 700) * 24} fill="none" stroke={MODE_COLOR[mode]} strokeWidth="1.5" opacity={1 - (e - pulse) / 700} /> : null}

        <text x={X0} y={186} style={{ ...MONO, fill: "var(--text-subtle)" }}>ADX(14) · 4H</text>
        {[20, 25].map((a) => (
          <g key={a}>
            <line x1={X0} x2={X1} y1={yA(a)} y2={yA(a)} stroke={a === 20 ? "var(--cat-grid)" : "var(--cat-yield)"} strokeDasharray="3 5" opacity="0.8" />
            <text x={X1 - 2} y={yA(a) - 4} textAnchor="end" style={{ ...MONO, fill: a === 20 ? "var(--cat-grid)" : "var(--cat-yield)" }}>{a === 20 ? "20 · RANGE BELOW" : "25 · TREND ABOVE"}</text>
          </g>
        ))}
        {candles.map((c) => <circle key={c} cx={xT(c)} cy={yA(adxAt(c))} r="2.2" fill="var(--ink-3)" />)}
        <polyline points={adxPts.join(" ")} fill="none" stroke="var(--brand)" strokeWidth="1.6" strokeLinejoin="round" />
        <circle cx={xT(e)} cy={yA(adx)} r="3.5" fill="var(--brand)" />

        <line x1={RX - 12} x2={RX - 12} y1={14} y2={284} stroke="var(--line-1)" />
        <text x={RX} y={24} style={{ ...MONO, fill: "var(--text-subtle)" }}>MODE NOW</text>
        <text x={RX} y={52} className="qg-big" style={{ fill: MODE_COLOR[mode] }}>{MODE_TEXT[mode]}</text>
        <text x={RX} y={84} style={{ ...MONO, fill: "var(--text-subtle)" }}>ADX(14) · 4H</text>
        <text x={RX} y={102} style={{ ...MONO, fill: "var(--ink-1)" }}>{adx.toFixed(1)}{adx < 20 ? " · RANGE" : adx > 25 ? " · TREND" : " · NEITHER"}</text>
        <text x={RX} y={134} style={{ ...MONO, fill: "var(--text-subtle)" }}>7D FUNDING (EXAMPLE)</text>
        <text x={RX} y={152} style={{ ...MONO, fill: funding > 5 ? "var(--profit)" : "var(--ink-1)" }}>{funding.toFixed(1)}%/YR{funding > 5 ? " · ABOVE 5%" : " · UNDER 5%"}</text>
        <text x={RX} y={184} style={{ ...MONO, fill: "var(--text-subtle)" }}>{confirm ? confirm.label : "CONFIRMATION"}</text>
        <g>
          {[0, 1, 2].map((i) => (
            <rect key={i} x={RX + i * 26} y={194} width={20} height={8} rx="2" fill={confirm && i < confirm.n ? "var(--brand)" : "var(--raised-3)"} />
          ))}
          <text x={RX + 84} y={202} style={{ ...MONO, fill: "var(--ink-1)" }}>{confirm ? confirm.n + " / 3" : "-"}</text>
        </g>
        <text x={RX} y={234} style={{ ...MONO, fill: "var(--text-subtle)" }}>SWITCHES</text>
        <text x={RX} y={252} style={{ ...MONO, fill: "var(--ink-1)" }}>{switches} · CLOSES ONE MODE FIRST</text>
        <text x={RX} y={276} style={{ ...MONO, fill: "var(--text-subtle)" }}>PRICE {usd(priceAt(e))}</text>
      </svg>
    </GuideShell>
  );
}
