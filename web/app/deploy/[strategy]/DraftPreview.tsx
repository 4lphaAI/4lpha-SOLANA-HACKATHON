"use client";

import { useSyncExternalStore } from "react";
import { DRAFT_KEY } from "@/lib/copilot/client";
import { formatMicro } from "@/lib/money";
import type { DraftRequest } from "@/lib/types";

const TTL_MS = 10 * 60_000;
let taken: { draft: DraftRequest | null } | null = null;

/** Reads the copilot hand-off once, drops it, and ignores it after 10 minutes. */
function takeDraft(): DraftRequest | null {
  if (taken) return taken.draft;
  taken = { draft: null };
  try {
    const raw = sessionStorage.getItem(DRAFT_KEY);
    sessionStorage.removeItem(DRAFT_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as { v?: number; normalized?: DraftRequest; savedAt?: number };
    if (v.v === 1 && v.normalized && typeof v.savedAt === "number" && Date.now() - v.savedAt < TTL_MS) taken.draft = v.normalized;
  } catch {
    // nothing to pre-fill
  }
  return taken.draft;
}

const subscribe = () => () => {};

export function DraftPreview() {
  const draft = useSyncExternalStore(subscribe, takeDraft, () => null);
  if (!draft) return <p className="deploy-stub__text">No draft from the copilot.</p>;
  return (
    <p className="deploy-stub__text">
      Pre-filled from the copilot: {draft.market}, <span className="fl-num">{formatMicro(draft.amountMicro)} USDC</span>, {draft.preset} preset.
    </p>
  );
}
