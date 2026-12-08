"use client";
// Demo Mode in the browser: knows whether this browser is in a demo session, registers the demo wallet for it, and
// offers start, reset and exit. The server decides demo or live from the HttpOnly session cookie alone; the readable
// flag cookie only tells this page to ask (docs/specs/demo-mode.md).
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { registerDemoWallet } from "./wallet";

export type DemoStatus = "off" | "loading" | "on" | "expired";

export interface DemoState {
  readonly status: DemoStatus;
  readonly owner: string | null;
  readonly busy: boolean;
  readonly error: string | null;
  /** Outside Demo Mode: the page shows a demo account or agent (the server said so). */
  readonly publicDemo: boolean;
  start(next?: string): Promise<void>;
  exit(): Promise<void>;
  reset(): Promise<void>;
}

const Ctx = createContext<DemoState>({
  status: "off", owner: null, busy: false, error: null, publicDemo: false,
  start: async () => {}, exit: async () => {}, reset: async () => {},
});

/** The address or agent a public view shows: ?ghost=<address> (account) or /marketplace/runs/<agentId>. */
export function publicTarget(pathname: string, search: string): { owner?: string; agent?: string } | null {
  const run = /^\/marketplace\/runs\/(ag_[0-9a-f-]{36})(?:\/|$)/.exec(pathname);
  if (run) return { agent: run[1] };
  const ghost = new URLSearchParams(search).get("ghost");
  if (ghost && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(ghost)) return { owner: ghost };
  return null;
}

export function hasDemoFlag(): boolean {
  return typeof document !== "undefined" && /(?:^|;\s*)4lpha-demo=1(?:;|$)/.test(document.cookie);
}

async function call(method: "GET" | "POST" | "DELETE", body?: unknown) {
  const res = await fetch("/api/demo/session", {
    method,
    cache: "no-store",
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const json = (await res.json().catch(() => ({}))) as { data?: { owner?: string }; error?: { message?: string } };
  if (!res.ok || json.error) throw new Error(json.error?.message ?? "The demo is not available right now.");
  return json.data ?? {};
}

export function DemoProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<DemoStatus>("off");
  const [owner, setOwner] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [publicDemo, setPublicDemo] = useState(false);
  const pathname = usePathname();

  // Outside Demo Mode, a public view of a demo account or agent is labelled, and its PnL cannot be shared as a picture.
  useEffect(() => {
    if (status !== "off") return;
    let alive = true;
    let last = "";
    const check = () => {
      const target = publicTarget(location.pathname, location.search);
      const key = target ? JSON.stringify(target) : "";
      if (key === last) return;
      last = key;
      if (!target) {
        setPublicDemo(false);
        return;
      }
      const q = target.agent ? "agent=" + encodeURIComponent(target.agent) : "owner=" + encodeURIComponent(target.owner!);
      fetch("/api/demo/public?" + q, { cache: "no-store", credentials: "omit" })
        .then((r) => r.json())
        .then((j: { data?: { demo?: boolean } }) => alive && setPublicDemo(j.data?.demo === true))
        .catch(() => alive && setPublicDemo(false));
    };
    check();
    const timer = setInterval(check, 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [status, pathname]);

  useEffect(() => {
    if (!hasDemoFlag()) return;
    let alive = true;
    // oxlint-disable-next-line react/set-state-in-effect -- the flag cookie is only readable after mount
    setStatus("loading");
    call("GET")
      .then((d) => {
        if (!alive) return;
        if (typeof d.owner !== "string") throw new Error();
        setOwner(d.owner);
        setStatus("on");
      })
      .catch(() => alive && setStatus("expired"));
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (status !== "on" || !owner) return;
    return registerDemoWallet(owner);
  }, [status, owner]);

  // Another tab may start or leave the demo, or the cookie may expire: this tab then reloads, so it never shows the
  // Demo bar while talking to the live backend, or the reverse (docs/specs/demo-mode.md S4).
  useEffect(() => {
    const check = () => {
      if (busy) return;
      if (hasDemoFlag() !== (status !== "off")) location.reload();
    };
    const timer = setInterval(check, 4000);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [status, busy]);

  const start = useCallback(async (next?: string) => {
    setBusy(true);
    setError(null);
    try {
      await call("POST", { action: "start" });
      // The demo wallet connects by itself (WalletProvider); the saved real wallet is left alone for after Exit demo.
      location.assign(next && next.startsWith("/") && !next.startsWith("//") ? next : location.pathname + location.search);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The demo is not available right now.");
      setBusy(false);
    }
  }, []);

  const exit = useCallback(async () => {
    setBusy(true);
    try {
      await call("DELETE");
    } catch {
      // The cookies expire on their own; leave either way.
    }
    try {
      if (localStorage.getItem("4lpha.wallet") === "4lpha Demo Wallet") localStorage.removeItem("4lpha.wallet");
    } catch {
      // ignore
    }
    location.assign("/");
  }, []);

  const reset = useCallback(async () => {
    setBusy(true);
    try {
      await call("POST", { action: "reset" });
    } finally {
      location.reload();
    }
  }, []);

  const value = useMemo(() => ({ status, owner, busy, error, publicDemo, start, exit, reset }), [status, owner, busy, error, publicDemo, start, exit, reset]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useDemo(): DemoState {
  return useContext(Ctx);
}
