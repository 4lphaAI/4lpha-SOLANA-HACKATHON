"use client";
// The demo wallet: a Wallet Standard wallet that exists only in Demo Mode. It holds no key. Its "signatures" are a
// SHA-512 digest of the message, so the app's own flows (sign-in, review, sign, send) run unchanged, while nothing it
// produces can be valid on Solana: a digest is not an Ed25519 signature, the demo address has no key, and the demo
// server answers every send itself (docs/specs/demo-mode.md). Registered by DemoBoot, never in live mode.
import { getTransactionDecoder, getTransactionEncoder } from "@solana/kit";
import { base58Decode } from "./address";

export const DEMO_WALLET_NAME = "4lpha Demo Wallet";
const CHAINS = ["solana:mainnet"] as const;

const ICON =
  "data:image/svg+xml;base64," +
  (typeof btoa === "function"
    ? btoa(
        '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><rect width="96" height="96" rx="22" fill="#1b1f2a"/><rect x="18" y="28" width="60" height="42" rx="8" fill="none" stroke="#f5b84a" stroke-width="5"/><path d="M18 42h60" stroke="#f5b84a" stroke-width="5"/><circle cx="64" cy="56" r="4.5" fill="#f5b84a"/></svg>',
      )
    : "");

const DOMAIN = new TextEncoder().encode("4lpha demo signature, not valid on Solana\n");

/** 64 bytes derived from the message: shaped like a signature, never a valid one. */
export async function demoSignature(message: Uint8Array): Promise<Uint8Array> {
  const input = new Uint8Array(DOMAIN.length + message.length);
  input.set(DOMAIN, 0);
  input.set(message, DOMAIN.length);
  return new Uint8Array(await crypto.subtle.digest("SHA-512", input));
}

/** Puts the demo placeholder signature in the owner's slot of a wire transaction. */
export async function demoSignTransaction(owner: string, wire: Uint8Array): Promise<Uint8Array> {
  const tx = getTransactionDecoder().decode(wire);
  const slots = Object.keys(tx.signatures);
  if (!slots.includes(owner)) throw new Error("This transaction does not ask the demo wallet to sign.");
  const sig = await demoSignature(Uint8Array.from(tx.messageBytes));
  const signatures = { ...tx.signatures, [owner]: sig } as typeof tx.signatures;
  return Uint8Array.from(getTransactionEncoder().encode({ ...tx, signatures }));
}

type Listener = (properties: { accounts?: readonly unknown[] }) => void;

class RegisterWalletEvent extends Event {
  readonly #detail: (api: { register(wallet: unknown): () => void }) => void;
  get detail() {
    return this.#detail;
  }
  constructor(callback: (api: { register(wallet: unknown): () => void }) => void) {
    super("wallet-standard:register-wallet", { bubbles: false, cancelable: false, composed: false });
    this.#detail = callback;
  }
}

/** Registers the demo wallet for this page (Wallet Standard app-ready / register-wallet events). */
export function registerDemoWallet(owner: string): () => void {
  const publicKey = base58Decode(owner);
  if (publicKey.length !== 32) throw new Error("Demo address must be 32 bytes.");
  const listeners = new Set<Listener>();
  const account = Object.freeze({
    address: owner,
    publicKey,
    chains: CHAINS,
    features: ["solana:signTransaction", "solana:signMessage"] as const,
    label: "Demo account",
    icon: ICON,
  });
  let connected = false;
  const wallet = {
    version: "1.0.0" as const,
    name: DEMO_WALLET_NAME,
    icon: ICON,
    chains: CHAINS,
    get accounts() {
      return connected ? [account] : [];
    },
    features: {
      "standard:connect": {
        version: "1.0.0",
        connect: async () => {
          connected = true;
          for (const l of listeners) l({ accounts: [account] });
          return { accounts: [account] };
        },
      },
      "standard:disconnect": {
        version: "1.0.0",
        disconnect: async () => {
          connected = false;
          for (const l of listeners) l({ accounts: [] });
        },
      },
      "standard:events": {
        version: "1.0.0",
        on: (event: string, listener: Listener) => {
          if (event !== "change") return () => {};
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      "solana:signTransaction": {
        version: "1.0.0",
        supportedTransactionVersions: ["legacy", 0],
        signTransaction: async (...inputs: { transaction: Uint8Array; account?: { address?: string } }[]) =>
          Promise.all(inputs.map(async (i) => ({ signedTransaction: await demoSignTransaction(owner, Uint8Array.from(i.transaction)) }))),
      },
      "solana:signMessage": {
        version: "1.0.0",
        signMessage: async (...inputs: { message: Uint8Array }[]) =>
          Promise.all(inputs.map(async (i) => ({ signedMessage: Uint8Array.from(i.message), signature: await demoSignature(Uint8Array.from(i.message)) }))),
      },
    },
  };
  let unregister: (() => void) | null = null;
  const callback = (api: { register(w: unknown): () => void }) => {
    if (!unregister) unregister = api.register(wallet);
  };
  const onReady = (e: Event) => callback((e as CustomEvent<{ register(w: unknown): () => void }>).detail);
  window.addEventListener("wallet-standard:app-ready", onReady);
  try {
    window.dispatchEvent(new RegisterWalletEvent(callback));
  } catch {
    // The app-ready listener above still registers it.
  }
  return () => {
    window.removeEventListener("wallet-standard:app-ready", onReady);
    unregister?.();
    unregister = null;
  };
}
