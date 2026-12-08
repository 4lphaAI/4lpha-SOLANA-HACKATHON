const gainScenes = ['trading-desk', 'phone-check', 'candle-climb'] as const;
export type Scene = typeof gainScenes[number] | 'on-fire';
type PnlTone = 'up' | 'down' | 'flat';
export function pickScene(tone: PnlTone): Scene {
  if (tone === 'down') return 'on-fire';
  if (tone === 'flat') return 'trading-desk';
  return gainScenes[Math.floor(Math.random() * gainScenes.length)];
}
const strategies = {
  grid: { name: 'Grid', icon: 'grid' },
  'neutral-carry': { name: 'Arbitrage', icon: 'arbitrage' },
  regime: { name: 'Smart Switch', icon: 'smart-switch' },
  'futures-dca': { name: 'Futures DCA', icon: 'futures-dca' },
} as const;
export type Strategy = keyof typeof strategies;
export function shareStrategy(id: string): Strategy | null {
  if (id === 'regime-switch') return 'regime';
  return Object.hasOwn(strategies, id) ? id as Strategy : null;
}
/** demo: a Demo Mode result; the image itself carries the label, so it never leaves the page as a real one. */
export type PnlCard = { symbol: string; percent: string; tone: PnlTone; entry: string; mark: string; demo?: boolean } & (
  | { kind: 'position'; side: string; leverage: string | null }
  | { kind: 'agent'; strategy: Strategy; runTime: string | null; side?: string; valuation?: string }
);
export function cardTitle(data: PnlCard) {
  return data.symbol + ' ' + (data.kind === 'agent' ? strategies[data.strategy].name + ' agent' : data.side + ' position');
}
const tokens: Record<string, string> = {
  BTC: '/assets/bitcoin.png', ETH: '/assets/ethereum.png', SOL: '/assets/design/coin-sol.svg', HYPE: '/assets/design/coin-hype.svg',
};
async function loadImage(src: string) {
  const image = new Image();
  image.src = src;
  await image.decode();
  return image;
}

export const DEMO_STAMP = 'DEMO · VIRTUAL USDC · NOT REAL';
export const DEMO_FOOTER = '4lpha Demo Mode: virtual USDC on live Phoenix prices. Nothing was traded.';

/** The Demo Mode label, drawn into the picture: a stamp at the top right and a footer band across the bottom. */
function demoStamp(ctx: CanvasRenderingContext2D, width: number, height: number) {
  const amber = '#f5b941', ink = '#16181c';
  ctx.save();
  ctx.font = '800 46px Arial, sans-serif';
  const w = Math.min(ctx.measureText(DEMO_STAMP).width, 760) + 64, h = 84, x = width - w - 64, y = 56;
  ctx.fillStyle = amber;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, 18);
  ctx.fill();
  ctx.fillStyle = ink;
  ctx.textBaseline = 'middle';
  ctx.fillText(DEMO_STAMP, x + 32, y + h / 2 + 2, 760);
  ctx.fillStyle = 'rgba(22, 24, 28, 0.82)';
  ctx.fillRect(0, height - 78, width, 78);
  ctx.fillStyle = amber;
  ctx.fillRect(0, height - 78, width, 4);
  ctx.font = '600 30px Arial, sans-serif';
  ctx.fillText(DEMO_FOOTER, 64, height - 37, width - 128);
  ctx.restore();
}

export async function renderPnlCard(data: PnlCard, scene: Scene): Promise<Blob> {
  const strategy = data.kind === 'agent' ? strategies[data.strategy] : null;
  const token = tokens[data.symbol.replace(/-PERP$/i, '').toUpperCase()];
  const [background, coin, agent] = await Promise.all([
    loadImage('/assets/pnl/' + scene + '.webp'), token ? loadImage(token).catch(() => null) : null,
    strategy ? loadImage('/assets/pnl/' + strategy.icon + '.png') : null,
  ]);
  const canvas = document.createElement('canvas');
  canvas.width = 1672; canvas.height = 941;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw Error('Canvas unavailable');
  const white = '#f7f8f7', green = '#99ff00', red = '#ff8278';
  const tone = data.tone === 'up' ? green : data.tone === 'down' ? red : white;
  ctx.drawImage(background, 0, 0, canvas.width, canvas.height);
  function text(value: string, x: number, y: number, size: number, color = white, weight = '700', width = 660) {
    ctx!.font = weight + ' ' + size + 'px Arial, sans-serif';
    ctx!.fillStyle = color;
    ctx!.fillText(value, x, y, width);
    return Math.min(width, ctx!.measureText(value).width);
  }
  function tokenAt(x: number, y: number, size: number) {
    if (coin) { ctx!.drawImage(coin, x, y, size, size); return; }
    ctx!.fillStyle = '#344247'; ctx!.beginPath(); ctx!.arc(x + size/2, y + size/2, size/2, 0, 2*Math.PI); ctx!.fill();
    ctx!.textAlign = 'center';
    text(data.symbol.slice(0, 3), x + size/2, y + size*0.65, size*0.38, white, '700', size*0.86);
    ctx!.textAlign = 'left';
  }
  if (data.kind === 'agent' && strategy && agent) {
    ctx.drawImage(agent, 92, 201, 76, 76);
    text(strategy.name + ' agent', 185, 260, 59, white, '700', 565);
    tokenAt(93, 307, 41);
    let right = 146 + text(data.symbol, 146, 339, 32, white, '700', 210);
    if (data.side) {
      right += text(' / ', right, 339, 32, white);
      right += text(data.side, right, 339, 32, data.side === 'Short' ? red : green);
    }
    if (data.runTime) text('Run time  ·  ' + data.runTime, right + 24, 339, 29, '#c2c8c7', '500', 310);
    text(data.percent, 85, 480, 134, tone);
    if (data.valuation) text('As of ' + data.valuation, 94, 679, 26, '#c2c8c7', '400');
  } else if (data.kind === 'position') {
    tokenAt(92, 193, 80);
    const nameWidth = text(data.symbol, 193, 251, 56, white, 'italic 700', 292);
    const sideX = 209 + nameWidth;
    const sideWidth = text(data.side, sideX, 251, 56, data.side.toLowerCase() === 'short' ? red : green, 'italic 700', 153);
    if (data.leverage) text(data.leverage, sideX + sideWidth + 18, 251, 54, white, 'italic 700', 135);
    text(data.percent, 84, 445, 139, tone);
  }
  const entryY = data.kind === 'agent' ? 550 : 535;
  text('Entry price', 96, entryY, 34, white, '400'); text(data.entry, 317, entryY, 44, white, '700', 410);
  text('Mark price', 96, entryY + 75, 34, white, '400'); text(data.mark, 317, entryY + 75, 44, white, '700', 410);
  if (data.demo) demoStamp(ctx, canvas.width, canvas.height);
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(Error('PNG unavailable')), 'image/png'));
}
