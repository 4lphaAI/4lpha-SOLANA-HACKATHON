// The top bar of /chat, in the Trade screen's header style (components/design/Trade.jsx): the main nav with Chat
// highlighted, the network pill and the real wallet button. The marketplace's MarketplaceHeader is the run-view
// header (owner and read-only badge) and stays as it is. The wallpaper button is the app's (same as Trade).
import WalletButton from "../wallet/WalletButton";
import { WallpaperButton } from "../wallpaper/Wallpaper";
import { XNavLink } from "../XNavLink";

const link = { display: "flex", alignItems: "center", height: "28px", padding: "0 10px", borderRadius: "6px", font: "500 13px/1 var(--font-sans)", textDecoration: "none" } as const;

export function ChatHeader() {
  return (
    <header className="fl-header">
      <a href="/" aria-label="4lpha home" style={{ display: "flex", alignItems: "center", textDecoration: "none" }}>
        <img src="/assets/design/logo-wordmark.png" alt="4lpha" style={{ height: "24px", width: "auto", display: "block" }} />
      </a>
      <nav className="sol-hide-sm" aria-label="Main navigation" style={{ display: "flex", alignItems: "center", gap: "2px" }}>
        <a href="/chat" className="fl-navlink fl-navlink--active" aria-current="page" style={{ ...link, color: "var(--brand)" }}>
          Chat
        </a>
        <a href="/" className="fl-navlink" style={{ ...link, color: "var(--text-muted)" }}>
          Marketplace
        </a>
        <a href="/trade/sol" className="fl-navlink" style={{ ...link, color: "var(--text-muted)" }}>
          Trade
        </a>
        <a href="/agent" className="fl-navlink" style={{ ...link, color: "var(--text-muted)" }}>
          Account
        </a>
        <XNavLink />
        <a href="https://docs.4lpha.tech/sol" target="_blank" rel="noopener noreferrer" className="fl-navlink" style={{ ...link, gap: "6px", color: "var(--text-muted)" }}>
          Docs
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M13.6 4.6h5.8v5.8M19.4 4.6 11 13" />
            <path d="M18 13.6v4.4a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5V7.5A1.5 1.5 0 0 1 6 6h4.4" />
          </svg>
        </a>
      </nav>
      <div style={{ display: "flex", alignItems: "center", gap: "8px", marginLeft: "auto" }}>
        <button type="button" className="fl-netbtn" aria-label="Network: Solana">
          <img src="/assets/design/coin-sol.svg" alt="" width="16" height="16" />
          <span>SOLANA</span>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M7 10l5 5 5-5" />
          </svg>
        </button>
        <WallpaperButton />
        <WalletButton />
      </div>
    </header>
  );
}
