"use client";
// The Futures DCA screen's Manual form, in the Trade ticket's layout and classes (components/manual), as GridTicket:
// the available line, the side toggle, the mode line with its leverage trigger (as Grid and Arbitrage), floating
// inputs, the allocation slider, the always-on stop and then Advanced. Values and guides come from DcaDetail's
// renderVals; validation, the estimate table, the review and signing come from DcaDeployPanel (the plane decides every
// bound and computes every price and size).
import "../manual/manual.css";
import "../manual/ticket-design.css";
import "./grid-ticket.css";
import "./dca-ticket.css";
import { useState } from "react";
import { TicketChoice, TicketInput, TicketRange } from "../manual/TicketControls";
import { GridFunding, gridFundingAction, gridSetupAction, openDeposit } from "./GridTicket";
import { DcaDeployPanel } from "../../lib/agent/DcaAgent";
import type { DeployAdapter } from "../../lib/agent/GridAgent";
import type { DcaDraftInput, DcaValidation } from "../../lib/agent/types";

export interface DcaTicketView {
  readonly available: string;
  readonly depositHref: string;
  readonly mark: string;
  readonly side: "long" | "short";
  setSide(s: "long" | "short"): void;
  readonly leverage: number;
  readonly leverageOptions: readonly number[];
  setLeverage(x: number): void;
  readonly step: string;
  readonly stepScale: string;
  readonly adds: string;
  readonly baseWeight: string;
  readonly addWeight: string;
  readonly takeProfit: string;
  readonly stopLoss: string;
  set(field: "step" | "stepScale" | "adds" | "baseWeight" | "addWeight" | "takeProfit" | "stopLoss", v: string): void;
  /** One guide for the first field that does not fit the plane's bounds. */
  readonly fieldHint: { readonly field: string; readonly text: string } | null;
  /** Fixes the fields, the adds, the leverage and the amount to values the plane accepts (valid fields stay). */
  autoFill(): void;
  /** The plane's suggestion when the adds the user typed do not fit the amount. */
  readonly addsNote: string | null;
  readonly addsFix: { readonly label: string; apply(): void } | null;
  readonly showAdvanced: boolean;
  toggleAdvanced(): void;
  readonly amount: string;
  setAmount(v: string): void;
  readonly pct: number;
  setPct(p: number): void;
  readonly sliderDisabled: boolean;
  readonly amtHint: string;
  readonly minText: string;
  readonly maxText: string;
  readonly rows: readonly (readonly [string, string])[];
  readonly draft: DcaDraftInput | null;
  readonly deployHint: string | null;
  readonly adapter: DeployAdapter<DcaValidation>;
  onStatus(s: { phoenixMicro: string | null; minimumMicro: string | null }): void;
}

