// Offline replay of recorded Phoenix responses (test/fixtures/phoenix/http.json). Any request that has no
// recording throws, so a test can never reach the network.
import { readFileSync } from 'node:fs';

interface RecordedResponse {
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly body: unknown;
}

interface FixtureFile {
  readonly recordedAt: string;
  readonly apiOrigin: string;
  readonly records: readonly RecordedResponse[];
}

export const PHOENIX_FIXTURE: FixtureFile = JSON.parse(
  readFileSync(new URL('../fixtures/phoenix/http.json', import.meta.url), 'utf8'),
) as FixtureFile;

export const RECORDED_AT_MS = Date.parse(PHOENIX_FIXTURE.recordedAt);
export const FIXTURE_API_URL = PHOENIX_FIXTURE.apiOrigin;

export function recordedBody(pathPrefix: string): unknown {
  const r = PHOENIX_FIXTURE.records.find((x) => x.path.startsWith(pathPrefix));
  if (!r) throw new Error(`no recording for ${pathPrefix}`);
  return r.body;
}

export interface ReplayHandle {
  readonly requests: string[];
  restore(): void;
}

type Override = (url: URL, init: RequestInit | undefined) => Response | undefined;

/** Replaces globalThis.fetch. `override` may answer first (for failure injection or other hosts). */
export function installReplay(override?: Override): ReplayHandle {
  const original = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    requests.push(`${init?.method ?? 'GET'} ${url.origin}${url.pathname}`);
    const custom = override?.(url, init);
    if (custom) return custom;
    if (url.origin !== PHOENIX_FIXTURE.apiOrigin) throw new Error(`offline test: unexpected request to ${url.origin}`);
    const rec = PHOENIX_FIXTURE.records.find((r) => r.path === url.pathname)
      ?? (url.pathname.startsWith('/v1/trader/state/') ? PHOENIX_FIXTURE.records.find((r) => r.path.startsWith('/v1/trader/state/')) : undefined);
    if (!rec) throw new Error(`offline test: no recording for ${url.pathname}`);
    return new Response(JSON.stringify(rec.body), { status: rec.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return {
    requests,
    restore() {
      globalThis.fetch = original;
    },
  };
}
