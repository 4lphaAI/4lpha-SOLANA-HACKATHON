"use client";
// Arbitrage (Neutral Carry), in the style of 4lpha Base's explainers: the owner's USDC is split into a buffer and spot
// SOL (the owner signs the swap), the agent shorts the same size on SOL-PERP, the price moves while the two legs
// cancel, funding settles hourly, the buffer guards the short, and negative funding hands the exit to the owner. The
// funding rate is an example, not a forecast (CLAUDE.md, "Honest numbers").
import { GuideShell, MONO, keyed, useTimeline, usd, type FeedItem, type GuideScene } from "./GuideShell";

const AMOUNT = 10, BUFFER = 0.2, P0 = 60, RATE = 0.1;
const SPOT_USDC = AMOUNT * (1 - BUFFER);
const QTY = SPOT_USDC / P0;
const T = { split: 0, swap: 1400, hedge: 2600, move: 3400, funding: 6600, buffer: 8600, negative: 10200 } as const;
const TOTAL = 13200;
/** The animation's days: 7 days between the hedge and negative funding. */
const MS_PER_HOUR = (T.negative - T.hedge) / (7 * 24);
const PER_HOUR = (SPOT_USDC * RATE) / (365 * 24);

const SCENES: readonly GuideScene[] = [
  { t: T.split, title: "You deposit USDC and pick a safety level", body: "Example: 10 USDC on SOL at Standard. 20% stays as a USDC buffer, the rest becomes spot SOL." },
  { t: T.swap, title: "You sign the swap to spot SOL", body: "Your wallet signs a USDC to SOL swap inside your own Phoenix account. The agent never signs a swap." },
  { t: T.hedge, title: "The agent shorts the same size", body: "It opens a short on SOL-PERP of the same size, with no leverage. The spot and the short now cancel out." },
  { t: T.move, title: "SOL moves, your value barely does", body: "When SOL rises the spot gains what the short loses, and the reverse. Price direction stops mattering." },
  { t: T.funding, title: "The short collects funding every hour", body: "When the perp trades above the index, longs pay shorts. Funding settles hourly into your Phoenix account." },
  { t: T.buffer, title: "The buffer keeps the short safe", body: "The USDC buffer covers a SOL rise of about 25% at Standard. The agent rebalances before Phoenix would sell collateral." },
  { t: T.negative, title: "Negative funding: it holds and asks you", body: "If funding turns negative, the agent keeps the hedge and asks you to stop. Stop closes the short, you sign the swap back, then withdraw." },
];

const KEYS: readonly (readonly [number, number])[] = [
  [0, P0], [T.hedge, P0], [4700, 63.6], [6500, 57.2], [8300, 60.4], [10200, 61.2], [11800, 59.6], [TOTAL, 60.2],
];
const priceAt = (t: number) => keyed(KEYS, t, 0.18);
function fundingAt(t: number): number {
  if (t <= T.hedge) return 0;
  const up = (Math.min(t, T.negative) - T.hedge) / MS_PER_HOUR;
  const down = t > T.negative ? (t - T.negative) / MS_PER_HOUR : 0;
  return up * PER_HOUR - down * PER_HOUR * 0.6;
}

const VW = 700, VH = 300, X0 = 28, X1 = 452, RX = 492;
const xT = (t: number) => X0 + (t / TOTAL) * (X1 - X0);
const yP = (p: number) => 132 - (p - 56.5) * (92 / 8);
const yV = (v: number) => 222 - v * (40 / 0.5);
const SPOT = "var(--profit)";
const SHORT = "var(--warn)";

