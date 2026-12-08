export type RunningCounts = ReadonlyMap<string, number>;
export const publicRunId = /^ag_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export type RunRef = { id: string; market: string };

// Older planes return valid counts without the public run directory.
export function runningDirectory(rows: { market: string; count: number; agentIds?: unknown }[]): RunRef[] | undefined {
  const runs: RunRef[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!Array.isArray(row.agentIds) || row.agentIds.length !== row.count) return undefined;
    for (const id of row.agentIds) {
      if (typeof id !== 'string' || !publicRunId.test(id) || seen.has(id)) return undefined;
      seen.add(id);
      runs.push({ id, market: row.market });
    }
  }
  return runs;
}

export function readRunningCounts(rows: unknown): RunningCounts {
  if (!Array.isArray(rows)) throw Error('Running counts unavailable');
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (!row || typeof row.strategyId !== 'string' || typeof row.market !== 'string' ||
        !Number.isSafeInteger(row.count) || row.count < 0) throw Error('Invalid running count');
    const key = row.strategyId + '/' + row.market;
    if (counts.has(key)) throw Error('Duplicate running count');
    counts.set(key, row.count);
  }
  return counts;
}
