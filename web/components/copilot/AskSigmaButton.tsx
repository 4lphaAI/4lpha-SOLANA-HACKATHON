"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type React from "react";
import { petStateFor } from "@/lib/copilot/pet";
import { CopilotPanel, type CopilotPanelContext } from "./CopilotPanel";
import { SigmaPet } from "./SigmaPet";
import styles from "./AskSigmaButton.module.css";

type Props = {
  context: CopilotPanelContext;
  label?: string;
  /** Kept for older call sites; the launcher ignores them now. */
  className?: string;
  style?: React.CSSProperties;
};

type DragPos = { left: number; bottom: number };

/** Event a page button dispatches to open Sigma with a question: `sigma:ask` with `{ text }`. */
export const SIGMA_ASK_EVENT = "sigma:ask";

/** Opens the floating Sigma panel and sends the question (used by "Ask Copilot" buttons). */
export function askSigma(text: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(SIGMA_ASK_EVENT, { detail: { text } }));
}

/** The app runs at html{zoom:1.1}: CSS px are drawn that many times larger than window/pointer px. */
function appZoom(): number {
  if (typeof window === "undefined") return 1;
  const z = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--app-zoom"));
  return Number.isFinite(z) && z > 0 ? z : 1;
}

/** True for Cmd+K (Mac) or Ctrl+K (others), without other modifiers. */
export function isLauncherShortcut(e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">): boolean {
  return e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey;
}

/**
 * Floating Sigma launcher: an icon-only sprite that glows as the cursor approaches,
 * can be dragged anywhere on screen, and opens the copilot panel.
 */
