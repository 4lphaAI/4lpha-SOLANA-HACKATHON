// The Futures DCA status block of the agent view (docs/specs/futures-dca.md section 9, docs/API.md "Futures DCA status"):
// display only, read from the hosted worker's persisted ledger. Nothing here reaches a transaction; prices are the
// engine's own tick integers rendered as USD for the dashboard.
import { formatScaled, USDC_DECIMALS } from '../../lib/decimal.ts';
import type { DcaSession } from '../../store/dca-execution.ts';
import { dcaLedgerFromJson } from './engine.ts';
import type { DcaAgentPhase, DcaRoundPhase, DcaSettlement } from './io.ts';
import { bracketFor, provisionalBracket, tickMicroOf, type DcaMarketFacts } from './plan.ts';
import { approvedDcaDraft } from './validate.ts';

export interface DcaStatusView {
  /** The round in progress, or the next one to open. */
  readonly roundNo: number;
  readonly roundPhase: DcaRoundPhase;
  readonly phase: DcaAgentPhase;
  readonly heldReason: string | null;
  /** Why the agent is stopping or ended (user_stop, stop_loss, equity_stop, venue_event). */
  readonly stopReason: string | null;
  /** The last refusal the engine recorded (a waiting reason), for the status line. */
  readonly lastRefusal: string | null;
  readonly side: 'long' | 'short';
  readonly addsTotal: number;
  /** Add orders of the current round with any fill. */
  readonly addsFilled: number;
  /** The add ladder of the current round (price, and whether it has filled), for the chart; empty between rounds. */
  readonly adds: readonly { readonly k: number; readonly price: string; readonly filled: boolean }[];
  /** The position's average entry at the last reconciled boundary; null before the base fills. */
  readonly basisPrice: string | null;
  /** The take profit and stop of the current round (from the basis, or provisional from the anchor before a fill). */
  readonly takeProfitPrice: string | null;
  readonly stopLossPrice: string | null;
  /** Rounds closed by a take profit, and their summed net (positions API netPnl, micro-USDC). */
  readonly roundsSettled: number;
  readonly settledNetMicro: string;
  /** The committed accounted capital K (spec 3.7): the amount plus every settled round net. */
  readonly capitalMicro: string;
  readonly observedSlot: string;
  /** The rounds, newest first (at most ROUND_ROWS): the current one, then each settled take profit. */
  readonly rounds: readonly DcaRoundRow[];
}

/**
 * One round for the dashboard (operator, 2026-12-07). `open`: in progress (its phase is the view's `roundPhase`);
 * `take_profit`: closed by its take profit with its net booked; `ended`: the agent ended in it (the view's
 * `stopReason`), its result is in the agent's PnL.
 */
export interface DcaRoundRow {
  readonly roundNo: number;
  readonly result: 'open' | 'take_profit' | 'ended';
  /** Net of a settled round (positions API netPnl, micro-USDC); null otherwise. */
  readonly netMicro: string | null;
  /** When the round's open went out (the executor's journal; the ledger's confirmation for the current round), ISO time. */
  readonly openedAt: string | null;
  /** When a settled round closed, ISO time. */
  readonly closedAt: string | null;
  /** The round's confirmed open transaction, for a Solscan link; null when the journal has none. */
  readonly openSignature: string | null;
}

/** A confirmed open transaction of the agent, from the executor's journal. */
export interface DcaOpenTx { readonly signature: string; readonly atMs: number }

export const ROUND_ROWS = 50;

const priceOf = (f: DcaMarketFacts, num: bigint, den: bigint) => formatScaled((num * tickMicroOf(f) + den / 2n) / den, USDC_DECIMALS);

/**
 * The open of each settled round: rounds run one after another, so a round's open is the last confirmed open before
 * its close and after the previous round's close (an unfilled open of the same round came earlier, so the last one is
 * the one that filled).
 */
function openOfRound(opens: readonly DcaOpenTx[], afterMs: number, closedAtMs: number): DcaOpenTx | null {
  let hit: DcaOpenTx | null = null;
  for (const o of opens) if (o.atMs > afterMs && o.atMs <= closedAtMs && (!hit || o.atMs >= hit.atMs)) hit = o;
  return hit;
}

