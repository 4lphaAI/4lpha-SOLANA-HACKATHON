"use client";
// Wallet connection through the Wallet Standard: Solflare and Phantom only (Solflare first). Connecting only shares the
// wallet's public address with this page: nothing is signed or sent here. 4lpha never asks for a
// seed phrase or a private key.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useWallets } from "@wallet-standard/react";
import type { UiWallet, UiWalletAccount } from "@wallet-standard/react";
import { getWalletFeature } from "@wallet-standard/react";
import { useDemo } from "../demo/client";
import { DEMO_WALLET_NAME } from "../demo/wallet";

const STORAGE_KEY = "4lpha.wallet";
const SOLANA_MAINNET = "solana:mainnet";

type ConnectFeature = { connect: (input?: { silent?: boolean }) => Promise<{ accounts: readonly unknown[] }> };
type DisconnectFeature = { disconnect: () => Promise<void> };

export interface WalletState {
  /** Supported wallets in this browser (Solflare, Phantom) that speak Solana and can connect, Solflare first. */
  readonly wallets: readonly UiWallet[];
  readonly wallet: UiWallet | null;
  readonly account: UiWalletAccount | null;
  readonly address: string | null;
  readonly connecting: string | null;
  readonly error: string | null;
  readonly modalOpen: boolean;
  openModal(): void;
  closeModal(): void;
  connect(wallet: UiWallet): Promise<void>;
  disconnect(): Promise<void>;
}

const Ctx = createContext<WalletState | null>(null);

/** The wallets whose signing changes 4lpha checks (Solflare, Phantom); other wallets are not offered. */
const SUPPORTED_WALLET = /^(solflare|phantom)\b/i;

function isSolanaWallet(w: UiWallet): boolean {
  return SUPPORTED_WALLET.test(w.name.trim()) && w.features.includes("standard:connect") && w.chains.some((c) => c.startsWith("solana:"));
}

/** Demo Mode offers the demo wallet alone (docs/specs/demo-mode.md): a real wallet is never connected in a demo session,
 *  and the demo wallet is never offered outside one. */
function offered(w: UiWallet, demo: boolean): boolean {
  if (demo) return w.name === DEMO_WALLET_NAME && w.features.includes("standard:connect");
  return w.name !== DEMO_WALLET_NAME && isSolanaWallet(w);
}

function pickAccount(w: UiWallet | null, prefer: string | null): UiWalletAccount | null {
  if (!w) return null;
  const sol = w.accounts.filter((a) => a.chains.length === 0 || a.chains.includes(SOLANA_MAINNET) || a.chains.some((c) => c.startsWith("solana:")));
  return sol.find((a) => a.address === prefer) ?? sol[0] ?? null;
}

function message(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  if (/reject|denied|cancel/i.test(text)) return "You closed the wallet request. Nothing was shared.";
  return "The wallet did not connect. Open it, unlock it and try again.";
}

export function WalletProvider({ children }: { children: ReactNode }) {
  const all = useWallets();
  const demo = useDemo().status !== "off";
  const wallets = useMemo(
    () => all.filter((w) => offered(w, demo)).sort((a, b) => Number(/solflare/i.test(b.name)) - Number(/solflare/i.test(a.name))),
    [all, demo],
  );
  const [walletName, setWalletName] = useState<string | null>(null);
  const [preferAddress, setPreferAddress] = useState<string | null>(null);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const triedSilent = useRef(false);

  const wallet = wallets.find((w) => w.name === walletName) ?? null;
  const account = pickAccount(wallet, preferAddress);

  const connect = useCallback(async (w: UiWallet, silent = false) => {
    if (!silent) {
      setError(null);
      setConnecting(w.name);
    }
    try {
      const feature = getWalletFeature(w, "standard:connect") as ConnectFeature;
      await feature.connect(silent ? { silent: true } : undefined);
      setWalletName(w.name);
      setPreferAddress(null);
      try {
        // The demo wallet connects by itself in a demo session; keeping the real wallet's name lets it reconnect after Exit demo.
        if (w.name !== DEMO_WALLET_NAME) localStorage.setItem(STORAGE_KEY, w.name);
      } catch {
        // Private mode: no auto-reconnect.
      }
      if (!silent) setModalOpen(false);
    } catch (err) {
      if (!silent) setError(message(err));
    } finally {
      if (!silent) setConnecting(null);
    }
  }, []);

  const disconnect = useCallback(async () => {
    const w = wallet;
    setWalletName(null);
    setPreferAddress(null);
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
    if (w && w.features.includes("standard:disconnect")) {
      try {
        await (getWalletFeature(w, "standard:disconnect") as DisconnectFeature).disconnect();
      } catch {
        // The page has forgotten the wallet either way.
      }
    }
  }, [wallet]);

  // Demo Mode needs no wallet step: the demo wallet connects by itself as soon as it is registered, whatever was saved.
  const demoOn = useDemo().status === "on";
  useEffect(() => {
    if (!demoOn || walletName) return;
    const w = wallets.find((x) => x.name === DEMO_WALLET_NAME);
    // oxlint-disable-next-line react/set-state-in-effect -- connect() sets state only after the wallet answers
    if (w) void connect(w, true);
  }, [demoOn, wallets, walletName, connect]);

  // Reconnect quietly to the wallet used last time (the wallet decides; no prompt).
  useEffect(() => {
    if (demoOn || triedSilent.current || walletName) return;
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(STORAGE_KEY);
    } catch {
      return;
    }
    const w = saved ? wallets.find((x) => x.name === saved) : undefined;
    if (!w) return;
    triedSilent.current = true;
    // oxlint-disable-next-line react/set-state-in-effect -- connect() sets state only after the wallet answers
    void connect(w, true);
  }, [demoOn, wallets, walletName, connect]);

  const value = useMemo<WalletState>(
    () => ({
      wallets,
      wallet,
      account,
      address: account?.address ?? null,
      connecting,
      error,
      modalOpen,
      openModal: () => {
        setError(null);
        setModalOpen(true);
      },
      closeModal: () => setModalOpen(false),
      connect: (w) => connect(w),
      disconnect,
    }),
    [wallets, wallet, account, connecting, error, modalOpen, connect, disconnect],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useWallet(): WalletState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useWallet must be used inside WalletProvider");
  return v;
}

export function shortAddress(address: string): string {
  return address.length > 10 ? address.slice(0, 4) + "…" + address.slice(-4) : address;
}
