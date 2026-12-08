"use client";
// The frame every quick-guide animation shares, after 4lpha Base's explainers (components/explainers in 4lpha-BASE):
// a looping timeline driven by requestAnimationFrame, a header with Pause and Play, the drawing, a short feed of
// what just happened, the current step and a progress bar of clickable steps, and a footer of facts. The figures in
// each guide are an example on SOL, never a forecast.
import { useEffect, useRef, useState, type ReactNode } from "react";

export interface GuideScene {
  readonly t: number;
  readonly title: string;
  readonly body: string;
}

/** A looping clock in milliseconds, with Pause, Play and a jump to a step. */
export function useTimeline(total: number, scenes: readonly GuideScene[]) {
  const [e, setE] = useState(0);
  const [playing, setPlaying] = useState(true);
  const st = useRef({ e: 0, last: 0, playing: true });
  useEffect(() => {
    st.current.playing = playing;
  }, [playing]);
  useEffect(() => {
    let raf = 0;
    const loop = (ts: number) => {
      const s = st.current;
      const dt = s.last ? Math.min(64, ts - s.last) : 16;
      s.last = ts;
      if (s.playing) s.e = (s.e + dt) % total;
      setE(s.e);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [total]);
  const sceneIdx = scenes.reduce((acc, s, i) => (e >= s.t ? i : acc), 0);
  const jump = (i: number) => {
    const t = (scenes[i]?.t ?? 0) + 1;
    st.current.e = t;
    setE(t);
  };
  return { e, playing, setPlaying, sceneIdx, jump };
}

/** Eased value along key frames [t, v]; the wobble is zero on every key, so fills land exactly on their level. */
export function keyed(keys: readonly (readonly [number, number])[], t: number, wobble = 0): number {
  let k = 0;
  while (k < keys.length - 2 && t > (keys[k + 1] as readonly [number, number])[0]) k++;
  const [t0, v0] = keys[k] as readonly [number, number];
  const [t1, v1] = keys[k + 1] as readonly [number, number];
  const u = Math.max(0, Math.min(1, (t - t0) / (t1 - t0 || 1)));
  return v0 + (v1 - v0) * ((1 - Math.cos(u * Math.PI)) / 2) + Math.sin(t * 0.011) * wobble * Math.sin(u * Math.PI);
}

export interface FeedItem {
  readonly t: number;
  readonly text: string;
  readonly sub: string;
  /** A design token for the chip's tint. */
  readonly tint: string;
}

export function GuideShell({ meta, playing, setPlaying, scenes, sceneIdx, jump, feed, footer, children }: {
  meta: string;
  playing: boolean;
  setPlaying: (f: (p: boolean) => boolean) => void;
  scenes: readonly GuideScene[];
  sceneIdx: number;
  jump: (i: number) => void;
  feed: readonly FeedItem[];
  footer: readonly ReactNode[];
  children: ReactNode;
}) {
  const scene = scenes[sceneIdx] as GuideScene;
  return (
    <section className="qg-shell">
      <div className="qg-shell__head">
        <span className="qg-shell__title">How this agent works</span>
        <div className="qg-shell__meta">
          <span>{meta}</span>
          <button type="button" className="qg-shell__play" onClick={() => setPlaying((p) => !p)}>{playing ? "Pause" : "Play"}</button>
        </div>
      </div>
      <div className="qg-shell__visual">{children}</div>
      <div className="qg-shell__feed" aria-live="off">
        {feed.map((f) => (
          <span key={f.t} className="qg-chip" style={{ background: f.tint, borderColor: f.tint }}>
            {f.text}<span>{f.sub}</span>
          </span>
        ))}
      </div>
      <div className="qg-shell__step">
        <span className="qg-eyebrow">STEP {sceneIdx + 1} / {scenes.length}</span>
        <span className="qg-shell__steptitle">{scene.title}</span>
        <p>{scene.body}</p>
      </div>
      <div className="qg-shell__bar" style={{ gridTemplateColumns: `repeat(${scenes.length},1fr)` }}>
        {scenes.map((s, i) => (
          <button key={s.t} type="button" onClick={() => jump(i)} title={s.title} aria-label={"Step " + (i + 1) + ": " + s.title}
            className={i === sceneIdx ? "on" : undefined} />
        ))}
      </div>
      <div className="qg-shell__foot">{footer.map((f, i) => <span key={i}>{f}</span>)}</div>
    </section>
  );
}

/** "$59.50" */
export const usd = (v: number, digits = 2) => "$" + v.toFixed(digits);
export const MONO = { font: "var(--type-mono-xs)" } as const;