export function dcaStatusView(session: DcaSession, settlements: readonly DcaSettlement[], facts: DcaMarketFacts, opens: readonly DcaOpenTx[] = []): DcaStatusView {
  const draft = approvedDcaDraft(session.draft);
  const { leverage: _leverage, ...shape } = draft.params;
  const l = dcaLedgerFromJson(session.frame.ledgerJson);
  const r = l.round;
  const usd = (ticks: bigint) => priceOf(facts, ticks, 1n);
  let basisPrice: string | null = null;
  let takeProfitPrice: string | null = null;
  let stopLossPrice: string | null = null;
  if (r) {
    const cost = r.basisCost ?? (r.openingLots > 0n ? r.openingCost : null);
    const lots = r.basisLots ?? (r.openingLots > 0n ? r.openingLots : null);
    if (cost !== null && lots !== null && lots > 0n) {
      basisPrice = priceOf(facts, cost, lots);
      const b = bracketFor(draft.side, shape, { num: cost, den: lots });
      takeProfitPrice = usd(b.takeProfit.triggerTicks);
      stopLossPrice = usd(b.stopLoss.triggerTicks);
    } else {
      const b = provisionalBracket(draft.side, shape, r.anchorTicks);
      takeProfitPrice = usd(b.takeProfit.triggerTicks);
      stopLossPrice = usd(b.stopLoss.triggerTicks);
    }
  }
  const tp = settlements.filter((s): s is Extract<DcaSettlement, { kind: 'take_profit' }> => s.kind === 'take_profit');
  const ascending = [...tp].sort((a, b) => a.roundNo - b.roundNo);
  const settled: DcaRoundRow[] = ascending.map((s, i) => {
    const open = openOfRound(opens, i === 0 ? -Infinity : ascending[i - 1]!.closedAtMs, s.closedAtMs);
    return { roundNo: s.roundNo, result: 'take_profit' as const, netMicro: s.netMicro.toString(), openedAt: open ? new Date(open.atMs).toISOString() : null,
      closedAt: new Date(s.closedAtMs).toISOString(), openSignature: open?.signature ?? null };
  }).reverse();
  const ended = l.phase === 'stopped' || l.phase === 'stopped_out';
  // The current round: in progress, or the one the agent ended in; never a round already settled.
  // its open: the ledger's confirmation, or else the journal's last open after the last settled close
  const lastClose = ascending.length ? ascending[ascending.length - 1]!.closedAtMs : -Infinity;
  const journalOpen = openOfRound(opens, lastClose, Infinity);
  const current: DcaRoundRow[] = (r || ended) && !tp.some((s) => s.roundNo === (r?.roundNo ?? l.roundNo)) ? [{
    roundNo: r?.roundNo ?? l.roundNo, result: ended ? 'ended' : 'open', netMicro: null,
    openedAt: r?.openFirstConfirmedMs ? new Date(r.openFirstConfirmedMs).toISOString() : journalOpen ? new Date(journalOpen.atMs).toISOString() : null,
    closedAt: null, openSignature: r?.openSignature ?? journalOpen?.signature ?? null,
  }] : [];
  return {
    roundNo: l.roundNo, roundPhase: l.roundPhase, phase: l.phase, heldReason: l.heldReason, stopReason: l.stopReason, lastRefusal: l.lastRefusal,
    side: draft.side, addsTotal: shape.adds,
    addsFilled: r ? r.slots.filter((s) => s.filledLots > 0n).length : 0,
    adds: r ? r.slots.map((s) => ({ k: s.k, price: usd(s.priceTicks), filled: s.filledLots > 0n })) : [],
    basisPrice, takeProfitPrice, stopLossPrice,
    roundsSettled: tp.length,
    settledNetMicro: tp.reduce((sum, s) => sum + s.netMicro, 0n).toString(),
    capitalMicro: l.kMicro.toString(),
    observedSlot: session.frame.observedSlot.toString(),
    rounds: [...current, ...settled].slice(0, ROUND_ROWS),
  };
}
