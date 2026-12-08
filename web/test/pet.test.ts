import { describe, expect, it } from "vitest";
import { PET_ANIMS, PET_COLS, PET_ROWS, petGeometry, petStateFor } from "@/lib/copilot/pet";
import { isLauncherShortcut } from "@/components/copilot/AskSigmaButton";

describe("Sigma pet", () => {
  it("every animation fits the 8x9 atlas", () => {
    const rows = new Set<number>();
    for (const a of Object.values(PET_ANIMS)) {
      expect(a.row).toBeGreaterThanOrEqual(0);
      expect(a.row).toBeLessThan(PET_ROWS);
      expect(a.frames).toBeGreaterThan(0);
      expect(a.frames).toBeLessThanOrEqual(PET_COLS);
      rows.add(a.row);
    }
    expect(rows.size).toBe(PET_ROWS);
  });

  it("geometry scales the 192x208 cell to the rendered height", () => {
    // Height 208 is scale 1: idle row 0, 6 frames at 5 fps.
    expect(petGeometry("idle", 208)).toMatchObject({ width: 192, height: 208, sheetWidth: 1536, sheetHeight: 1872, offsetY: -0, stripWidth: 1152, durationMs: 1200, loop: true });
    // Height 104 is scale 0.5: review row 8 starts at 8 * 104 = 832.
    expect(petGeometry("review", 104)).toMatchObject({ width: 96, offsetY: -832, stripWidth: 576 });
    expect(petGeometry("jumping", 52).loop).toBe(false);
  });

  it("state priority: busy, error, finished, hover, idle", () => {
    expect(petStateFor({ busy: true, error: true, hover: true })).toBe("review");
    expect(petStateFor({ busy: false, error: true, justFinished: true })).toBe("failed");
    expect(petStateFor({ busy: false, justFinished: true, hover: true })).toBe("jumping");
    expect(petStateFor({ busy: false, hover: true })).toBe("waving");
    expect(petStateFor({ busy: false })).toBe("idle");
  });
});

describe("launcher shortcut", () => {
  const k = (o: Partial<KeyboardEvent>) => ({ key: "k", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...o });
  it("Cmd+K and Ctrl+K toggle; plain K and extra modifiers do not", () => {
    expect(isLauncherShortcut(k({ metaKey: true }))).toBe(true);
    expect(isLauncherShortcut(k({ ctrlKey: true, key: "K" }))).toBe(true);
    expect(isLauncherShortcut(k({}))).toBe(false);
    expect(isLauncherShortcut(k({ metaKey: true, shiftKey: true }))).toBe(false);
    expect(isLauncherShortcut(k({ metaKey: true, key: "j" }))).toBe(false);
  });
});
