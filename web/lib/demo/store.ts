// Demo sessions and their virtual accounts, held in this web server's memory (globalThis, so a dev reload keeps them).
// A session is a random 128-bit id in the HttpOnly cookie __Host-4lpha-demo; the server binds it to one demo owner
// address ("Demo..."), so a demo request can only ever read or change its own virtual account. Optional persistence
// to a JSON file (DEMO_STATE_FILE) survives a restart. Limits: MAX_SESSIONS, idle expiry, per-IP creation rate.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { demoAddress } from "./address";
import { deposit, newAccount, type Account } from "./exchange";
import { log as agentLog } from "./agents/types";
import type { DemoAgent } from "./agents/types";

export const DEMO_COOKIE = "__Host-4lpha-demo";
/** Readable flag so the browser knows to start the demo wallet before any request (not an identity). */
export const DEMO_FLAG_COOKIE = "4lpha-demo";
/** Virtual USDC in the Phoenix account when a demo starts (operator, 2026-12-08: ready to use, no deposit needed). */
export const START_ACCOUNT_USDC = 1000;
/** The wallet starts empty: Deposit tops the account up with virtual USDC (TOP_UP_USDC at a time). */
export const START_WALLET_USDC = 0;
/** The most one Deposit adds when the wallet holds less (the demo faucet). */
export const TOP_UP_USDC = 1000;
export const START_WALLET_SOL = 0.05;
export const MAX_SESSIONS = 5000;
export const IDLE_MS = 14 * 86_400_000;
const SID = /^[0-9a-f]{32}$/;

export interface DemoOperation {
  id: string;
  kind: string;
  createdAt: number;
  expiresAt: number;
  /** "submitting": the signed copy arrived and runs now (a second submit of the same operation is refused). */
  status: "prepared" | "submitting" | "confirmed" | "failed" | "expired";
  signature: string | null;
  /** What runs when the owner's demo signature arrives; validated again at that moment. */
  payload: Record<string, unknown>;
  /** The unsigned message the browser reviewed (base64), to match the signed copy. */
  messageBase64: string;
  result?: Record<string, unknown>;
  error?: string;
}

export interface DemoState {
  sid: string;
  owner: string;
  createdAt: number;
  lastSeen: number;
  walletUsdc: number;
  walletSol: number;
  signedIn: boolean;
  phoenixSession: boolean;
  account: Account;
  agents: DemoAgent[];
  operations: Record<string, DemoOperation>;
  /** Chat order drafts executed on this account (copilot), by draft id, so one draft runs once. */
  chatOrders: Record<string, { at: number; orderId: string | null }>;
  /** Daily account PnL closes at 00:00 UTC (the account page's chart), oldest first. */
  pnlLog: { time: number; pnl: number; funding: number }[];
}

interface Registry {
  sessions: Map<string, DemoState>;
  byOwner: Map<string, string>;
  created: Map<string, number[]>;
  savedAt: number;
  loaded: boolean;
  /** Sessions held in memory across a code reload get the per-agent account migration once. */
  agentAccounts?: boolean;
}

const g = globalThis as unknown as { __4lphaDemo?: Registry };
function registry(): Registry {
  if (!g.__4lphaDemo) g.__4lphaDemo = { sessions: new Map(), byOwner: new Map(), created: new Map(), savedAt: 0, loaded: false };
  const r = g.__4lphaDemo;
  if (!r.loaded) {
    r.loaded = true;
    load(r);
  }
  if (!r.agentAccounts) {
    r.agentAccounts = true;
    for (const s of r.sessions.values()) migrateAgents(s);
  }
  return r;
}

