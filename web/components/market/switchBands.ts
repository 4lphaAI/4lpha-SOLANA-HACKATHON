import type { IChartApi, IPrimitivePaneView, ISeriesPrimitive, UTCTimestamp } from "lightweight-charts";
import type { FundingPoint } from "../../lib/market/types";

export const switchColors = { grid: "#86dc57", carry: "#6ea0ff", flat: "#adb5bd" } as const;
export type SwitchMode = keyof typeof switchColors;
interface BandPoint { time: number; mode?: SwitchMode | null }

/** Classify a closed candle using only settlements known at its close. */
export function historicalMode(regime: string, close: number, funding: readonly FundingPoint[], threshold: number): SwitchMode | null {
  if (regime === "range") return "grid";
  if (regime !== "trend") return "flat";
  const start = close - 7 * 86400;
  if (!funding.length || funding[0]!.time > start + 3600) return null;
  const window = funding.filter(point => point.time > start && point.time <= close);
  const latest = window.at(-1);
  if (!latest || close - latest.time >= 3600) return null;
  const mean = window.reduce((sum, point) => sum + point.aprPct, 0) / window.length;
  return mean > threshold ? "carry" : "flat";
}

/** Paint beneath the candles, using the same time scale on every pan, zoom and resize. */
export function switchBands(chart: IChartApi, points: () => readonly BandPoint[]): ISeriesPrimitive {
  const view: IPrimitivePaneView = {
    zOrder: () => "bottom",
    renderer: () => ({
      draw(target) {
        const scale = chart.timeScale();
        const halfWidth = scale.options().barSpacing / 2;
        target.useBitmapCoordinateSpace(({ context, bitmapSize, horizontalPixelRatio, verticalPixelRatio }) => {
          for (const { time, mode } of points()) {
            if (!mode) continue;
            const center = scale.timeToCoordinate(time as UTCTimestamp);
            if (center === null) continue;
            const left = Math.round((center - halfWidth) * horizontalPixelRatio);
            const right = Math.round((center + halfWidth) * horizontalPixelRatio);
            if (right <= 0 || left >= bitmapSize.width) continue;
            const color = switchColors[mode];
            context.fillStyle = color + "1a";
            context.fillRect(left, 0, right - left, bitmapSize.height);
            context.fillStyle = color + "a0";
            context.fillRect(left, 0, right - left, Math.round(2 * verticalPixelRatio));
          }
        });
      },
    }),
  };
  return { paneViews: () => [view] };
}
