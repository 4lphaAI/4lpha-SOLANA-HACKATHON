"use client";
// Arbitrage (Neutral Carry) on the Grid standard: the plane validates the setting (market, safety level, amount) and
// returns every figure; the shared DeployPanel runs the pre-checks, the Phoenix sign-in, the review and the owner's
// signature with collateral swaps on. The swaps themselves are signed later from the agents table.
import { useMemo } from 'react';
import { client, DeployPanel, type DeployAdapter, type DeployPanelProps } from './GridAgent';
import { CarryHireReview } from './ReviewModal';
import { pctText, usdcText } from './draft';
import type { CarryDraftInput, CarryValidation } from './types';

type CarryOk = Extract<CarryValidation, { ok: true }>;

const validateCarry = (draft: unknown, signal: AbortSignal) => client.validateCarry(draft as CarryDraftInput, signal);

/** The estimate rows from the plane's answer (display only; the plane recomputes all of it at the start). */
export function carryRows(ok: CarryOk): [string, string, string?][] {
  const e = ok.estimate, n = ok.normalized;
  return [
    ['Spot to buy', usdcText(e.spotNotionalMicro) + ' USDC'],
    ['Short', e.baseQty + ' ' + n.market],
    ['Buffer', usdcText(e.bufferMicro) + ' USDC'],
    ['Funding 7d', e.fundingApr7d === null ? '--' : pctText(e.fundingApr7d, true) + '/yr'],
    ['Entry rule', e.fundingRuleNow === 'enter' ? 'Met' : 'Not met', e.fundingRuleNow === 'enter' ? 'grid-profit' : 'grid-loss'],
  ];
}

/** The plane refuses a start while the entry rule does not hold: say so before the user signs anything. */
export function carryBlock(ok: CarryOk): string | null {
  if (ok.estimate.fundingRuleNow === 'enter') return null;
  return 'Funding is below the entry rule. Hiring opens when it rises.';
}

export function carryMinimum(v: CarryValidation | null): string | null {
  if (!v) return null;
  if (v.ok) return v.minimums.amountMicro;
  return v.errors.find((e) => e.field === 'amountMicro' && e.nearestValid)?.nearestValid ?? null;
}

export function carryAdapter(fundingNow: string | null): DeployAdapter<CarryValidation> {
  return {
    testId: 'carry-deploy', label: 'Arbitrage agent', title: 'Hire Arbitrage agent', swapsEnabled: true, phoenixSession: true,
    feeRow: ['Taker fee rate', '0.035%'],
    validate: validateCarry,
    minimum: carryMinimum,
    rows: (ok, formRows) => [...formRows, ...carryRows(ok)],
    block: carryBlock,
    prepare: (ok) => client.prepareDeploy(ok.normalized),
    amountMicro: (ok) => ok.normalized.amountMicro,
    review: (ok, prepared) => <CarryHireReview v={ok} prepared={prepared} fundingNow={fundingNow} />,
  };
}

/** Validation, Phoenix sign-in, review and signing for a new Arbitrage agent. */
export function CarryDeployPanel({ fundingNow = null, ...props }: DeployPanelProps<CarryDraftInput> & { fundingNow?: string | null }) {
  const adapter = useMemo(() => carryAdapter(fundingNow), [fundingNow]);
  return <DeployPanel adapter={adapter} {...props} />;
}
