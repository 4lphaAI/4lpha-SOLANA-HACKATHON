// Server-side cache for upstream market reads: one request per key per TTL, shared by
// every browser poll, with in-flight de-duplication. When a refresh fails, the last good
// value is served for up to staleMs so a rate limit does not blank the charts.
interface Entry {
  at: number;
  value?: unknown;
  pending?: Promise<unknown>;
}

const store = new Map<string, Entry>();
const MAX_ENTRIES = 500;

export async function cached<T>(key: string, ttlMs: number, staleMs: number, load: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const hit = store.get(key);
  if (hit && hit.value !== undefined && now - hit.at < ttlMs) return hit.value as T;
  if (hit?.pending) return hit.pending as Promise<T>;
  const entry: Entry = hit ?? { at: 0 };
  const pending = load().then(
    (value) => {
      entry.at = Date.now();
      entry.value = value;
      entry.pending = undefined;
      return value;
    },
    (err: unknown) => {
      entry.pending = undefined;
      if (entry.value !== undefined && Date.now() - entry.at < staleMs) return entry.value as T;
      throw err;
    },
  );
  entry.pending = pending;
  if (!hit) {
    if (store.size >= MAX_ENTRIES) store.delete(store.keys().next().value as string);
    store.set(key, entry);
  }
  return pending as Promise<T>;
}

/** For tests: forget every cached value. */
export function clearMarketCache(): void {
  store.clear();
}
