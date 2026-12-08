"use client";
// The Grid screen's Manual form, in the Trade ticket's layout and classes (components/manual): the same available
// line, mode row, floating inputs, allocation slider and check rows. Values and checks come from GridConfigure's
// renderVals; validation, review, signing and the estimate table come from GridDeployPanel.
import "../manual/manual.css";
import "../manual/ticket-design.css";
import "./grid-ticket.css";
import { TicketChoice, TicketInput, TicketRange } from "../manual/TicketControls";
import { FundingControl, ManualProvider } from "../manual/ManualTrading";
import { GridDeployPanel } from "../../lib/agent/GridAgent";
import type { GridDraftInput } from "../../lib/agent/types";
import type { ReactNode } from "react";

export interface GridTicketView {
  readonly available: string;
  readonly depositHref: string;
  readonly lower: string;
  readonly upper: string;
  readonly grids: string;
  readonly gridsLimit: string;
  readonly rangeHint: string;
  readonly mark: string;
  readonly amount: string;
  readonly pct: number;
  readonly sliderDisabled: boolean;
  readonly amtHint: string;
  readonly minText: string;
  readonly maxText: string;
  readonly stopLo: string;
  readonly stopHi: string;
  readonly stopHint: string;
  readonly rows: readonly (readonly [string, string])[];
  readonly draft: GridDraftInput | null;
  readonly deployHint: string | null;
  setLower(v: string): void;
  setUpper(v: string): void;
  setGrids(v: string): void;
  autoFill(): void;
  setAmount(v: string): void;
  setPct(v: number): void;
  setStopLo(v: string): void;
  setStopHi(v: string): void;
  onStatus(s: { phoenixMicro: string | null; minimumMicro: string | null }): void;
}

/**
 * The Trade ticket's deposit popup on the Grid screen: the same ManualProvider and FundingControl (setup, deposit,
 * Solflare signing, confirmation toast). The account card shows its "Deposit USDC" button; openDeposit lets other
 * controls (the Available line's plus) open it. With no Phoenix account yet it presses the ticket's own "Setup
 * Phoenix Account" button instead; it falls back to the Manual tab only when neither is there (wallet not signed in).
 */
export function GridFunding({ children }: { children: ReactNode }) {
  // Funding only, as the dashboard: the deposit popup works the same, without the Trade ticket's 10 s account and
  // conditional-order polling (each poll reaches Phoenix; with an agent's TP/SL open it ran into Phoenix 429s,
  // 2026-12-07). The deploy panel keeps its own 15 s account read for the account card.
  return <ManualProvider fundingOnly>{children}</ManualProvider>;
}
export const gridFundingAction = <FundingControl />;
/** The agent tickets' main button before the wallet has a Phoenix account: the Trade ticket's setup step, in place. */
export const gridSetupAction = <FundingControl setupEntry />;
export function openDeposit(fallbackHref: string) {
  const button = typeof document === "undefined" ? null
    : document.querySelector<HTMLButtonElement>("[data-grid-funding] .ticket-account-heading button") ?? document.querySelector<HTMLButtonElement>("button[data-grid-setup]");
  if (button && !button.disabled) button.click();
  else if (typeof window !== "undefined") window.location.assign(fallbackHref);
}

export default function GridTicket({ t }: { t: GridTicketView }) {
  const fields = (
    <fieldset className="ticket-fields" aria-label="Grid settings">
      <div className="ticket-controls grid-controls">
        <div className="design-available">
          <span>Available</span>
          <strong>{t.available} <small>USDC</small></strong>
          <button type="button" aria-label="Deposit USDC" title="Deposit USDC" onClick={() => openDeposit(t.depositHref)}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <circle cx="12" cy="12" r="9" /><path d="M12 8v8M8 12h8" />
            </svg>
          </button>
        </div>
        <div className="ticket-mode-line">
          <TicketChoice label="Grid spacing" value="arithmetic" options={[
            { value: "arithmetic", label: "Arithmetic", note: "Evenly spaced price lines" },
            { value: "geometric", label: "Geometric", note: "Not supported yet", disabled: true },
          ]} />
          <button type="button" className="leverage-trigger" aria-label="Leverage" title="Grid runs at 1x" disabled>1×</button>
        </div>
        <div className="design-margin">
          <div className="grid-two">
            <TicketInput label="Lower" accessibleLabel="Lower price (USDC)" value={t.lower} onChange={t.setLower}><small>USDC</small></TicketInput>
            <TicketInput label="Upper" accessibleLabel="Upper price (USDC)" value={t.upper} onChange={t.setUpper}><small>USDC</small></TicketInput>
          </div>
          <div className="design-hint">
            <button type="button" className="grid-link" onClick={t.autoFill}>Auto-fill range</button>
            <span>Mark {t.mark}</span>
          </div>
        </div>
        <TicketInput label="Grids" accessibleLabel="Number of grids" value={t.grids} onChange={t.setGrids}><small>{t.gridsLimit}</small></TicketInput>
        {t.rangeHint ? <small className="grid-error" role="alert">{t.rangeHint}</small> : null}
        <div className="design-margin">
          <TicketInput label="Investment" accessibleLabel="Investment (USDC)" value={t.amount} onChange={t.setAmount}><small>USDC</small></TicketInput>
          <div className="design-hint"><span>{t.minText}</span><span>{t.maxText}</span></div>
        </div>
        <TicketRange label="Share of available USDC" value={t.pct} min={0} max={100} ticks={[0, 25, 50, 75, 100]} suffix="%"
          disabled={t.sliderDisabled} onChange={t.setPct} />
        {t.amtHint ? <small className="grid-error" role="alert">{t.amtHint}</small> : null}
        <div className="design-options">
          <label className="ticket-option" title="Always on for Grid">
            <input type="checkbox" checked disabled readOnly />Stop loss
          </label>
          <div className="grid-two">
            <TicketInput label="Lower stop" accessibleLabel="Lower stop (USDC)" value={t.stopLo} onChange={t.setStopLo}><small>USDC</small></TicketInput>
            <TicketInput label="Upper stop" accessibleLabel="Upper stop (USDC)" value={t.stopHi} onChange={t.setStopHi}><small>USDC</small></TicketInput>
          </div>
          {t.stopHint ? <small className="grid-error" role="alert">{t.stopHint}</small> : null}
        </div>
      </div>
    </fieldset>
  );
  return (
    <GridFunding>
      <GridDeployPanel draft={t.draft} formHint={t.deployHint} formHintShown={!!t.deployHint && [t.rangeHint, t.amtHint, t.stopHint].includes(t.deployHint)}
        rows={t.rows} fields={fields} onStatus={t.onStatus} depositHref={t.depositHref}
        accountAction={gridFundingAction} setupAction={gridSetupAction} />
    </GridFunding>
  );
}
