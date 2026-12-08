// Server-only access to the web app's optional keys.
//
// One place for keys: the repository's root .env (the same file the plane uses). The web app
// reads ONLY the names in WEB_KEYS from it; every other secret in that file (Privy, agent and
// fee-payer keys, the plane's RPC) is never loaded into the web process.
// Real environment variables (or a web/.env.local, which Next.js loads itself) still win, so a
// deployment can set them the usual way.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const WEB_KEYS = ["COINGECKO_API", "COINGECKO_DEMO_API", "WEB_SOLANA_RPC_URL", "PLANE_URL"] as const;
export type WebKey = (typeof WEB_KEYS)[number];

let cache: { path: string; mtimeMs: number; values: Partial<Record<WebKey, string>> } | null = null;

/** Parses KEY=VALUE lines and keeps only the allowlisted names. */
export function parseWebKeys(text: string): Partial<Record<WebKey, string>> {
  const out: Partial<Record<WebKey, string>> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const name = m[1] as WebKey;
    if (!(WEB_KEYS as readonly string[]).includes(name)) continue;
    let value = (m[2] ?? "").trim();
    const quoted = /^(['"])(.*)\1$/.exec(value);
    if (quoted) value = quoted[2] ?? "";
    else value = value.replace(/\s+#.*$/, "");
    if (value) out[name] = value;
  }
  return out;
}

function rootEnvPath(): string {
  // Tests point this elsewhere so they never read a developer's real .env.
  if (process.env.WEB_ROOT_ENV_FILE) return process.env.WEB_ROOT_ENV_FILE;
  // The launcher and `npm run dev` both run from web/, so the root .env is one level up.
  return join(process.cwd(), "..", ".env");
}

function rootValues(): Partial<Record<WebKey, string>> {
  const path = rootEnvPath();
  try {
    const { mtimeMs } = statSync(path);
    if (cache && cache.path === path && cache.mtimeMs === mtimeMs) return cache.values;
    const values = parseWebKeys(readFileSync(path, "utf8"));
    cache = { path, mtimeMs, values };
    return values;
  } catch {
    // No root .env (a colleague's checkout): every key is simply absent.
    return {};
  }
}

/** The value of an optional web key, or undefined when it is not set anywhere. */
export function webEnv(name: WebKey): string | undefined {
  const direct = process.env[name];
  if (direct) return direct;
  return rootValues()[name];
}
