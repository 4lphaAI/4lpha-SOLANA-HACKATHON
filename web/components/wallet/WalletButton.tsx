"use client";
// Header wallet control: "Connect wallet" when no wallet is connected; otherwise the wallet's
// icon and short address with a menu (copy, Solscan, disconnect). Also renders the connect modal.
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { shortAddress, useWallet } from "../../lib/wallet/WalletProvider";
import { useDemo } from "../../lib/demo/client";
import { TryDemoButton } from "../demo/DemoModeBar";

const WALLET_ICON = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="5.6" width="18" height="12.8" rx="2.4" />
    <path d="M3 10.1h18" />
    <circle cx="16.6" cy="14.6" r="1.3" fill="currentColor" stroke="none" />
  </svg>
);

export function WalletModal() {
  const { wallets, modalOpen, closeModal, connect, connecting, error } = useWallet();
  useEffect(() => {
    if (!modalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeModal();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [modalOpen, closeModal]);
  const demo = useDemo().status !== "off";
  if (!modalOpen || typeof document === "undefined") return null;
  const hasSolflare = demo || wallets.some((w) => /solflare/i.test(w.name));
  const hasPhantom = demo || wallets.some((w) => /phantom/i.test(w.name));
  // Portal to <body>: the sticky header uses backdrop-filter, which would trap a fixed overlay.
  return createPortal(
    <div
      className="fl-scrim sol-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) closeModal();
      }}
      style={{ fontFamily: "var(--font-sans)", color: "var(--ink-1)" }}
    >
      <div className="fl-modal" role="dialog" aria-labelledby="wallet-title" style={{ maxWidth: "400px" }}>
        <div className="fl-modal__head">
          <span id="wallet-title" className="fl-modal__title">{"Connect a wallet"}</span>
          <button type="button" className="fl-iconbtn" aria-label="Close" onClick={closeModal}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </div>
        <div className="fl-modal__body" style={{ gap: "10px" }}>
          <span style={{ fontSize: "13px", lineHeight: 1.45, color: "var(--ink-2)" }}>
            {"Your wallet stays the owner of your Phoenix account. Connecting shares your public address only; nothing is signed here."}
          </span>
          {wallets.map((w) => {
            const busy = connecting === w.name;
            const rec = /solflare/i.test(w.name);
            return (
              <button
                key={w.name}
                type="button"
                className="sol-mkrow"
                disabled={!!connecting}
                onClick={() => void connect(w)}
                style={{ display: "flex", alignItems: "center", gap: "12px", width: "100%", height: "52px", padding: "0 14px", border: "1px solid " + (rec ? "var(--brand-line)" : "var(--line-2)"), borderRadius: "10px", background: "var(--raised-2)", color: "var(--ink-1)", font: "600 14px/1 var(--font-sans)", cursor: connecting ? "wait" : "pointer", opacity: connecting && !busy ? 0.5 : 1 }}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={w.icon} alt="" width={28} height={28} style={{ width: "28px", height: "28px", borderRadius: "7px", display: "block" }} />
                <span style={{ flex: 1, textAlign: "left" }}>{w.name}</span>
                {busy ? (
                  <span style={{ font: "500 12px/1 var(--font-sans)", color: "var(--ink-2)" }}>{"Check your wallet…"}</span>
                ) : rec ? (
                  <span className="sol-tag" style={{ color: "var(--brand)", background: "var(--brand-tint)" }}>{"Recommended"}</span>
                ) : null}
              </button>
            );
          })}
          {!hasSolflare ? (
            <a
              href="https://solflare.com/download"
              target="_blank"
              rel="noreferrer"
              style={{ display: "flex", alignItems: "center", gap: "12px", height: "52px", padding: "0 14px", border: "1px dashed var(--line-2)", borderRadius: "10px", color: "var(--ink-1)", textDecoration: "none", font: "600 14px/1 var(--font-sans)" }}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/assets/solflare.svg" alt="" width={28} height={28} style={{ width: "28px", height: "28px", borderRadius: "7px", display: "block" }} />
              <span style={{ flex: 1 }}>{"Get Solflare"}</span>
              <span style={{ font: "500 12px/1 var(--font-sans)", color: "var(--ink-3)" }}>{"Not detected"}</span>
            </a>
          ) : null}
          {!hasPhantom ? (
            <a
              href="https://phantom.com/download"
              target="_blank"
              rel="noreferrer"
              style={{ display: "flex", alignItems: "center", gap: "12px", height: "52px", padding: "0 14px", border: "1px dashed var(--line-2)", borderRadius: "10px", color: "var(--ink-1)", textDecoration: "none", font: "600 14px/1 var(--font-sans)" }}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/assets/phantom.svg" alt="" width={28} height={28} style={{ width: "28px", height: "28px", borderRadius: "7px", display: "block" }} />
              <span style={{ flex: 1 }}>{"Get Phantom"}</span>
              <span style={{ font: "500 12px/1 var(--font-sans)", color: "var(--ink-3)" }}>{"Not detected"}</span>
            </a>
          ) : null}
          <span style={{ fontSize: "12px", lineHeight: 1.45, color: "var(--ink-3)" }}>
            {demo ? "Demo mode: the demo wallet holds virtual USDC only and signs nothing on Solana." : "4lpha supports Solflare and Phantom."}
          </span>
          <TryDemoButton variant="modal" />
          {error ? <span role="alert" style={{ fontSize: "12px", color: "var(--loss)" }}>{error}</span> : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default function WalletButton() {
  const { address, wallet, openModal, disconnect } = useWallet();
  const demo = useDemo();
  const inDemo = demo.status !== "off";
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (boxRef.current && e.target instanceof Node && !boxRef.current.contains(e.target)) setOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [open]);

  // An ended demo session has no demo wallet to connect: offer a new demo instead.
  if (!address && demo.status === "expired") {
    return (
      <button type="button" className="fl-btn fl-btn--primary" disabled={demo.busy} onClick={() => void demo.start("/")}>
        {"Start a new demo"}
      </button>
    );
  }

  if (!address) {
    return (
      <>
        <TryDemoButton />
        <button type="button" className="fl-btn fl-btn--primary" onClick={openModal}>
          {WALLET_ICON}
          {inDemo ? "Connect demo wallet" : "Connect wallet"}
        </button>
        <WalletModal />
      </>
    );
  }

  const item = { display: "flex", alignItems: "center", gap: "8px", width: "100%", height: "34px", padding: "0 10px", border: "none", borderRadius: "6px", background: "transparent", color: "var(--ink-1)", font: "500 13px/1 var(--font-sans)", textDecoration: "none", cursor: "pointer", textAlign: "left" } as const;
  // Try demo stays reachable while a real wallet is connected (in the header, and in the wallet menu on a narrow
  // screen): the wallet reconnects by itself a moment after the page loads, so a button shown only without a wallet
  // would flash and then vanish.
  return (
    <>
    <TryDemoButton variant="wallet" />
    <div ref={boxRef} style={{ position: "relative", flexShrink: 0 }}>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        style={{ display: "flex", alignItems: "center", gap: "8px", height: "34px", padding: "0 10px 0 8px", border: "1px solid var(--line-2)", borderRadius: "6px", background: "var(--raised)", color: "var(--ink-1)", font: "600 13px/1 var(--font-sans)", whiteSpace: "nowrap", cursor: "pointer" }}
      >
        {wallet ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={wallet.icon} alt="" width={18} height={18} style={{ width: "18px", height: "18px", borderRadius: "5px", display: "block" }} />
        ) : WALLET_ICON}
        <span className="fl-num">{shortAddress(address)}</span>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" style={{ color: "var(--ink-3)" }}>
          <path d="M7 10l5 5 5-5" />
        </svg>
      </button>
      {open ? (
        <div role="menu" style={{ position: "absolute", right: 0, top: "40px", zIndex: 90, width: "210px", padding: "6px", border: "1px solid var(--line-2)", borderRadius: "10px", background: "var(--raised)", boxShadow: "var(--shadow-modal)" }}>
          <div style={{ padding: "6px 10px 8px", font: "400 11px/1.4 var(--font-sans)", color: "var(--ink-3)" }}>{(wallet?.name ?? "Wallet") + " · " + shortAddress(address)}</div>
          <button
            type="button"
            role="menuitem"
            className="sol-mkrow"
            style={item}
            onClick={() => {
              void navigator.clipboard?.writeText(address).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              });
            }}
          >
            {copied ? "Copied" : "Copy address"}
          </button>
          {inDemo ? null : (
            <a role="menuitem" className="sol-mkrow" style={item} href={"https://solscan.io/account/" + address} target="_blank" rel="noreferrer">
              {"View on Solscan"}
            </a>
          )}
          {inDemo ? null : (
            <button
              type="button"
              role="menuitem"
              className="sol-mkrow"
              style={item}
              disabled={demo.busy}
              onClick={() => {
                setOpen(false);
                void demo.start();
              }}
            >
              {"Try demo (virtual USDC)"}
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="sol-mkrow"
            style={{ ...item, color: "var(--loss)" }}
            onClick={() => {
              setOpen(false);
              void (inDemo ? demo.exit() : disconnect());
            }}
          >
            {inDemo ? "Exit demo" : "Disconnect"}
          </button>
        </div>
      ) : null}
    </div>
    </>
  );
}

/** Inline short address of the connected wallet, or a fallback text. */
export function WalletAddress({ fallback = "not connected" }: { fallback?: string }) {
  const { address } = useWallet();
  return <>{address ? shortAddress(address) : fallback}</>;
}

/** Name of the connected wallet, or a fallback text. */
export function WalletName({ fallback = "Wallet" }: { fallback?: string }) {
  const { wallet } = useWallet();
  return <>{wallet?.name ?? fallback}</>;
}
