"use client";

import { useState } from "react";
import { Button } from "@/components/ds/Button";
import { Icon } from "@/components/ds/Icon";
import { PermissionItem } from "@/components/ds/PermissionItem";
import { formatMicro } from "@/lib/money";
import type { StrategyCardEvent } from "@/lib/types";

const NAMES: Record<string, string> = { "neutral-carry": "Arbitrage", grid: "Grid", regime: "Smart Switch" };

/**
 * Deposit ticket for a validated draft. Every sentence comes from drafts/validate; the split bar is computed
 * from the normalized amount and the preset's buffer. Deploy only opens the deploy flow pre-filled.
 */
export function StrategyCard({ card, onDeploy }: { card: StrategyCardEvent; onDeploy: () => void }) {
  const [showPerms, setShowPerms] = useState(false);
  const n = card.normalized;
  const bufferBps = Number(n.params.bufferBps);
  const hasSplit = Number.isFinite(bufferBps) && bufferBps > 0 && bufferBps < 10_000;
  const amount = BigInt(n.amountMicro);
  const bufferMicro = hasSplit ? (amount * BigInt(bufferBps)) / 10_000n : 0n;
  const workingMicro = amount - bufferMicro;
  const preset = n.preset.charAt(0).toUpperCase() + n.preset.slice(1);

  return (
    <div className="sc">
      <div className="sc__head">
        <span className="sc__glyph">
          <Icon name="wallet" size={16} />
        </span>
        <div>
          <span className="fl-eyebrow">Deposit ticket</span>
          <div className="sc__name">
            {NAMES[n.strategyId] ?? n.strategyId} on {n.market}, {preset} preset
          </div>
        </div>
        <span className="fl-status fl-status--paused ac__venue">
          <span className="fl-status__dot" />
          Not signed
        </span>
      </div>

      <div className="tk__amount">
        <span className="tk__label">You deposit</span>
        <span className="tk__value fl-num">
          {formatMicro(n.amountMicro)} <span className="tk__unit">USDC</span>
        </span>
        <span className="tk__from">From your wallet into your own Phoenix account</span>
      </div>

      {hasSplit && (
        <div className="tk__split">
          <div className="tk__bar" aria-hidden>
            <span className="tk__bar-work" style={{ flexBasis: `${100 - bufferBps / 100}%` }} />
            <span className="tk__bar-buf" style={{ flexBasis: `${bufferBps / 100}%` }} />
          </div>
          <div className="tk__legend">
            <span>
              <i className="tk__dot tk__dot--work" />
              Working capital <b className="fl-num">{formatMicro(workingMicro.toString())} USDC</b>
            </span>
            <span>
              <i className="tk__dot tk__dot--buf" />
              Buffer <b className="fl-num">{formatMicro(bufferMicro.toString())} USDC</b>
            </span>
          </div>
        </div>
      )}

      <div className="sc__section">
        <span className="fl-eyebrow">What the agent will do</span>
        <ol className="tk__steps">
          {card.summary.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
      </div>

      {card.permissions.length > 0 && (
        <div className="sc__section">
          <button type="button" className="tk__toggle" aria-expanded={showPerms} onClick={() => setShowPerms((v) => !v)}>
            <span className="fl-eyebrow">Permissions you will grant ({card.permissions.length})</span>
            <Icon name="chevron-down" size={14} style={{ transform: showPerms ? "rotate(180deg)" : undefined }} />
          </button>
          {showPerms && (
            <div>
              {card.permissions.map((p) => (
                <PermissionItem key={p.text} kind={p.kind}>
                  {p.text}
                </PermissionItem>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="sc__foot">
        <Button variant="primary" block onClick={onDeploy} iconRight={<Icon name="arrow-right" size={15} />}>
          Review and deploy
        </Button>
        <p className="sc__note">Opens the strategy page with this setup. Connect your wallet, enter the amount, read the permissions, then sign. Nothing runs until you sign.</p>
      </div>
    </div>
  );
}
