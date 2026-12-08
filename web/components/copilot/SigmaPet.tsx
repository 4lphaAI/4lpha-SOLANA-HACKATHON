"use client";
import type { CSSProperties } from "react";
import { PET_SHEET, petGeometry, type PetState } from "@/lib/copilot/pet";
import styles from "./SigmaPet.module.css";

type Props = {
  state?: PetState;
  /** Rendered height in px; width follows the 192x208 cell ratio. */
  size?: number;
  /** false shows the first frame only (message avatars). */
  animate?: boolean;
  className?: string;
};

/** Sigma's animated mascot, drawn from one sprite atlas with CSS steps (no JS timers). */
export function SigmaPet({ state = "idle", size = 48, animate = true, className }: Props) {
  const g = petGeometry(state, size);
  const style = {
    width: `${g.width}px`,
    height: `${g.height}px`,
    "--pet-sheet": `url(${PET_SHEET})`,
    "--pet-bg-size": `${g.sheetWidth}px ${g.sheetHeight}px`,
    "--pet-y": `${g.offsetY}px`,
    "--pet-strip": `${-g.stripWidth}px`,
    "--pet-steps": g.frames,
    "--pet-dur": `${g.durationMs}ms`,
    "--pet-iter": g.loop ? "infinite" : "1",
  } as CSSProperties;
  return (
    <span
      key={state}
      aria-hidden="true"
      className={`${styles.pet}${animate ? ` ${styles.animated}` : ""}${className ? ` ${className}` : ""}`}
      style={style}
      data-pet-state={state}
    />
  );
}