export function AskSigmaButton({ context, label = "Ask Sigma" }: Props) {
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState(false);
  const [busy, setBusy] = useState(false);
  const [justFinished, setJustFinished] = useState(false);
  const [poked, setPoked] = useState(false);
  const [dragPos, setDragPos] = useState<DragPos | null>(null);
  const [dragging, setDragging] = useState(false);
  const [mobile, setMobile] = useState(false);
  // A question from a page button, sent once the panel is open.
  const [ask, setAsk] = useState<{ id: number; text: string } | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const finishTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pokeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const wasBusy = useRef(false);
  const dragRef = useRef<{ px: number; py: number; ox: number; ob: number; moved: boolean } | null>(null);

  // Restore drag position from localStorage on mount.
  useEffect(() => {
    try {
      const s = localStorage.getItem("sigma-dock-pos");
      if (s) {
        const p = JSON.parse(s) as Partial<DragPos> | null;
        // Ignore a saved position that is not two finite numbers (it would hide the mascot).
        if (p && Number.isFinite(p.left) && Number.isFinite(p.bottom)) setDragPos({ left: p.left as number, bottom: p.bottom as number });
        else localStorage.removeItem("sigma-dock-pos");
      }
    } catch {}
  }, []);

  // Mobile breakpoint detection.
  useEffect(() => {
    const check = () => setMobile(window.innerWidth <= 640);
    check();
    window.addEventListener("resize", check);
    return () => window.removeEventListener("resize", check);
  }, []);

  // "Ask Copilot" buttons on the page: open the panel and send their question.
  useEffect(() => {
    const onAsk = (e: Event) => {
      const text = (e as CustomEvent<{ text?: unknown }>).detail?.text;
      if (typeof text !== "string" || !text.trim()) return;
      setAsk({ id: Date.now(), text: text.trim().slice(0, 500) });
      setOpen(true);
    };
    window.addEventListener(SIGMA_ASK_EVENT, onAsk);
    return () => window.removeEventListener(SIGMA_ASK_EVENT, onAsk);
  }, []);

  // Keyboard shortcut Cmd/Ctrl+K.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isLauncherShortcut(e)) return;
      e.preventDefault();
      setOpen((v) => !v);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // Proximity glow: sets --prox on the button based on cursor distance (up to 180px).
  useEffect(() => {
    const onMouse = (e: MouseEvent) => {
      if (open || !triggerRef.current) return;
      const r = triggerRef.current.getBoundingClientRect();
      const d = Math.hypot(e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2));
      triggerRef.current.style.setProperty("--prox", String(Math.max(0, 1 - d / 180)));
    };
    document.addEventListener("mousemove", onMouse);
    return () => document.removeEventListener("mousemove", onMouse);
  }, [open]);

  useEffect(() => () => { clearTimeout(finishTimer.current); clearTimeout(pokeTimer.current); }, []);

  const onPoke = useCallback(() => {
    clearTimeout(pokeTimer.current);
    setPoked(true);
    pokeTimer.current = setTimeout(() => setPoked(false), 900);
  }, []);

  const onBusyChange = useCallback((b: boolean) => {
    setBusy(b);
    if (wasBusy.current && !b) {
      setJustFinished(true);
      clearTimeout(finishTimer.current);
      finishTimer.current = setTimeout(() => setJustFinished(false), 900);
    }
    wasBusy.current = b;
  }, []);

  const close = useCallback(() => setOpen(false), []);
  const size = mobile ? 60 : 72;
  const box = size + 4;
  const pet = poked ? "jumping" : petStateFor({ busy, justFinished, hover: hover && !open });

  // --- Drag handlers ---

  const onPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const br = e.currentTarget.getBoundingClientRect();
    const dr = dockRef.current!.getBoundingClientRect();
    dragRef.current = {
      px: e.clientX,
      py: e.clientY,
      ox: br.left,
      ob: window.innerHeight - dr.bottom,
      moved: false,
    };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const s = dragRef.current;
    if (!s) return;
    const dx = e.clientX - s.px;
    const dy = e.clientY - s.py;
    if (!s.moved && Math.hypot(dx, dy) < 6) return;
    if (!s.moved) {
      s.moved = true;
      setDragging(true);
      setOpen(false);
    }
    const z = appZoom();
    const left = Math.max(0, Math.min(window.innerWidth - box * z, s.ox + dx));
    const bottom = Math.max(0, Math.min(window.innerHeight - box * z, s.ob - dy));
    setDragPos({ left, bottom });
  };

  const onPointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    const s = dragRef.current;
    if (!s) return;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
    if (!s.moved) {
      setOpen((v) => !v);
    } else {
      setDragging(false);
      try {
        const z = appZoom();
        const left = Math.max(0, Math.min(window.innerWidth - box * z, s.ox + (e.clientX - s.px)));
        const bottom = Math.max(0, Math.min(window.innerHeight - box * z, s.ob - (e.clientY - s.py)));
        localStorage.setItem("sigma-dock-pos", JSON.stringify({ left, bottom }));
      } catch {}
    }
    dragRef.current = null;
  };

  // Dock position: use dragPos when set, otherwise default bottom-right.
  const dockOnLeft = !!dragPos && dragPos.left < (typeof window !== "undefined" ? window.innerWidth : 1280) / 2;

  // Positions are stored in window px. Inside the zoomed page a CSS px is --app-zoom window px
  // (and 100vw/100dvh measure that much more than the window), so divide by it. The clamp is
  // CSS, so the mascot also stays on screen when the window shrinks later (devtools, resize).
  const dockStyle: React.CSSProperties = dragPos
    ? {
        left: `max(0px, min(calc(${dragPos.left}px / var(--app-zoom, 1)), calc(100vw / var(--app-zoom, 1) - ${box}px)))`,
        bottom: `max(0px, min(calc(${dragPos.bottom}px / var(--app-zoom, 1)), calc(100dvh / var(--app-zoom, 1) - ${box}px)))`,
        right: "auto",
      }
    : {};

  // The panel never follows the mascot: it always opens at one fixed spot (bottom right),
  // so dragging the launcher anywhere cannot push the panel off screen.

  return (
    <>
      <div
        ref={dockRef}
        data-sigma-launcher=""
        className={`${styles.dock}${dockOnLeft ? ` ${styles.dockLeft}` : ""}`}
        style={dockStyle}
      >
        {!open && !mobile && (
          <span
            className={`${styles.tip}${hover && !dragging ? ` ${styles.tipOn}` : ""}${dockOnLeft ? ` ${styles.tipLeft}` : ""}`}
            role="tooltip"
            id="ask-sigma-tip"
          >
            <span>{label}</span>
          </span>
        )}
        <button
          ref={triggerRef}
          type="button"
          className={`${styles.launcher}${open ? ` ${styles.launcherOpen}` : ""}${busy ? ` ${styles.launcherBusy}` : ""}${dragging ? ` ${styles.launcherDragging}` : ""}`}
          style={{ width: `${box}px`, height: `${box}px` }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp as React.PointerEventHandler<HTMLButtonElement>}
          onMouseEnter={() => setHover(true)}
          onMouseLeave={() => setHover(false)}
          onFocus={() => setHover(true)}
          onBlur={() => setHover(false)}
          aria-label={open ? "Close Sigma" : label}
          aria-expanded={open}
          aria-describedby={open ? undefined : "ask-sigma-tip"}
          data-testid="ask-sigma-btn"
        >
          <SigmaPet state={pet} size={size} />
          {busy && !open && <span className={styles.badge} aria-hidden="true" />}
        </button>
      </div>
      <CopilotPanel
        open={open}
        context={context}
        onClose={close}
        triggerRef={triggerRef}
        onBusyChange={onBusyChange}
        petState={pet}
        onPoke={onPoke}
        mobile={mobile}
        ask={ask}
      />
    </>
  );
}
