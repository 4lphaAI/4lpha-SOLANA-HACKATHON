// Browser side of Analyze: one POST, and the local time at which the card expires.
export type AnalyzeRequest =
  | { kind: "trade"; symbol: string }
  /** `allowed`: preset ids the page can deploy now (for example Grid ranges whose minimum fits the maximum). */
  | { kind: "strategy"; strategy: "futures-dca" | "grid" | "neutral-carry"; market: string; allowed?: string[] };

export type AnalyzeResult<T> = { ok: true; data: T; expiresAtLocal: number } | { ok: false; message: string };

export async function requestAnalysis<T extends { expiresInMs: number }>(req: AnalyzeRequest, signal?: AbortSignal): Promise<AnalyzeResult<T>> {
  try {
    const res = await fetch("/api/copilot/analyze", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req), cache: "no-store", signal });
    const json = (await res.json().catch(() => null)) as { data?: T; error?: { message?: string } } | null;
    if (!res.ok || !json?.data) return { ok: false, message: json?.error?.message ?? "The analysis is unavailable right now. Try again in a minute." };
    // Counted from when this browser received it, so a wrong local clock cannot keep a card alive.
    return { ok: true, data: json.data, expiresAtLocal: Date.now() + Math.max(0, Number(json.data.expiresInMs) || 0) };
  } catch {
    return { ok: false, message: "The analysis is unavailable right now. Try again in a minute." };
  }
}

/** "29m" or "45s" left, for the card's meta row. */
export function timeLeft(expiresAtLocal: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((expiresAtLocal - now) / 1000));
  return s >= 60 ? `${Math.ceil(s / 60)}m` : `${s}s`;
}
