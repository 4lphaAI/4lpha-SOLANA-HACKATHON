import type { IChartApi, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, UTCTimestamp } from "lightweight-charts";

export interface AnalysisSetup {
  entry: string;
  sl: string;
  tp: string;
}

export function setupZoneWidth(paneWidth: number) {
  return Math.min(228, paneWidth * 0.42);
}

function badge(ctx: CanvasRenderingContext2D, text: string, center: number, top: number, fill: string, canvasWidth: number) {
  const width = Math.ceil(ctx.measureText(text).width) + 16;
  const x = Math.max(2, Math.min(center - width / 2, canvasWidth - width - 2));
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.roundRect(Math.round(x), Math.round(top), width, 20, 5);
  ctx.fill();
  ctx.fillStyle = "#f4f8fa";
  ctx.fillText(text, x + 8, top + 10);
}

export function setupZones(chart: IChartApi, candles: ISeriesApi<"Candlestick">, setup: AnalysisSetup, time: number): ISeriesPrimitive {
  const entry = Number(setup.entry), stop = Number(setup.sl), target = Number(setup.tp);
  const view: IPrimitivePaneView = {
    renderer: () => ({
      draw(surface) {
        const start = chart.timeScale().timeToCoordinate(time as UTCTimestamp);
        const entryY = candles.priceToCoordinate(entry);
        if (start === null || entryY === null) return;
        surface.useMediaCoordinateSpace(({ context, mediaSize }) => {
          const width = setupZoneWidth(mediaSize.width);
          if (start >= mediaSize.width || start + width <= 0) return;
          const stopY = candles.priceToCoordinate(stop), targetY = candles.priceToCoordinate(target);
          if (stopY === null || targetY === null) return;
          const center = start + width / 2;
          const tagY = (y: number) => Math.max(2, Math.min(mediaSize.height - 22, y));
          context.save();
          context.font = '600 11px system-ui, sans-serif';
          context.textBaseline = "middle";
          for (const [y, price, label, shade, edge, ink] of [
            [stopY, stop, "SL " + setup.sl, "#e5484d28", "#ee6972", "#873843"],
            [targetY, target, "TP " + setup.tp, "#2fd48c24", "#44c997", "#14684e"],
          ] as const) {
            context.fillStyle = shade;
            context.fillRect(start, entryY, width, y - entryY);
            context.fillStyle = edge;
            context.fillRect(start, Math.round(y), width, 1);
            const change = (price - entry) / entry * 100;
            const percent = (change > 0 ? "+" : "") + change.toFixed(2) + "%";
            const text = width < 135 ? label : label + "  ·  " + percent;
            const top = y < entryY ? Math.min(y - 24, entryY - 34) : Math.max(y + 4, entryY + 14);
            badge(context, text, center, tagY(top), ink, mediaSize.width);
          }
          context.strokeStyle = "#bccad5";
          context.setLineDash([3, 3]);
          context.beginPath();
          context.moveTo(start, entryY);
          context.lineTo(start + width, entryY);
          context.stroke();
          const ratio = Math.abs((target - entry) / (stop - entry)).toFixed(1);
          badge(context, "Entry " + setup.entry + "  ·  " + ratio + "R", center, tagY(entryY - 10), "#394955", mediaSize.width);
          context.restore();
        });
      },
    }),
  };
  return {
    paneViews: () => [view],
    autoscaleInfo: (from, to) => {
      const x = chart.timeScale().timeToCoordinate(time as UTCTimestamp);
      const index = x === null ? null : chart.timeScale().coordinateToLogical(x);
      return index !== null && index >= from && index <= to
        ? { priceRange: { minValue: Math.min(stop, target), maxValue: Math.max(stop, target) }, margins: { above: 28, below: 28 } }
        : null;
    },
  };
}
