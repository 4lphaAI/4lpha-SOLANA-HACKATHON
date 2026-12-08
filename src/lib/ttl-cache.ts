// A tiny in-process TTL cache with in-flight de-duplication. Failures are not cached.

interface Entry<T> {
  readonly value: T;
  readonly expiresAt: number;
}

export class TtlCache {
  readonly #entries = new Map<string, Entry<unknown>>();
  readonly #inflight = new Map<string, Promise<unknown>>();
  readonly #now: () => number;
  readonly #maxEntries: number;

  constructor(now: () => number = Date.now, maxEntries = 500) {
    this.#now = now;
    this.#maxEntries = maxEntries;
  }

  async get<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const hit = this.#entries.get(key);
    if (hit && hit.expiresAt > this.#now()) return hit.value as T;
    const pending = this.#inflight.get(key);
    if (pending) return pending as Promise<T>;
    const p = load()
      .then((value) => {
        if (this.#entries.size >= this.#maxEntries) {
          const oldest = this.#entries.keys().next();
          if (!oldest.done) this.#entries.delete(oldest.value);
        }
        this.#entries.set(key, { value, expiresAt: this.#now() + ttlMs });
        return value;
      })
      .finally(() => this.#inflight.delete(key));
    this.#inflight.set(key, p);
    return p;
  }
}
