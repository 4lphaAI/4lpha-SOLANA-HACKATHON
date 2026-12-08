import type { ISeriesApi, ISeriesPrimitive, IPrimitivePaneView } from 'lightweight-charts';
import type { Snapshot } from '../../lib/account/phoenix';

const price = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 8 });
const quantity = new Intl.NumberFormat('en-US', { maximumFractionDigits: 10 });

export function chartPosition(positions: Snapshot['positions'], symbol: string) {
  const market = symbol.replace(/-PERP$/i, '').toUpperCase();
  const p = positions.find(row => row.symbol.replace(/-PERP$/i, '').toUpperCase() === market);
  if (!p || (p.side !== 'long' && p.side !== 'short')) return null;
  const size = Number(p.size), entry = Number(p.entryPrice);
  if (!Number.isFinite(size) || size <= 0 || !Number.isFinite(entry) || entry <= 0) return null;
  const side = p.side === 'long' ? 'Long' : 'Short';
  const pnl = /^-?\d+$/.test(p.unrealizedPnlMicro) ? Number(p.unrealizedPnlMicro) / 1e6 : null;
  const pnlText = pnl === null ? 'PnL --' : 'PnL ' + (pnl < 0 ? '-' : pnl > 0 ? '+' : '') + '$' +
    Math.abs(pnl).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: pnl !== 0 && Math.abs(pnl) < 0.01 ? 6 : 2 });
  return { side, entry, pnl, pnlText, liquidation: Number(p.liquidationPrice),
    label: side + ' ' + quantity.format(size) + ' ' + market + ' @ $' + price.format(entry) };
}

/** Draw in the candle pane so the entry annotation follows price-scale changes and pointer gestures pass through. */
export function positionBadge(candles: ISeriesApi<'Candlestick'>, position: NonNullable<ReturnType<typeof chartPosition>>,
  colors: { side: string; pnl: string; background: string; border: string }): ISeriesPrimitive {
  const view: IPrimitivePaneView = {
    zOrder: () => 'top',
    renderer: () => ({ draw(target) {
      const y = candles.priceToCoordinate(position.entry);
      if (y === null) return;
      target.useMediaCoordinateSpace(({ context: ctx, mediaSize: pane }) => {
        if (pane.width < 60 || pane.height < 26) return;
        const text = (y < 0 ? '↑ ' : y > pane.height ? '↓ ' : '') + position.label;
        ctx.save();
        ctx.font = '600 11px system-ui, sans-serif';
        ctx.textBaseline = 'middle';
        const first = ctx.measureText(text).width, second = ctx.measureText(position.pnlText).width;
        const stacked = first + second + 36 > pane.width - 8;
        const height = stacked ? 38 : 22;
        const width = Math.min(pane.width - 8, stacked ? Math.max(first, second) + 18 : first + second + 36);
        const left = Math.round((pane.width - width) / 2), top = Math.max(2, Math.min(pane.height - height - 2, Math.round(y - height / 2)));
        ctx.fillStyle = colors.background;
        ctx.strokeStyle = colors.border;
        ctx.beginPath();
        ctx.roundRect(left + 0.5, top + 0.5, width, height, 4);
        ctx.fill(); ctx.stroke();
        ctx.fillStyle = colors.side;
        ctx.fillRect(left + 1, top + 4, 2, height - 7);
        ctx.fillText(text, left + 8, top + 11, width - 16);
        const divider = left + first + 17;
        if (!stacked) { ctx.fillStyle = colors.border; ctx.fillRect(divider, top + 4, 1, height - 8); }
        ctx.fillStyle = colors.pnl;
        ctx.fillText(position.pnlText, stacked ? left + 8 : divider + 9, top + (stacked ? 28 : 11), width - 16);
        ctx.restore();
      });
    } }),
  };
  return { paneViews: () => [view] };
}
