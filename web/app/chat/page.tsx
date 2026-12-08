import type { Metadata } from "next";
import { ChatHeader } from "@/components/copilot/ChatHeader";
import { SigmaWorkspace } from "@/components/copilot/SigmaWorkspace";
import TickerScreen from "@/components/design/Ticker";

export const metadata: Metadata = { title: "Chat" };

// The full Sigma copilot. "Ask Copilot" links open it with a question typed: /chat?q=...
export default async function ChatPage({ searchParams }: { searchParams: Promise<{ q?: string | string[] }> }) {
  const { q } = await searchParams;
  const initial = (Array.isArray(q) ? q[0] : q)?.slice(0, 500) ?? "";
  return (
    // wallpaper-page: the app's chosen wallpaper shows behind the chat (components/wallpaper/wallpaper.css).
    <div className="fl-page sw-page wallpaper-page">
      <ChatHeader />
      <SigmaWorkspace initialQuestion={initial} />
      {/* The app's footer ticker, as on Marketplace and Trade. */}
      <div className="sol-ticker" style={{ flex: "none" }}>
        <TickerScreen />
      </div>
    </div>
  );
}
