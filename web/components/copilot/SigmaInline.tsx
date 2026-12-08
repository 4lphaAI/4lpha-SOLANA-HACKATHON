"use client";

import { useEffect, useState } from "react";
import type React from "react";
import type { PageContext } from "@/lib/copilot/page";
import { Icon } from "@/components/ds/Icon";
import { Copilot } from "./Copilot";

type Props = {
  page: PageContext;
  placeholder?: string;
  suggestions?: string[];
  /** Filled with a send function, so a page button (Analyze) can ask Sigma too. */
  sendRef?: React.RefObject<((text: string) => void) | null>;
  onUserSend?: (text: string) => void;
  /** Messages the page answers itself (see Copilot). */
  intercept?: React.ComponentProps<typeof Copilot>["intercept"];
  /** Trade screen: a valid chat order fills the Manual ticket (see Copilot). */
  onReviewOrder?: React.ComponentProps<typeof Copilot>["onReviewOrder"];
  className?: string;
};

/**
 * Sigma inside a page panel (trade screen AI Copilot tab, a strategy's Ask AI tab): the same copilot, with
 * the screen's market or setup sent along, a taller box and no welcome screen. Nothing is signed from here.
 */
export default function SigmaInline({ page, placeholder, suggestions = [], sendRef, onUserSend, intercept, onReviewOrder, className }: Props) {
  const [sessionId, setSessionId] = useState(() => crypto.randomUUID());
  const [hasMessages, setHasMessages] = useState(false);
  // While Sigma sits in the page, the floating launcher would only cover its box: hide it.
  useEffect(() => {
    document.body.dataset.sigmaInline = "1";
    return () => {
      delete document.body.dataset.sigmaInline;
    };
  }, []);
  return (
    <div className={`sw--compact sigma-inline${className ? ` ${className}` : ""}`}>
      {/* New chat: a fresh session. The chat itself stays while the page's other tabs are open. */}
      {hasMessages && (
        <button type="button" className="sw-iconbtn sigma-inline__new" aria-label="New chat" title="New chat"
          onClick={() => { setHasMessages(false); setSessionId(crypto.randomUUID()); }}>
          <Icon name="plus" size={15} />
        </button>
      )}
      <Copilot key={sessionId} sessionId={sessionId} onHasMessages={setHasMessages} inline surface="panel" minimalHome page={page} placeholder={placeholder} suggestions={suggestions} sendRef={sendRef} onUserSend={onUserSend} intercept={intercept} onReviewOrder={onReviewOrder} />
    </div>
  );
}
