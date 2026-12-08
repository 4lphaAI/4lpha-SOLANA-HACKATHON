// Shared helpers for the canvas charts.

// Lightweight Charts parses colours itself on a canvas: it cannot read CSS variables or
// lab() colours, so resolve each token to plain sRGB through a 1px canvas first.
export function resolveColor(el: HTMLElement, color: string): string {
  const m = /^var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)$/.exec(color.trim());
  const value = m ? getComputedStyle(el).getPropertyValue(m[1] ?? "").trim() || (m[2] ?? "").trim() : color;
  if (!value) return color;
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return value;
  ctx.fillStyle = value;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
  if (r === undefined || g === undefined || b === undefined || a === undefined) return value;
  return a === 255 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;
}

export function withAlpha(rgb: string, alpha: number): string {
  const m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(rgb);
  return m ? `rgba(${m[1]}, ${m[2]}, ${m[3]}, ${alpha})` : rgb;
}

export function fmtNum(v: number): string {
  if (!Number.isFinite(v)) return "-";
  if (v >= 1000) return v.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (v >= 1) return v.toFixed(2);
  return v.toPrecision(4);
}

export const CHART_BASE = {
  autoSize: true,
  localization: { locale: "en-US" },
  grid: {
    vertLines: { color: "rgba(255, 255, 255, 0.04)" },
    horzLines: { color: "rgba(255, 255, 255, 0.05)" },
  },
  rightPriceScale: { borderColor: "rgba(255, 255, 255, 0.08)" },
  timeScale: { borderColor: "rgba(255, 255, 255, 0.08)", timeVisible: true, secondsVisible: false, rightOffset: 3 },
} as const;
