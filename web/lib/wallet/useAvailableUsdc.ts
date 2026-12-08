"use client";
import { useEffect, useState } from "react";

export function useAvailableUsdc(owner: string | null) {
  const [snapshot, setSnapshot] = useState<{ owner: string; balance: number } | null>(null);
  useEffect(() => {
    // Clear cached data on disconnect, including when reconnecting the same address.
    // oxlint-disable-next-line react/set-state-in-effect
    setSnapshot(null);
    if (!owner) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const response = await fetch("/api/wallet/usdc?owner=" + owner, { cache: "no-store", signal: controller.signal });
        const body = await response.json();
        const data = body.data;
        if (!response.ok || data?.owner !== owner || typeof data.atoms !== "string" || !/^\d+$/.test(data.atoms)) throw Error("Unavailable");
        if (!controller.signal.aborted) setSnapshot({ owner: data.owner, balance: Number(data.atoms) / 1e6 });
      } catch {
        if (!controller.signal.aborted) setSnapshot(null);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 15000);
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [owner]);
  return owner && snapshot?.owner === owner ? snapshot.balance : null;
}

export function availableUsdcLabel(balance: number | null) {
  return balance === null ? "--" : balance.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 }) + " USDC";
}
