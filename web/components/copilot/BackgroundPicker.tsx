"use client";

import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { BACKGROUNDS, type BackgroundId } from "@/lib/copilot/backgrounds";
import { SigmaBackdrop } from "./SigmaBackdrop";
import styles from "./BackgroundPicker.module.css";

function PaletteIcon() {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 1.5a6.5 6.5 0 1 0 0 13c1 0 1.5-.7 1.5-1.4 0-.9-.7-1.1-.7-1.9 0-.6.5-1.1 1.1-1.1H11a3.5 3.5 0 0 0 3.5-3.5C14.5 4 11.7 1.5 8 1.5Z" />
      <circle cx="5" cy="7" r=".6" fill="currentColor" />
      <circle cx="8" cy="4.8" r=".6" fill="currentColor" />
      <circle cx="11" cy="7" r=".6" fill="currentColor" />
    </svg>
  );
}

/** Button in the workspace bar that opens a grid of background previews. The pick applies at once. */
export function BackgroundPicker({ value, onChange }: { value: BackgroundId; onChange: (id: BackgroundId) => void }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const group = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        wrap.current?.querySelector<HTMLButtonElement>("[data-trigger]")?.focus();
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Arrow keys move the choice, as a radio group does; the focus follows it.
  const onGroupKey = (e: ReactKeyboardEvent) => {
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const i = BACKGROUNDS.findIndex((b) => b.id === value);
    const next = BACKGROUNDS[(i + step + BACKGROUNDS.length) % BACKGROUNDS.length];
    onChange(next.id);
    requestAnimationFrame(() => group.current?.querySelector<HTMLButtonElement>(`[data-id="${next.id}"]`)?.focus());
  };

  const current = BACKGROUNDS.find((b) => b.id === value) ?? BACKGROUNDS[0];

  return (
    <div className={styles.wrap} ref={wrap}>
      <button type="button" data-trigger className="sw-bar__new" aria-label="Background" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)} title={`Background: ${current.name}`}>
        <PaletteIcon />
        <span className={styles.lbl}>Background</span>
      </button>
      {open && (
        <div className={styles.pop} role="dialog" aria-label="Background">
          <div className={styles.head}>
            <span className={styles.title}>Background</span>
            <span className={styles.fine}>Saved in this browser</span>
          </div>
          <div className={styles.grid} role="radiogroup" aria-label="Background" ref={group} onKeyDown={onGroupKey}>
            {BACKGROUNDS.map((b) => {
              const on = b.id === value;
              return (
                <button key={b.id} type="button" role="radio" aria-checked={on} data-id={b.id} tabIndex={on ? 0 : -1} className={`${styles.opt}${on ? ` ${styles.on}` : ""}`} onClick={() => onChange(b.id)} title={b.note}>
                  <span className={styles.thumb}>
                    <span className={styles.scale}>
                      <SigmaBackdrop id={b.id} still />
                    </span>
                  </span>
                  <span className={styles.label}>{b.name}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
