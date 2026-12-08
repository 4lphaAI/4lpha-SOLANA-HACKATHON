"use client";
import { usePathname } from "next/navigation";
import { sanitizeContext } from "./CopilotPanel";
import { AskSigmaButton } from "./AskSigmaButton";

/** Derives a CopilotPanelContext from the current route. */
function contextForPath(pathname: string) {
  if (pathname.startsWith("/agent")) return sanitizeContext({ page: "agent" });
  if (pathname.startsWith("/strategies/neutral-carry")) return sanitizeContext({ page: "strategy", strategyId: "neutral-carry" });
  if (pathname.startsWith("/strategies/grid")) return sanitizeContext({ page: "strategy", strategyId: "grid" });
  if (pathname.startsWith("/strategies/regime-switch")) return sanitizeContext({ page: "strategy", strategyId: "regime" });
  return sanitizeContext({ page: "home" });
}

/**
 * Floating Sigma launcher shown on every page except /chat (which has the
 * full-page workspace) and /screens (the design preview).
 */
export function GlobalLauncher() {
  const pathname = usePathname();
  if (pathname === "/chat" || pathname === "/copilot" || pathname.startsWith("/screens")) return null;
  return <AskSigmaButton context={contextForPath(pathname)} />;
}
