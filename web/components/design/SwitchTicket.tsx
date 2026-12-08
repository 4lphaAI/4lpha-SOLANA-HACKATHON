"use client";
// The Smart Switch screen's Manual form, in the Trade ticket's layout and classes, as the Arbitrage form (CarryTicket):
// the available line with the deposit popup, the safety level and the 1x badge on the mode line, the investment and its
// slider, then the read-only switch rules and the honest line. The grid range is the plane's (no range input): it shows
// in the estimate rows. Validation, the review, signing and the estimate table come from SwitchDeployPanel.
import "../manual/manual.css";
import "../manual/ticket-design.css";
import "./grid-ticket.css";
import "./dca-ticket.css";
import "./switch-ticket.css";
import { TicketChoice, TicketInput, TicketRange } from "../manual/TicketControls";
import { GridFunding, gridFundingAction, gridSetupAction, openDeposit } from "./GridTicket";
import { SwitchDeployPanel } from "../../lib/agent/RegimeAgent";
import type { DeployAdapter } from "../../lib/agent/GridAgent";
import type { RegimeDraftInput, RegimeValidation } from "../../lib/agent/types";

export interface SwitchLevelView {
  /** The bare level: conservative, standard or efficient. */
  readonly id: string;
  readonly label: string;
  /** "20%" */
  readonly buffer: string;
  /** "+25%", from the plane's bufferCoversRise; "--" until it answers. */
  readonly cover: string;
}

export interface SwitchTicketView {
  readonly available: string;
  readonly depositHref: string;
  readonly amount: string;
  readonly pct: number;
  readonly sliderDisabled: boolean;
  readonly amtHint: string;
  readonly minText: string;
  readonly maxText: string;
  readonly levels: readonly SwitchLevelView[];
  readonly level: string;
  readonly rules: readonly string[];
  readonly honest: string;
  readonly showRules: boolean;
  toggleRules(): void;
  readonly rows: readonly (readonly [string, string])[];
  readonly draft: RegimeDraftInput | null;
  readonly deployHint: string | null;
  readonly adapter: DeployAdapter<RegimeValidation>;
  setAmount(v: string): void;
  setPct(v: number): void;
  setLevel(id: string): void;
  onStatus(s: { phoenixMicro: string | null; minimumMicro: string | null }): void;
}

export default function SwitchTicket({ t }: { t: SwitchTicketView }) {
  const fields = (
    <fieldset className="ticket-fields" aria-label="Smart Switch settings">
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
          <TicketChoice label="Safety level" value={t.level} onChange={t.setLevel}
            options={t.levels.map((l) => ({ value: l.id, label: l.label + " " + l.buffer, note: "Covers " + l.cover }))} />
          <button type="button" className="leverage-trigger" aria-label="Leverage" title="Smart Switch runs at 1x in every mode" disabled>1×</button>
        </div>
        <p className="ticket-caption switch-caption">Used in Arbitrage mode. Locked while the agent runs.</p>
        <div className="design-margin">
          <TicketInput label="Investment" accessibleLabel="Investment (USDC)" value={t.amount} onChange={t.setAmount}><small>USDC</small></TicketInput>
          <div className="design-hint"><span>{t.minText}</span><span>{t.maxText}</span></div>
        </div>
        <TicketRange label="Share of available USDC" value={t.pct} min={0} max={100} ticks={[0, 25, 50, 75, 100]} suffix="%"
          disabled={t.sliderDisabled} onChange={t.setPct} />
        {t.amtHint ? <small className="grid-error" role="alert">{t.amtHint}</small> : null}
        <button type="button" className="dca-adv" aria-expanded={t.showRules} aria-controls="switch-rules" onClick={t.toggleRules}>
          Switch rules
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
            style={t.showRules ? { transform: "rotate(180deg)" } : undefined}><path d="M7 10l5 5 5-5" /></svg>
        </button>
        {t.showRules ? (
          <ol id="switch-rules" className="switch-rules">
            {t.rules.map((r) => <li key={r}>{r}</li>)}
          </ol>
        ) : null}
        <p className="ticket-caption switch-caption" data-testid="switch-honest">{t.honest}</p>
      </div>
    </fieldset>
  );
  return (
    <GridFunding>
      <SwitchDeployPanel adapter={t.adapter} draft={t.draft} formHint={t.deployHint} formHintShown={!!t.deployHint && t.deployHint === t.amtHint}
        rows={t.rows} fields={fields} onStatus={t.onStatus} depositHref={t.depositHref} accountAction={gridFundingAction} setupAction={gridSetupAction} />
    </GridFunding>
  );
}