export default function DcaTicket({ t }: { t: DcaTicketView }) {
  const [showLeverage, setShowLeverage] = useState(false);
  const long = t.side === "long";
  const levMin = t.leverageOptions[0] ?? 1;
  const levMax = t.leverageOptions[t.leverageOptions.length - 1] ?? levMin;
  const hint = (field: string) => (t.fieldHint?.field === field ? <small className="grid-error" role="alert">{t.fieldHint.text}</small> : null);
  const fields = (
    <fieldset className="ticket-fields" aria-label="Futures DCA settings">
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
        <div className="dca-side" role="group" aria-label="Side">
          {(["long", "short"] as const).map((s) => (
            <button key={s} type="button" className={"dca-side-btn " + s + (t.side === s ? " on" : "")} aria-pressed={t.side === s} onClick={() => t.setSide(s)}>
              {s === "long" ? "Long" : "Short"}
            </button>
          ))}
        </div>
        <div className="ticket-mode-line">
          <TicketChoice label="Margin mode" value="cross" options={[
            { value: "cross", label: "Cross", note: "Shares margin across positions" },
            { value: "isolated", label: "Isolated", note: "Not supported in 4lpha yet", disabled: true },
          ]} />
          <button type="button" className="leverage-trigger" aria-label="Leverage" aria-expanded={showLeverage}
            title={"Futures DCA runs at " + levMin + "x to " + levMax + "x"} onClick={() => setShowLeverage(!showLeverage)}>{t.leverage}×</button>
        </div>
        {showLeverage ? (
          <TicketRange label="Leverage" value={t.leverage} min={levMin} max={levMax} ticks={[...t.leverageOptions]} suffix="×"
            disabled={levMax === levMin} onChange={t.setLeverage} />
        ) : null}
        <div className="grid-two">
          <TicketInput label={long ? "Price drop step" : "Price rise step"} accessibleLabel="Price step (%)" value={t.step} onChange={(v) => t.set("step", v)}><small>%</small></TicketInput>
          <TicketInput label="Take profit" accessibleLabel="Take profit from the average entry (%)" value={t.takeProfit} onChange={(v) => t.set("takeProfit", v)}><small>%</small></TicketInput>
        </div>
        <div className="design-hint">
          <button type="button" className="grid-link" onClick={t.autoFill}>Auto-fill</button>
          <span>Mark {t.mark}</span>
        </div>
        {hint("step")}{hint("takeProfit")}
        <TicketInput label="Add orders" accessibleLabel="Number of add orders" value={t.adds} onChange={(v) => t.set("adds", v)}><small>1 - 10</small></TicketInput>
        {hint("adds")}
        {t.addsNote ? (
          <div className="design-hint dca-adds-note">
            <span>{t.addsNote}</span>
            {t.addsFix ? <button type="button" className="grid-link" onClick={t.addsFix.apply}>{t.addsFix.label}</button> : null}
          </div>
        ) : null}
        <div className="design-margin">
          <TicketInput label="Investment" accessibleLabel="Investment (USDC)" value={t.amount} onChange={t.setAmount}><small>USDC</small></TicketInput>
          <div className="design-hint"><span>{t.minText}</span><span>{t.maxText}</span></div>
        </div>
        <TicketRange label="Share of available USDC" value={t.pct} min={0} max={100} ticks={[0, 25, 50, 75, 100]} suffix="%"
          disabled={t.sliderDisabled} onChange={t.setPct} />
        {t.amtHint ? <small className="grid-error" role="alert">{t.amtHint}</small> : null}
        <div className="design-options">
          <label className="ticket-option" title="Always on for Futures DCA">
            <input type="checkbox" checked disabled readOnly />Stop loss, from the average entry
          </label>
          <TicketInput label="Stop loss" accessibleLabel="Stop loss from the average entry (%)" value={t.stopLoss} onChange={(v) => t.set("stopLoss", v)}><small>%</small></TicketInput>
          {hint("stopLoss")}
        </div>
        <button type="button" className="dca-adv" aria-expanded={t.showAdvanced} onClick={t.toggleAdvanced}>
          Advanced
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
            style={t.showAdvanced ? { transform: "rotate(180deg)" } : undefined}><path d="M7 10l5 5 5-5" /></svg>
        </button>
        {t.showAdvanced ? (
          <>
            <TicketInput label="Step scale" accessibleLabel="Step scale (each gap times this)" value={t.stepScale} onChange={(v) => t.set("stepScale", v)}><small>x</small></TicketInput>
            {hint("stepScale")}
            <div className="grid-two">
              <TicketInput label="Base share" accessibleLabel="Base order share (weight)" value={t.baseWeight} onChange={(v) => t.set("baseWeight", v)}><small>1 - 100</small></TicketInput>
              <TicketInput label="Each add share" accessibleLabel="Each add order share (weight)" value={t.addWeight} onChange={(v) => t.set("addWeight", v)}><small>1 - 100</small></TicketInput>
            </div>
            {hint("baseWeight")}{hint("addWeight")}
            <p className="ticket-caption">Every add has the same margin (no martingale). The base gets base share / (base share + adds x add share) of the amount.</p>
          </>
        ) : null}
      </div>
    </fieldset>
  );
  const shown = !!t.deployHint && (t.deployHint === t.amtHint || t.deployHint === t.fieldHint?.text);
  return (
    <GridFunding>
      <DcaDeployPanel adapter={t.adapter} draft={t.draft} formHint={t.deployHint} formHintShown={shown}
        rows={t.rows} fields={fields} onStatus={t.onStatus} depositHref={t.depositHref} accountAction={gridFundingAction} setupAction={gridSetupAction} />
    </GridFunding>
  );
}