export default function ArbitrageGuide() {
  const { e, playing, setPlaying, sceneIdx, jump } = useTimeline(TOTAL, SCENES);
  const hedged = e >= T.hedge;
  const swapped = e >= T.swap;
  const neg = e >= T.negative;
  const price = priceAt(e);
  const pricePts: string[] = [], spotPts: string[] = [], shortPts: string[] = [], netPts: string[] = [];
  for (let t = 0; t <= e; t += 60) {
    const p = priceAt(t);
    pricePts.push(xT(t).toFixed(1) + "," + yP(p).toFixed(1));
    if (t >= T.hedge) {
      spotPts.push(xT(t).toFixed(1) + "," + yV(QTY * (p - P0)).toFixed(1));
      shortPts.push(xT(t).toFixed(1) + "," + yV(-QTY * (p - P0)).toFixed(1));
      netPts.push(xT(t).toFixed(1) + "," + yV(fundingAt(t)).toFixed(1));
    }
  }
  const funding = fundingAt(e);
  const day = hedged ? Math.min(7, Math.floor((Math.min(e, T.negative) - T.hedge) / (MS_PER_HOUR * 24)) + 1) : 0;
  const hourMs = MS_PER_HOUR * 8;
  const tickAge = hedged ? (e - T.hedge) % hourMs : Infinity;
  const FEED: FeedItem[] = [
    { t: T.split, tint: "var(--cat-yield-tint)", text: "Deposit split", sub: usd(AMOUNT * BUFFER) + " buffer · " + usd(SPOT_USDC) + " for spot" },
    { t: T.swap, tint: "var(--live-tint)", text: "You signed the swap", sub: QTY.toFixed(4) + " SOL spot at " + usd(P0) },
    { t: T.hedge, tint: "var(--warn-tint)", text: "Short opened", sub: QTY.toFixed(4) + " SOL-PERP · 1x" },
    { t: T.funding, tint: "var(--live-tint)", text: "Hourly funding", sub: "longs pay shorts" },
    { t: T.negative, tint: "var(--warn-tint)", text: "Funding turned negative", sub: "the agent holds and asks you to stop" },
  ];
  const feed = FEED.filter((f) => e >= f.t).slice(-2);
  return (
    <GuideShell meta="Arbitrage · SOL · Phoenix" playing={playing} setPlaying={setPlaying} scenes={SCENES} sceneIdx={sceneIdx} jump={jump}
      feed={feed} footer={["EXAMPLE · 10 USDC · STANDARD 20%", "NO LEVERAGE", "FUNDING SETTLES HOURLY", "EXAMPLE RATE 10%/YR, NOT A FORECAST", "YOU SIGN EVERY SWAP"]}>
      <svg viewBox={`0 0 ${VW} ${VH}`} role="img" aria-label="Arbitrage example on SOL">
        <text x={X0} y={24} style={{ ...MONO, fill: "var(--text-subtle)" }}>SOL PRICE</text>
        <text x={X1} y={24} textAnchor="end" style={{ ...MONO, fill: "var(--ink-1)" }}>{usd(price)}</text>
        <line x1={X0} x2={X1} y1={yP(P0)} y2={yP(P0)} stroke="var(--line-2)" strokeDasharray="3 5" />
        <polyline points={pricePts.join(" ")} fill="none" stroke="var(--ink-1)" strokeWidth="1.8" strokeLinejoin="round" />
        <circle cx={xT(e)} cy={yP(price)} r="4" fill="var(--ink-1)" />
        {e >= T.buffer - 200 ? (
          <text x={X0 + 4} y={44} style={{ ...MONO, fill: "var(--cat-yield)" }}>↑ BUFFER COVERS A RISE TO {usd(P0 * 1.25, 0)} (+25%)</text>
        ) : null}

        <text x={X0} y={160} style={{ ...MONO, fill: "var(--text-subtle)" }}>CHANGE IN VALUE (USDC)</text>
        <line x1={X0} x2={X1} y1={yV(0)} y2={yV(0)} stroke="var(--line-2)" />
        <polyline points={spotPts.join(" ")} fill="none" stroke={SPOT} strokeWidth="1.4" opacity="0.8" />
        <polyline points={shortPts.join(" ")} fill="none" stroke={SHORT} strokeWidth="1.4" opacity="0.8" />
        <polyline points={netPts.join(" ")} fill="none" stroke="var(--ink-1)" strokeWidth="2.4" strokeLinejoin="round" />
        {hedged && tickAge < 260 ? (
          <circle cx={xT(e)} cy={yV(funding)} r={4 + (tickAge / 260) * 12} fill="none" stroke={neg ? "var(--loss)" : "var(--profit)"} opacity={1 - tickAge / 260} />
        ) : null}
        <g style={MONO}>
          <rect x={X0} y={274} width="10" height="3" fill={SPOT} /><text x={X0 + 16} y={279} style={{ fill: "var(--text-subtle)" }}>SPOT</text>
          <rect x={X0 + 70} y={274} width="10" height="3" fill={SHORT} /><text x={X0 + 86} y={279} style={{ fill: "var(--text-subtle)" }}>SHORT</text>
          <rect x={X0 + 150} y={273} width="10" height="4" fill="var(--ink-1)" /><text x={X0 + 166} y={279} style={{ fill: "var(--text-subtle)" }}>BOTH TOGETHER</text>
        </g>

        <line x1={RX - 12} x2={RX - 12} y1={14} y2={284} stroke="var(--line-1)" />
        <text x={RX} y={24} style={{ ...MONO, fill: "var(--text-subtle)" }}>YOUR PHOENIX ACCOUNT</text>
        <rect x={RX} y={36} width={190} height={10} rx="2" fill="var(--raised-3)" />
        <rect x={RX} y={36} width={190 * BUFFER} height={10} rx="2" fill="var(--cat-yield)" />
        <rect x={RX + 190 * BUFFER + 2} y={36} width={(190 - 190 * BUFFER - 2) * (swapped ? 1 : 0)} height={10} rx="2" fill={SPOT} style={{ transition: "width .6s var(--ease-out)" }} />
        <text x={RX} y={62} style={{ ...MONO, fill: "var(--cat-yield)" }}>BUFFER {usd(AMOUNT * BUFFER)}</text>
        <text x={RX + 190} y={62} textAnchor="end" style={{ ...MONO, fill: swapped ? SPOT : "var(--text-subtle)" }}>{swapped ? "SPOT " + QTY.toFixed(4) + " SOL" : "USDC " + usd(SPOT_USDC)}</text>
        <text x={RX} y={96} style={{ ...MONO, fill: "var(--text-subtle)" }}>SHORT SOL-PERP</text>
        <text x={RX} y={114} style={{ ...MONO, fill: hedged ? SHORT : "var(--text-subtle)" }}>{hedged ? "−" + QTY.toFixed(4) + " SOL · 1x" : "not open"}</text>
        <text x={RX} y={146} style={{ ...MONO, fill: "var(--text-subtle)" }}>NET SOL EXPOSURE</text>
        <text x={RX} y={164} style={{ ...MONO, fill: "var(--ink-1)" }}>{hedged ? "0.0000 SOL · HEDGED" : swapped ? QTY.toFixed(4) + " SOL" : "-"}</text>
        <text x={RX} y={196} style={{ ...MONO, fill: "var(--text-subtle)" }}>FUNDING {hedged ? "· DAY " + day : ""}</text>
        <text x={RX} y={222} className="qg-big" style={{ fill: neg ? "var(--loss)" : funding > 0 ? "var(--profit)" : "var(--ink-1)" }}>{(funding >= 0 ? "+" : "") + funding.toFixed(4)}</text>
        <text x={RX} y={240} style={{ ...MONO, fill: "var(--text-muted)" }}>USDC{neg ? " · NEGATIVE NOW" : ""}</text>
        <text x={RX} y={266} style={{ ...MONO, fill: neg ? "var(--warn)" : "var(--text-subtle)" }}>{neg ? "WAITING FOR YOUR STOP" : hedged ? "AGENT RUNNING" : "SETTING UP"}</text>
      </svg>
    </GuideShell>
  );
}
