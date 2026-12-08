import { dcaDraft, dcaFormHint, namedShapeOf, shapeForm } from './dca';
import { switchLevels } from './regime';
import type { AgentView, DcaShapeParams } from './types';
import { isMarket } from '../market/types';

const shapeKeys = ['stepBps', 'stepScalePct', 'adds', 'baseWeight', 'addWeight', 'takeProfitBps', 'stopLossBps'] as const;

/** Map the source run into editable form fields. No owner, account or approval is copied. */
export function copyRun(a: AgentView) {
  if (!isMarket(a.market) || !/^\d+$/.test(a.depositedMicro)) return null;
  const micros = BigInt(a.depositedMicro);
  if (!micros) return null;
  const fraction = String(micros % 1000000n).padStart(6, '0').replace(/0+$/, '');
  const amount = String(micros / 1000000n) + (fraction ? '.' + fraction : '');
  const base = { market: a.market, amount };
  if (a.strategyId === 'futures-dca') {
    const side = a.side ?? a.dca?.side;
    const leverage = a.params.leverage;
    if ((side !== 'long' && side !== 'short') || typeof leverage !== 'number' ||
        !shapeKeys.every(key => Number.isSafeInteger(a.params[key]))) return null;
    const shape = a.params as unknown as DcaShapeParams;
    const fields = shapeForm(shape);
    const form = { ...base, ...fields, side, leverage };
    if (dcaFormHint(form) || !dcaDraft(form)) return null;
    return { screen: 'DcaDetail' as const, settings: { ...base, ...fields, side, lev: leverage,
      shapeBase: namedShapeOf(shape)?.id ?? 'custom', addsAuto: false } };
  }
  if (a.strategyId === 'grid') {
    const { range, stops } = a;
    if (a.params.leverage !== 1 || !range || !stops || !Number.isInteger(range.gridCount) || range.gridCount < 2 ||
        ![range.lowerPrice, range.upperPrice, stops.lowerPrice, stops.upperPrice].every(p => typeof p === 'string' && /^\d+(\.\d+)?$/.test(p))) return null;
    return { screen: 'GridConfigure' as const, settings: { ...base, lower: range.lowerPrice, upper: range.upperPrice,
      grids: String(range.gridCount), stopLo: stops.lowerPrice, stopHi: stops.upperPrice, pendingRange: false, stopAuto: false } };
  }
  if (a.strategyId === 'neutral-carry' || a.strategyId === 'regime' || a.strategyId === 'regime-switch') {
    const level = switchLevels(a.market).find(l => l.bufferBps === a.params.bufferBps);
    if (!level) return null;
    return { screen: a.strategyId === 'neutral-carry' ? 'CarryDetail' as const : 'RegimeDetail' as const,
      settings: { ...base, level: level.level } };
  }
  return null;
}
