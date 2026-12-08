import type { AgentView } from '../agent/types';

function fields<T extends object, K extends keyof T>(source: T, keys: K[]): Pick<T, K> {
  return Object.fromEntries(keys.map(key => [key, source[key]])) as Pick<T, K>;
}

/** Project the plane's public DTO onto fields displayed in the account table. */
export function publicAgents(owner: string, raw: unknown): AgentView[] {
  if (!Array.isArray(raw)) throw Error('Agent list unavailable');
  return raw.map((agent: unknown) => {
    if (!agent || typeof agent !== 'object' || !('owner' in agent) || agent.owner !== owner) throw Error('Agent owner mismatch');
    const a = agent as AgentView;
    if ([a.agentId, a.market, a.strategyId, a.state, a.agentKey, a.depositedMicro].some(v => typeof v !== 'string')) throw Error('Invalid public agent');
    return { owner, agentId: a.agentId, market: a.market, strategyId: a.strategyId, agentKey: a.agentKey,
      state: a.state, heldReason: a.heldReason, startedAt: a.startedAt, stoppedAt: a.stoppedAt, asOf: a.asOf,
      depositedMicro: a.depositedMicro, equityMicro: a.equityMicro ?? null, pnlMicro: a.pnlMicro, valuationAt: a.valuationAt,
      finalEquity: a.finalEquity, preset: null, params: { leverage: a.params?.leverage }, positions: [],
      swap: a.swap && { phase: a.swap.phase, owned: a.swap.owned, remaining: a.swap.remaining, unattributed: a.swap.unattributed,
        receiptMismatch: a.swap.receiptMismatch, hedgeIncompleteSince: a.swap.hedgeIncompleteSince, swapInDeadline: a.swap.swapInDeadline },
      dca: a.dca && { ...fields(a.dca, ['roundNo', 'roundPhase', 'phase', 'heldReason', 'stopReason', 'lastRefusal', 'side', 'addsTotal',
        'addsFilled', 'basisPrice', 'takeProfitPrice', 'stopLossPrice', 'roundsSettled', 'settledNetMicro', 'capitalMicro', 'observedSlot']),
        adds: a.dca.adds.map(add => fields(add, ['k', 'price', 'filled'])) },
      regime: a.regime && { ...fields(a.regime, ['mode', 'legPhase', 'regime', 'adx', 'fundingApr7d', 'target', 'reason', 'source',
        'testMode', 'decidedAt', 'nextCheckAt', 'carry']),
        grid: a.regime.grid && fields(a.regime.grid, ['lowerPrice', 'upperPrice', 'gridCount', 'stopLowerPrice', 'stopUpperPrice', 'qtyPerOrder']),
        lastSwitch: a.regime.lastSwitch && fields(a.regime.lastSwitch, ['from', 'to', 'at', 'price']) } };
  });
}
