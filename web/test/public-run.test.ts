import { describe, expect, it } from 'vitest';
import { copyRun } from '../lib/agent/copyRun';
import { runningDirectory } from '../lib/marketplaceRunning';
import type { AgentView } from '../lib/agent/types';

const id = 'ag_00000000-0000-4000-8000-000000000001';
const agent: AgentView = {
  agentId: id, state: 'running', market: 'HYPE', strategyId: 'futures-dca', owner: 'owner', agentKey: 'key',
  heldReason: null, startedAt: null, asOf: '', positions: [], equityMicro: null, depositedMicro: '20000000',
  side: 'short', preset: 'custom', params: { stepBps: 50, takeProfitBps: 60, stopLossBps: 1000, adds: 5,
    baseWeight: 30, addWeight: 15, leverage: 2, stepScalePct: 100 },
};

describe('public marketplace runs', () => {
  it('shows a single run once across matching research presets and refuses incomplete indexes', () => {
    const group = { market: 'HYPE', count: 1, agentIds: [id] };
    expect(runningDirectory([group])).toEqual([{ id, market: 'HYPE' }]);
    expect(runningDirectory([])).toEqual([]);
    expect(runningDirectory([group,group])).toBeUndefined();
    expect(runningDirectory([{market: 'HYPE', count: 1}])).toBeUndefined();
  });
  it('copies the deployed custom DCA shape, side, leverage and allocation exactly', () => {
    expect(copyRun(agent)).toEqual({ screen: 'DcaDetail', settings: { market: 'HYPE', amount: '20', step: '0.5',
      takeProfit: '0.6', stopLoss: '10', stepScale: '1.00', adds: '5', baseWeight: '30', addWeight: '15',
      side: 'short', lev: 2, shapeBase: 'custom', addsAuto: false } });
    expect(copyRun({...agent, side: undefined})).toBeNull();
    expect(copyRun({...agent, depositedMicro:'20123456', equityMicro:'25890000'})?.settings.amount).toBe('20.123456');
    expect(copyRun({...agent, params: {...agent.params, adds: undefined}})).toBeNull();
  });
  it('preserves Grid prices and stops and maps carry and switch to their actual buffer', () => {
    const grid = {...agent, strategyId:'grid', params:{ leverage:1 }, range:{lowerPrice:'60',upperPrice:'70',gridCount:5},
      stops:{lowerPrice:'56',upperPrice:'74'}};
    expect(copyRun(grid)?.settings).toMatchObject({lower:'60',upper:'70',grids:'5',stopLo:'56',stopHi:'74',stopAuto:false});
    expect(copyRun({...grid, stops:null})).toBeNull();
    for (const strategyId of ['regime','neutral-carry']) {
      expect(copyRun({...agent,strategyId,params:{bufferBps:3500}})?.settings).toEqual({market:'HYPE',amount:'20',level:'conservative'});
    }
  });
});
