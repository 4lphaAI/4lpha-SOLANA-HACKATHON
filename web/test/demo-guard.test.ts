// Demo Mode must never reach a real signer, a real send, an RPC write or the plane's owner routes
// (docs/specs/demo-mode.md, "Safety"). This test reads every file under lib/demo/ and app/api/demo/ and refuses
// imports and calls that could move real money or speak for a real owner.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");

function files(dir: string): string[] {
  let out: string[] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out = out.concat(files(p));
    else if (/\.(ts|tsx|mjs|js)$/.test(e)) out.push(p);
  }
  return out;
}

const DEMO = [...files(join(ROOT, "lib", "demo")), ...files(join(ROOT, "app", "api", "demo"))];

const FORBIDDEN_IMPORTS = [
  /lib\/agent\/server/, /agent\/server['"]/, /swap-server/, /manual\/check/, /deposit-check/, /withdraw-check/,
  /copilot\/order\/live/, /\/sigma\//, /@privy-io/, /signer/, /manual\/proxy/,
];
const FORBIDDEN_CALLS = [
  /createSolanaRpc/, /sendTransaction/, /sendAndConfirm/, /signAndSendTransaction/, /requestAirdrop/, /createKeyPairSignerFromBytes/,
  /generateKeyPair/, /\/v1\/sigma/, /__Host-4lpha-session/,
];

describe("demo guard", () => {
  it("finds the demo modules", () => {
    expect(DEMO.length).toBeGreaterThan(3);
  });

  for (const f of DEMO) {
    const rel = f.slice(ROOT.length + 1).replace(/\\/g, "/");
    it(`${rel} imports no signer, sender or live order path`, () => {
      const text = readFileSync(f, "utf8");
      const imports = [...text.matchAll(/(?:import|from)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]!);
      for (const imp of imports) for (const bad of FORBIDDEN_IMPORTS) expect(imp, `${rel} imports ${imp}`).not.toMatch(bad);
      for (const bad of FORBIDDEN_CALLS) expect(text, `${rel} mentions ${bad}`).not.toMatch(bad);
    });
  }

  it("only lib/demo/upstream.ts calls fetch on the server; the browser module calls only its own demo routes", () => {
    for (const f of DEMO) {
      const rel = f.slice(ROOT.length + 1).replace(/\\/g, "/");
      const text = readFileSync(f, "utf8");
      if (rel === "lib/demo/upstream.ts") continue;
      const calls = [...text.matchAll(/\bfetch\s*\(\s*([^,)]*)/g)].map((m) => m[1]!.trim());
      if (rel === "lib/demo/client.tsx") {
        expect(calls.length, `${rel} fetch calls`).toBeGreaterThan(0);
        for (const c of calls) expect(['"/api/demo/session"', '"/api/demo/public?" + q'], `${rel} fetches ${c}`).toContain(c);
      } else expect(calls, `${rel} calls fetch`).toEqual([]);
    }
  });

  it("the upstream allowlist names only public, owner-independent plane reads", async () => {
    const { upstreamAllowed } = await import("../lib/demo/upstream");
    for (const p of ["strategies", "strategies/grid/backtest", "marketplace/running", "markets"]) expect(upstreamAllowed("GET", p)).toBe(true);
    for (const p of ["drafts/validate", "markets/order-estimate", "markets/order-preview"]) expect(upstreamAllowed("POST", p)).toBe(true);
    for (const [m, p] of [
      ["GET", "owners/EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v/account"], ["GET", "agents/ag_00000000-0000-0000-0000-000000000000"], ["POST", "deploy/prepare"],
      ["POST", "manual/orders/prepare"], ["POST", "manual/submit"], ["POST", "auth/verify"], ["POST", "sigma/orders"], ["GET", "auth/session"], ["POST", "operations/op_x/submit"],
    ] as const) expect(upstreamAllowed(m, p), m + " " + p).toBe(false);
  });

  it("the demo wallet's placeholder is not a valid Ed25519 signature", async () => {
    const { demoSignature } = await import("../lib/demo/wallet");
    const keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const msg = new TextEncoder().encode("4lpha demo test");
    const sig = await demoSignature(msg);
    expect(sig).toHaveLength(64);
    expect(await crypto.subtle.verify({ name: "Ed25519" }, keys.publicKey, Uint8Array.from(sig), msg)).toBe(false);
  });
});

// ---------------------------------------------------------------- stronger guards (Fable 5.2 audit, finding 7)

import { dirname, resolve as resolvePath } from "node:path";
import { afterEach, vi } from "vitest";

/** Modules outside web/lib/demo a demo module may import (repo-relative, no extension). Anything else fails. */
const OUTSIDE_ALLOWED: Record<string, (file: string, statement: string) => boolean> = {
  "web/lib/serverEnv": (f) => f.endsWith("lib/demo/upstream.ts"),
  // The live plane client, for owner-independent fallbacks only, in the one module with the read allowlist.
  "web/lib/plane": (f) => f.endsWith("lib/demo/upstream.ts"),
  "web/lib/origin": () => true,
  "web/lib/copilot/http": (f) => f.endsWith("app/api/demo/session/route.ts"),
  "web/lib/market/phoenix": () => true,
  "web/lib/market/types": (_f, st) => st.startsWith("import type"),
  "web/lib/agent/message": () => true,
  "web/lib/agent/verify": (f) => f.endsWith("lib/demo/tx.ts"),
  "web/lib/agent/swap": () => true,
  "web/lib/account/publicAgents": (f) => f.endsWith("lib/demo/web-routes.ts"),
  "web/lib/copilot/order/compute": (f) => f.endsWith("lib/demo/copilot.ts"),
  "web/lib/copilot/order/handler": (_f, st) => st.startsWith("import type"),
  "web/lib/copilot/order/paper": (_f, st) => st.startsWith("import type"),
  "web/lib/copilot/engine": (_f, st) => st.startsWith("import type"),
};
const PACKAGES_ALLOWED = new Set(["@solana/kit", "node:crypto", "node:fs", "node:fs/promises", "node:path", "react", "next/navigation"]);
const REPO = join(ROOT, "..");

describe("demo guard: imports from outside lib/demo are an allowlist", () => {
  for (const f of DEMO) {
    const rel = f.slice(ROOT.length + 1).replace(/\\/g, "/");
    it(`${rel} imports only allowed modules`, () => {
      const text = readFileSync(f, "utf8");
      for (const m of text.matchAll(/^(import[^;]*?from\s*['"]([^'"]+)['"]|export[^;]*?from\s*['"]([^'"]+)['"])/gm)) {
        const statement = m[0];
        const spec = (m[2] ?? m[3])!;
        if (!spec.startsWith(".") && !spec.startsWith("@/")) {
          expect(PACKAGES_ALLOWED.has(spec), `${rel} imports package ${spec}`).toBe(true);
          continue;
        }
        const abs = spec.startsWith("@/") ? join(ROOT, spec.slice(2)) : resolvePath(dirname(f), spec);
        const repoRel = abs.slice(REPO.length + 1).replace(/\\/g, "/").replace(/\.(ts|tsx|mjs|js)$/, "");
        if (repoRel.startsWith("web/lib/demo/") || repoRel.startsWith("web/components/demo/")) continue;
        const ok = OUTSIDE_ALLOWED[repoRel];
        expect(ok, `${rel} imports ${repoRel}`).toBeTypeOf("function");
        expect(ok!(rel, statement), `${rel} may not import ${repoRel} this way`).toBe(true);
      }
    });
  }
});

/** Every API route, classified. A route added later fails here until someone decides how Demo Mode treats it. */
const DEMO_BRANCHED = [
  "plane/[...path]", "agent/plane/[...path]", "account", "wallet/usdc", "manual/check", "agent/check", "agent/send",
  "copilot/order", "copilot/turn", "copilot/answer", "copilot/edit", "copilot/retry", "copilot/session", "sigma/status",
];
const DEMO_OWN = ["demo/session", "demo/public"];
/** Public market data, or copilot routes that read no owner and place nothing. */
const PUBLIC = [
  "market/candles/[symbol]", "market/coingecko/health", "market/funding/[symbol]", "market/markets", "market/orderbook/[symbol]", "market/spot/[symbol]",
  "market/stream", "market/tickers", "rpc/health", "copilot/analyze", "copilot/backtest", "copilot/interject",
];
const MARKER = /demoProxy|demoAccount|demoWalletUsdc|demoManualCheck|demoAgentRoute|demoChatExecute|demoCopilotRun|hasDemoCookie/;

function apiRoutes(dir = join(ROOT, "app", "api"), base = ""): string[] {
  let out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out = out.concat(apiRoutes(p, base ? base + "/" + e : e));
    else if (e === "route.ts") out.push(base);
  }
  return out;
}

