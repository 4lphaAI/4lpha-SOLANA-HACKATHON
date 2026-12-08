import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./fonts.css";
import "./design.css";
import "./globals.css";
import "./overlay.css";
import "./copilot/copilot.css";
import { WalletProvider } from "../lib/wallet/WalletProvider";
import { WallpaperProvider } from "../components/wallpaper/Wallpaper";
import { GlobalLauncher } from "../components/copilot/GlobalLauncher";
import { DemoProvider } from "../lib/demo/client";
import { DemoModeBar } from "../components/demo/DemoModeBar";

// The public address, for absolute link-preview URLs (override with SITE_URL on another domain).
const SITE_URL = process.env.SITE_URL?.trim() || "https://sol.4lpha.tech";
const TITLE = "4lpha | AI Trading Agent";
// The link preview's headline (social posts and chats).
const SHARE_TITLE = "4lpha AI Trading Agent for Phoenix perpetuals on Solana";
const DESCRIPTION =
  "AI agents that trade Phoenix perps on Solana around the clock. Your Solflare wallet stays the owner: agents can trade.";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: TITLE,
    template: '4lpha | AI Trading Agent | %s',
  },
  description: DESCRIPTION,
  applicationName: "4lpha SOL",
  // The image comes from app/opengraph-image.tsx; X uses it for the large card.
  openGraph: { type: "website", url: "/", siteName: "4lpha", title: SHARE_TITLE, description: DESCRIPTION },
  twitter: { card: "summary_large_image", site: "@4lpha_agent", creator: "@4lpha_agent", title: SHARE_TITLE, description: DESCRIPTION },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        {/* The 2026-12-05 design system uses Inter for text and numbers. */}
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap"
        />
      </head>
      <body>
        <WallpaperProvider>
          <DemoProvider>
            <DemoModeBar />
            <WalletProvider>
              {children}
              <GlobalLauncher />
            </WalletProvider>
          </DemoProvider>
        </WallpaperProvider>
      </body>
    </html>
  );
}
