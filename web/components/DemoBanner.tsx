"use client";
// A slim, always-on demo label at the top of every page except /copilot, which shows its own.
// Plain statement of what is sample data and what is live, so no screen reads as a real account.
import { usePathname } from "next/navigation";
import "./DemoBanner.css";

export const DEMO_BANNER_TEXT =
  "Demo: account, agents and positions are sample data. Backtest figures are research history, not live results or expected returns. Market prices and funding are live from Phoenix. Nothing is signed or sent.";

export function DemoBanner() {
  const pathname = usePathname();
  if (pathname === "/chat") return null;
  return (
    <div className="demo-banner" role="note" aria-label="Demo notice">
      <svg
        className="demo-banner__icon"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="8.6" />
        <path d="M12 11.2v5.4" />
        <circle cx="12" cy="8.2" r="1.1" fill="currentColor" stroke="none" />
      </svg>
      <span>{DEMO_BANNER_TEXT}</span>
    </div>
  );
}