export function readCookie(header: string | null, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

/** The demo session this request belongs to, or null (live mode). Touches lastSeen. */
export function demoFrom(req: Request, now = Date.now()): DemoState | null {
  const sid = readCookie(req.headers.get("cookie"), DEMO_COOKIE);
  if (!sid || !SID.test(sid)) return null;
  const s = registry().sessions.get(sid);
  if (!s) return null;
  if (now - s.lastSeen > IDLE_MS) {
    endSession(sid);
    return null;
  }
  s.lastSeen = now;
  return s;
}

/** True when the request carries a demo cookie at all (valid or not): such a request is never served live. */
export function hasDemoCookie(req: Request): boolean {
  return readCookie(req.headers.get("cookie"), DEMO_COOKIE) !== null;
}

export function sessionByOwner(owner: string): DemoState | null {
  const r = registry();
  const sid = r.byOwner.get(owner);
  return sid ? r.sessions.get(sid) ?? null : null;
}

export function allSessions(): DemoState[] {
  return [...registry().sessions.values()];
}

export class DemoLimit extends Error {}

/** Sign-in and setup challenges and Phoenix nonces, by session, shared through globalThis (route bundles may load this
 *  module more than once). Cleared when a session ends. */
const sharedHolder = globalThis as unknown as { __4lphaDemoShared?: { proofKey: Buffer; challenges: Map<string, { message: string; expiresAt: number }>; phoenixNonces: Map<string, { message: string; expiresAt: number }> } };
export function shared() {
  if (!sharedHolder.__4lphaDemoShared) sharedHolder.__4lphaDemoShared = { proofKey: randomBytes(32), challenges: new Map(), phoenixNonces: new Map() };
  return sharedHolder.__4lphaDemoShared;
}

/** Sessions seen within this window are never dropped to make room: the demo answers "full" instead. */
const PROTECT_MS = 3_600_000;

/** Creates a session for an IP: at most 20 an hour per IP and MAX_SESSIONS in all (the idlest is dropped first). */
export function createSession(ip: string, now = Date.now()): DemoState {
  const r = registry();
  const recent = (r.created.get(ip) ?? []).filter((t) => now - t < 3_600_000);
  if (recent.length >= 20) throw new DemoLimit("Too many demo accounts from this network. Try again in an hour.");
  for (const s of r.sessions.values()) if (now - s.lastSeen > IDLE_MS) endSession(s.sid);
  if (r.sessions.size >= MAX_SESSIONS) {
    const idlest = [...r.sessions.values()].sort((a, b) => a.lastSeen - b.lastSeen)[0];
    if (!idlest || now - idlest.lastSeen < PROTECT_MS) throw new DemoLimit("The demo is full right now. Try again in a few minutes.");
    endSession(idlest.sid);
  }
  recent.push(now);
  r.created.delete(ip);
  r.created.set(ip, recent);
  // Expiry first, then the oldest entries: never a reset of every budget at once.
  if (r.created.size > 20_000) {
    for (const [k, v] of r.created) if (!v.some((t) => now - t < 3_600_000)) r.created.delete(k);
    for (const k of r.created.keys()) {
      if (r.created.size <= 20_000) break;
      r.created.delete(k);
    }
  }
  const sid = randomBytes(16).toString("hex");
  let owner = demoAddress((n) => randomBytes(n));
  while (r.byOwner.has(owner)) owner = demoAddress((n) => randomBytes(n));
  const s: DemoState = {
    sid, owner, createdAt: now, lastSeen: now, walletUsdc: START_WALLET_USDC, walletSol: START_WALLET_SOL, ...ready(now),
    agents: [], operations: {}, chatOrders: {}, pnlLog: [],
  };
  r.sessions.set(sid, s);
  r.byOwner.set(owner, sid);
  return s;
}

export function endSession(sid: string) {
  const r = registry();
  const s = r.sessions.get(sid);
  if (!s) return;
  r.sessions.delete(sid);
  r.byOwner.delete(s.owner);
  const sh = shared();
  sh.challenges.delete(sid + ":auth");
  sh.challenges.delete(sid + ":setup");
  sh.phoenixNonces.delete(sid);
}

/**
 * A demo starts ready to use, with no wallet step (operator, 2026-12-08): signed in to 4lpha and to Phoenix, and an open
 * Phoenix account that already holds START_ACCOUNT_USDC virtual USDC. The demo cookie is the identity; nothing a sign-in
 * would prove is needed here.
 */
function ready(now: number): Pick<DemoState, "signedIn" | "phoenixSession" | "account"> {
  const account = newAccount(now);
  deposit(account, START_ACCOUNT_USDC, now, "demo");
  return { signedIn: true, phoenixSession: true, account };
}

/** What one Deposit can add: the wallet's USDC, or the demo faucet's TOP_UP_USDC when the wallet holds less. */
export function topUpAvailable(s: Pick<DemoState, "walletUsdc">): number {
  return Math.max(s.walletUsdc, TOP_UP_USDC);
}

/** Starts the account over: same session and address, an empty wallet, 1,000 virtual USDC in the account, no agents. */
export function resetSession(s: DemoState, now = Date.now()) {
  s.walletUsdc = START_WALLET_USDC;
  s.walletSol = START_WALLET_SOL;
  Object.assign(s, ready(now));
  s.agents = [];
  s.operations = {};
  s.chatOrders = {};
  s.pnlLog = [];
}

// __Host- cookies must be Secure with Path=/ and no Domain; browsers accept Secure cookies on http://localhost too.
export function cookieHeaders(sid: string): string[] {
  const attrs = "; Secure; Path=/; SameSite=Lax; Max-Age=" + Math.floor(IDLE_MS / 1000);
  return [DEMO_COOKIE + "=" + sid + "; HttpOnly" + attrs, DEMO_FLAG_COOKIE + "=1" + attrs];
}

export function clearCookieHeaders(): string[] {
  const attrs = "; Secure; Path=/; SameSite=Lax; Max-Age=0";
  return [DEMO_COOKIE + "=; HttpOnly" + attrs, DEMO_FLAG_COOKIE + "=" + attrs];
}

// Persistence: optional, best effort. Bigints are not used in the state, so plain JSON round-trips it.
function file(): string | null {
  const f = process.env.DEMO_STATE_FILE?.trim();
  return f ? f : null;
}

/**
 * Agents from before per-agent accounts (they traded in the main account) have no account of their own: they are
 * stopped, and what they left stays in the main account, which the owner now trades by hand.
 */
export function migrateAgents(s: DemoState, now = Date.now()) {
  for (const a of s.agents) {
    if (a.account && typeof a.account === "object" && Array.isArray(a.account.positions)) continue;
    a.account = newAccount(now);
    a.account.registered = true;
    if (a.state !== "stopped") {
      a.state = "stopped";
      a.heldReason = null;
      a.stoppedAt = now;
      a.finalEquity = true;
      agentLog(a, "stopped", "Stopped by a Demo Mode update. What it held stays in your main account.", now);
    }
    a.revoked = true;
    a.withdrawn = true;
  }
}

function load(r: Registry) {
  const f = file();
  if (!f) return;
  try {
    const raw = JSON.parse(readFileSync(f, "utf8")) as { sessions?: DemoState[] };
    for (const s of raw.sessions ?? []) {
      if (!s || typeof s.sid !== "string" || !SID.test(s.sid) || typeof s.owner !== "string" || !/^Demo[1-9A-HJ-NP-Za-km-z]{40}$/.test(s.owner)) continue;
      if (!s.account || typeof s.account !== "object" || !Array.isArray(s.account.positions) || !Array.isArray(s.account.orders) || !Array.isArray(s.agents)) continue;
      s.pnlLog = Array.isArray(s.pnlLog) ? s.pnlLog : [];
      s.chatOrders = s.chatOrders && typeof s.chatOrders === "object" ? s.chatOrders : {};
      s.operations = s.operations && typeof s.operations === "object" ? s.operations : {};
      migrateAgents(s);
      r.sessions.set(s.sid, s);
      r.byOwner.set(s.owner, s.sid);
    }
  } catch {
    // No file yet, or unreadable: start empty.
  }
}

/** Writes the sessions at most every 30 s (called from the tick loop). */
export function persist(now = Date.now(), force = false) {
  const f = file();
  const r = registry();
  if (!f || (!force && now - r.savedAt < 30_000)) return;
  r.savedAt = now;
  // Asynchronous, owner-only (the file holds session ids), replaced atomically.
  const body = JSON.stringify({ sessions: [...r.sessions.values()] });
  void writeFile(f + ".tmp", body, { mode: 0o600 })
    .then(() => rename(f + ".tmp", f))
    .catch(() => {
      // Best effort: a demo keeps running without persistence.
    });
}