describe("demo guard: S1 route classification", () => {
  it("classifies every API route, and every branched route calls its demo branch", () => {
    const routes = apiRoutes();
    for (const r of routes) {
      const known = DEMO_BRANCHED.includes(r) || DEMO_OWN.includes(r) || PUBLIC.includes(r);
      expect(known, `unclassified API route ${r}: decide how Demo Mode treats it`).toBe(true);
      if (DEMO_BRANCHED.includes(r)) expect(MARKER.test(readFileSync(join(ROOT, "app", "api", r, "route.ts"), "utf8")), `${r} has no demo branch`).toBe(true);
    }
    for (const r of [...DEMO_BRANCHED, ...DEMO_OWN, ...PUBLIC]) expect(routes, `listed route ${r} no longer exists`).toContain(r);
  });
});

describe("demo guard: an unknown demo cookie never reaches the live backend", () => {
  const ORIGIN = "https://localhost:3443";
  const cookie = "__Host-4lpha-demo=" + "0".repeat(32) + "; 4lpha-demo=1";
  const live = vi.fn(async () => {
    throw new Error("live fetch reached");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    live.mockClear();
  });
  const post = (path: string, body: unknown) => new Request(ORIGIN + path, { method: "POST", headers: { cookie, origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body) });
  const get = (path: string) => new Request(ORIGIN + path, { headers: { cookie } });

  it("plane proxies, account, wallet, checks, send, chat order and Sigma status", async () => {
    vi.stubGlobal("fetch", live);
    vi.stubEnv("PLANE_URL", "https://plane.invalid");
    vi.stubEnv("WEB_SOLANA_RPC_URL", "https://rpc.invalid");
    vi.stubEnv("SIGMA_LIVE_ORDERS", "1");
    const owner = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const ctx = (p: string) => ({ params: Promise.resolve({ path: p.split("/") }) });
    const manual = await import("../app/api/plane/[...path]/route");
    const agent = await import("../app/api/agent/plane/[...path]/route");
    const account = await import("../app/api/account/route");
    const wallet = await import("../app/api/wallet/usdc/route");
    const check = await import("../app/api/manual/check/route");
    const acheck = await import("../app/api/agent/check/route");
    const send = await import("../app/api/agent/send/route");
    const order = await import("../app/api/copilot/order/route");
    const sigma = await import("../app/api/sigma/status/route");
    const answers = [
      await manual.GET(get("/api/plane/owners/" + owner + "/account"), ctx("owners/" + owner + "/account")),
      await manual.POST(post("/api/plane/manual/orders/validate", {}), ctx("manual/orders/validate")),
      await agent.GET(get("/api/agent/plane/strategies"), ctx("strategies")),
      await agent.POST(post("/api/agent/plane/deploy/prepare", {}), ctx("deploy/prepare")),
      await account.GET(get("/api/account?owner=" + owner + "&part=snapshot")),
      await wallet.GET(get("/api/wallet/usdc?owner=" + owner)),
      await check.POST(post("/api/manual/check", { owner, wire: "AA" })),
      await acheck.POST(post("/api/agent/check", { owner, kind: "revoke", wire: "AA" })),
      await send.POST(post("/api/agent/send", { owner, kind: "revoke", signedWire: "AA" })),
      await order.POST(post("/api/copilot/order", { sessionId: "demo-guard-session", action: "execute", orderId: "ord_00000000-0000" })),
    ];
    for (const r of answers) expect([404, 409, 410], "status " + r.status).toContain(r.status);
    const s = (await (await sigma.GET(get("/api/sigma/status"))).json()) as { data: { enabled: boolean } };
    expect(s.data.enabled).toBe(false);
    expect(live).not.toHaveBeenCalled();
  });
});
