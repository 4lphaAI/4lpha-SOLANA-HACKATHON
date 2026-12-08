import type { CSSProperties } from "react";
import type { BackgroundId } from "@/lib/copilot/backgrounds";
import styles from "./SigmaBackdrop.module.css";

// Decorative only: no numbers, prices or claims. The feed lines say what Sigma does, never what it earned.
const FEED_LINES = [
  "✓ FUNDING CHECKED",
  "→ READING SOL-PERP MARK",
  "✓ GRID RANGE VALIDATED",
  "→ WAITING FOR YOUR SIGNATURE",
  "✓ BUFFER KEPT",
  "→ EXPLAINING FUNDING",
  "✓ DRAFT VALIDATED",
  "→ COMPARING STRATEGIES",
  "→ CHECKING STOP RULE",
  "✓ NOTHING SIGNED",
  "→ READING PHOENIX MARKETS",
  "✓ HISTORY LABELLED",
];
const FEED_ROWS = Array.from({ length: 15 }, (_, i) => {
  const k = (i * 3) % FEED_LINES.length;
  const line = [...FEED_LINES.slice(k), ...FEED_LINES.slice(0, k)].join("  ·  ") + "  ·  ";
  return line.repeat(3);
});

// x and y are percentages of the pane; CSS snaps them to the 16 px grid.
const PIXELS: Array<{ x: number; y: number; tone: "lime" | "teal"; ring?: boolean }> = [
  { x: 5, y: 12, tone: "lime" },
  { x: 8, y: 15, tone: "teal" },
  { x: 12, y: 23, tone: "lime", ring: true },
  { x: 84, y: 12, tone: "teal" },
  { x: 87, y: 17, tone: "lime" },
  { x: 93, y: 27, tone: "teal", ring: true },
  { x: 7, y: 53, tone: "lime" },
  { x: 4, y: 59, tone: "teal", ring: true },
  { x: 92, y: 55, tone: "lime" },
  { x: 95, y: 61, tone: "teal" },
  { x: 20, y: 78, tone: "lime", ring: true },
  { x: 80, y: 84, tone: "teal" },
  { x: 15, y: 90, tone: "lime" },
  { x: 87, y: 88, tone: "lime", ring: true },
];

const CIRCUIT_LEFT = ["M0 190 H170 L230 250 H430", "M0 310 H110 L170 370 H340", "M0 520 H200 L260 460 H410", "M0 640 H80 L140 580 H310", "M0 110 H60 L100 150 H250"];
const mirror = (d: string) => d.replace(/([MHL])([\d.]+)( [\d.]+)?/g, (_, c: string, x: string, y?: string) => `${c}${1200 - Number(x)}${y ?? ""}`);
const CIRCUIT = [...CIRCUIT_LEFT, ...CIRCUIT_LEFT.map(mirror)].map((d) => {
  const m = [...d.matchAll(/([MHL])([\d.]+)(?: ([\d.]+))?/g)];
  const y = [...m].reverse().find((c) => c[3] !== undefined)?.[3] ?? "0";
  return { d, endX: m[m.length - 1][2], endY: y };
});

const STARS = [
  [8, 12], [22, 9], [35, 16], [63, 11], [78, 18], [91, 13], [15, 26], [84, 30], [5, 37], [94, 39],
];

const v = (o: Record<string, string | number>) => o as CSSProperties;

/**
 * One full-pane decorative background. Pure CSS motion (no timers), paused with `still`, and off for
 * visitors who prefer reduced motion. It sits behind the chat and never takes pointer events.
 */
export function SigmaBackdrop({ id, still = false }: { id: BackgroundId; still?: boolean }) {
  return (
    <div className={`${styles.bd} ${styles[`k_${id}`]}${still ? ` ${styles.still}` : ""}`} aria-hidden="true" data-backdrop={id}>
      {id === "void" && <span className={styles.halo} />}
      {id === "feed" && (
        <span className={styles.feed}>
          {FEED_ROWS.map((text, i) => (
            <span key={i} className={i % 2 ? styles.rowR : styles.rowL} style={v({ "--i": i, "--dur": `${140 + (i % 4) * 25}s` })}>
              {text}
            </span>
          ))}
        </span>
      )}
      {id === "pixel" && (
        <>
          <span className={styles.dots} />
          {PIXELS.map((p, i) => (
            <span key={i} className={`${styles.px} ${p.tone === "teal" ? styles.pxTeal : ""} ${p.ring ? styles.pxRing : ""}`} style={v({ "--x": p.x, "--y": p.y, "--n": i })} />
          ))}
        </>
      )}
      {id === "aurora" && (
        <>
          <span className={`${styles.blob} ${styles.blobLime}`} />
          <span className={`${styles.blob} ${styles.blobTeal}`} />
          <span className={`${styles.blob} ${styles.blobDeep}`} />
        </>
      )}
      {id === "circuit" && (
        <svg className={styles.circuit} viewBox="0 0 1200 760" preserveAspectRatio="xMidYMid slice">
          {CIRCUIT.map((c, i) => (
            <path key={`t${i}`} d={c.d} className={styles.trace} />
          ))}
          {CIRCUIT.map((c, i) => (
            <path key={`p${i}`} d={c.d} className={styles.pulse} style={v({ "--n": i })} />
          ))}
          {CIRCUIT.map((c, i) => (
            <circle key={`n${i}`} cx={c.endX} cy={c.endY} r="3.5" className={styles.node} />
          ))}
        </svg>
      )}
      {id === "horizon" && (
        <>
          {STARS.map(([x, y], i) => (
            <span key={i} className={styles.star} style={v({ left: `${x}%`, top: `${y}%`, "--n": i })} />
          ))}
          <span className={styles.line} />
          <span className={styles.floorBox}>
            <span className={styles.floor} />
          </span>
        </>
      )}
    </div>
  );
}
