const names: Record<string, string> = {
  grid: 'Grid', 'neutral-carry': 'Arbitrage', 'regime-switch': 'Smart Switch', 'futures-dca': 'Futures DCA', regime: 'Smart Switch',
};
export function strategyName(id: string) {
  return names[id] ?? id;
}
