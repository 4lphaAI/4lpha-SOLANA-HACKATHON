import type { Strategy } from './backtests';

export const strategyRoutes: Record<Strategy, string> = {
  'neutral-carry': '/strategies/neutral-carry',
  grid: '/deploy/grid',
  regime: '/strategies/regime-switch',
  'futures-dca': '/strategies/futures-dca',
};
