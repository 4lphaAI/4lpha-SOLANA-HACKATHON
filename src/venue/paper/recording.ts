import type { PaperFrame } from './feed.ts';

export interface RecordedTick {
  at: number;
  frame: PaperFrame;
  control?: 'pause' | 'resume' | 'stop';
}

const integerFields = new Set(['openInterestCapLots', 'openInterestLots', 'maxPerTraderAtoms', 'maxGlobalAtoms', 'currGlobalAtoms']);

export function encodeTick(tick: RecordedTick): string {
  return JSON.stringify(tick, (_, value: unknown) => typeof value === 'bigint' ? String(value) : value);
}

export function decodeTick(line: string): RecordedTick {
  const tick: RecordedTick = JSON.parse(line, (name, value: unknown) => {
    if (!integerFields.has(name) || (name === 'openInterestLots' && value === null)) return value;
    if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error('Invalid integer in paper recording');
    return BigInt(value);
  });
  if (!Number.isSafeInteger(tick.at) || !tick.frame || !Array.isArray(tick.frame.funding) ||
      !Array.isArray(tick.frame.trades) || (tick.control !== undefined && !['pause', 'resume', 'stop'].includes(tick.control))) {
    throw new Error('Invalid paper recording');
  }
  return tick;
}
