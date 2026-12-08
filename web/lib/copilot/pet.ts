// Sigma pet sprite atlas: web/public/pets/sigma/spritesheet.webp, 8 columns x 9 rows of 192x208 cells.
// Row order follows the shared pet atlas used by the other 4lpha editions.

export const PET_SHEET = "/pets/sigma/spritesheet.webp";
export const PET_CELL = { w: 192, h: 208 } as const;
export const PET_COLS = 8;
export const PET_ROWS = 9;

export type PetState = "idle" | "runRight" | "runLeft" | "waving" | "jumping" | "failed" | "waiting" | "running" | "review";

/** Row index and frame count per state (frames counted from the atlas). */
export const PET_ANIMS: Record<PetState, { row: number; frames: number; fps: number; loop: boolean }> = {
  idle: { row: 0, frames: 6, fps: 5, loop: true },
  runRight: { row: 1, frames: 8, fps: 10, loop: true },
  runLeft: { row: 2, frames: 8, fps: 10, loop: true },
  waving: { row: 3, frames: 4, fps: 7, loop: true },
  jumping: { row: 4, frames: 5, fps: 9, loop: false },
  failed: { row: 5, frames: 8, fps: 8, loop: false },
  waiting: { row: 6, frames: 6, fps: 6, loop: true },
  running: { row: 7, frames: 6, fps: 9, loop: true },
  review: { row: 8, frames: 6, fps: 6, loop: true },
};

/** What the pet shows for the copilot's state. A hover wave only when nothing else is going on. */
export function petStateFor(s: { busy: boolean; error?: boolean; justFinished?: boolean; hover?: boolean }): PetState {
  if (s.busy) return "review";
  if (s.error) return "failed";
  if (s.justFinished) return "jumping";
  if (s.hover) return "waving";
  return "idle";
}

/** CSS geometry for one animation at a given rendered height. All numbers are code-built. */
export function petGeometry(state: PetState, height: number): {
  width: number;
  height: number;
  sheetWidth: number;
  sheetHeight: number;
  offsetY: number;
  stripWidth: number;
  durationMs: number;
  frames: number;
  loop: boolean;
} {
  const a = PET_ANIMS[state];
  const scale = height / PET_CELL.h;
  const width = Math.round(PET_CELL.w * scale * 100) / 100;
  return {
    width,
    height,
    sheetWidth: Math.round(PET_CELL.w * PET_COLS * scale * 100) / 100,
    sheetHeight: Math.round(PET_CELL.h * PET_ROWS * scale * 100) / 100,
    offsetY: -Math.round(a.row * PET_CELL.h * scale * 100) / 100,
    stripWidth: Math.round(width * a.frames * 100) / 100,
    durationMs: Math.round((a.frames / a.fps) * 1000),
    frames: a.frames,
    loop: a.loop,
  };
}
