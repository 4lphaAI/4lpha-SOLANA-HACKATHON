'use client';
// The Arbitrage spot leg drawn on the spot chart: its size is the agent's verified swap record (what is left after any
// auto-sale), its entry is the price the owner's swap paid (USDC in / tokens out, from the swap's activity item, so
// fees and slippage are in it), and its PnL is that leg alone at the chart's own spot price. Display only.
import { useEffect, useState } from 'react';
import { SWAP_ASSETS, isSwapMarket } from './swap';
import type { ActivityItem, AgentView } from './types';

export interface SpotLeg {
  /** The spot token, e.g. wETH. */
  readonly symbol: string;
  /** Whole tokens the agent still holds from the swap. */
  readonly size: number;
  /** USDC paid per token. */
  readonly entry: number;
}

/** What the chart badge needs (the same shape as the perp chart's position). */
export interface SpotBadge {
  readonly side: 'Long';
  readonly entry: number;
  readonly pnl: number | null;
  readonly pnlText: string;
  readonly label: string;
  readonly liquidation: number;
}

// "Swapped 7.23 USDC for 0.00500123 wETH of spot collateral." (plane and Demo Mode). A swap back reads "... back to USDC".
const SWAP_IN = /^Swapped ([0-9]+(?:\.[0-9]+)?) USDC for ([0-9]+(?:\.[0-9]+)?) (\S+) of spot collateral/;

/** The price per token of the newest swap in among these items, or null. */
export function swapInPrice(items: readonly ActivityItem[]): number | null {
  const hits = items.filter((i) => i.kind === 'swapped' && SWAP_IN.test(i.text)).sort((x, y) => Date.parse(y.t) - Date.parse(x.t));
  const m = hits[0] ? SWAP_IN.exec(hits[0].text) : null;
  if (!m) return null;
  const usdc = Number(m[1]), base = Number(m[2]);
  return usdc > 0 && base > 0 ? usdc / base : null;
}

/** True when the agent runs the Arbitrage legs now (Smart Switch only in its Arbitrage mode). */
export const carryActive = (a: AgentView) =>
  a.state !== 'stopped' && !a.stoppedAt && (a.strategyId === 'neutral-carry' || (a.strategyId === 'regime' && a.regime?.mode === 'carry'));

/** The spot leg of an active Arbitrage agent, or null when it holds none or the entry is unknown. */
export function spotLeg(a: AgentView | null | undefined, entry: number | null): SpotLeg | null {
  if (!a || !carryActive(a) || !isSwapMarket(a.market) || entry === null || !(entry > 0)) return null;
  const size = Number(a.swap?.remaining);
  return Number.isFinite(size) && size > 0 ? { symbol: SWAP_ASSETS[a.market].symbol, size, entry } : null;
}

const price = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const quantity = new Intl.NumberFormat('en-US', { maximumFractionDigits: 8 });

/** The badge for the spot leg at the chart's last close (PnL unknown without a price). */
export function spotBadge(leg: SpotLeg, last: number | null): SpotBadge {
  const pnl = last !== null && last > 0 ? (last - leg.entry) * leg.size : null;
  const pnlText = pnl === null ? 'PnL --' : 'PnL ' + (pnl < 0 ? '-' : pnl > 0 ? '+' : '') + '$' +
    Math.abs(pnl).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: pnl !== 0 && Math.abs(pnl) < 0.01 ? 6 : 2 });
  return { side: 'Long', entry: leg.entry, pnl, pnlText, liquidation: 0,
    label: 'Spot ' + quantity.format(leg.size) + ' ' + leg.symbol + ' @ $' + price.format(leg.entry) };
}

type ActivityRead = (agentId: string, cursor?: string, signal?: AbortSignal) => Promise<{ items: readonly ActivityItem[]; nextCursor: string | null }>;

/**
 * The swap in's price for one agent. The swap is the first event of a run, so on a long run it can sit past the first
 * activity page: follow the cursor (at most 8 pages). Found once, it is kept: a run has one swap in.
 */
export function useSpotEntry(agentId: string | null, read: ActivityRead): number | null {
  const [found, setFound] = useState<{ id: string; entry: number } | null>(null);
  const done = found !== null && found.id === agentId;
  useEffect(() => {
    if (!agentId || done) return;
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = async () => {
      let cursor: string | undefined;
      try {
        for (let page = 0; page < 8; page++) {
          const r = await read(agentId, cursor, ctl.signal);
          const entry = swapInPrice(r.items);
          if (entry !== null) { if (!ctl.signal.aborted) setFound({ id: agentId, entry }); return; }
          if (!r.nextCursor) break;
          cursor = r.nextCursor;
        }
      } catch {
        // A busy read: try again below.
      }
      // No swap in yet (the agent waits for the owner's swap) or a failed read: look again later.
      if (!ctl.signal.aborted) timer = setTimeout(look, 30_000);
    };
    void look();
    return () => { ctl.abort(); clearTimeout(timer); };
  }, [agentId, done, read]);
  return done ? found.entry : null;
}
