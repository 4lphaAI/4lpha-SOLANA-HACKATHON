// Product-level identifiers shared by the HTTP API and the strategies (docs/API.md "Conventions").

export const MARKETS = ['SOL', 'BTC', 'ETH', 'HYPE'] as const;
export type Market = (typeof MARKETS)[number];

export function isMarket(v: unknown): v is Market {
  return typeof v === 'string' && (MARKETS as readonly string[]).includes(v);
}

export const STRATEGY_IDS = ['neutral-carry', 'grid', 'regime', 'futures-dca'] as const;
export type StrategyId = (typeof STRATEGY_IDS)[number];

export function isStrategyId(v: unknown): v is StrategyId {
  return typeof v === 'string' && (STRATEGY_IDS as readonly string[]).includes(v);
}

/** Hyperliquid coin names for the funding history proxy. */
export const HYPERLIQUID_COIN: Record<Market, string> = { SOL: 'SOL', BTC: 'BTC', ETH: 'ETH', HYPE: 'HYPE' };

/** Mainnet USDC mint. */
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
