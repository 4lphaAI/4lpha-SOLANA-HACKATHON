"use client";
// Smart Switch (plane id `regime`) on the shared DeployPanel (docs/agents-ui/README.md section 1): the plane validates the
// draft (market, safety level, amount), returns what the rules pick now and the grid and Arbitrage previews; the start
// is Grid's transaction (deposit and delegate, collateral swaps off), so the existing transaction check applies unchanged.
// The owner signs in to Phoenix at hire (its Arbitrage leg's swaps are built for that session); each swap opens by itself. Nothing here builds a number that reaches a transaction.
import { useEffect, useState } from 'react';
import { client, DeployPanel, type DeployAdapter, type DeployPanelProps } from './GridAgent';
import { SwitchHireReview } from './ReviewModal';
import { activeRegime, regimeMinimum, regimeRows } from './regime';
import { switchHistory } from './regime-history';
import { useWallet } from '../wallet/WalletProvider';
import type { AgentView, RegimeDraftInput, RegimeValidation } from './types';

/**
 * The adapter. `onValidation` hands the plane's answer to the screen (the "Market now" card and header). Create it once
 * per screen: the panel re-validates when the adapter changes.
 */
export function regimeAdapter(onValidation?: (v: RegimeValidation | null) => void): DeployAdapter<RegimeValidation> {
  return {
    testId: 'regime-deploy', label: 'Smart Switch agent', title: 'Hire Smart Switch agent', swapsEnabled: false, phoenixSession: true, swapAfterStart: false,
    feeRow: ['Fees', 'Maker 0.005% · taker 0.035%'],
    async validate(draft, signal) {
      const v = await client.validateRegime(draft as RegimeDraftInput, signal);
      if (!signal.aborted) onValidation?.(v);
      return v;
    },
    minimum: regimeMinimum,
    rows: (ok, formRows) => [...formRows, ...regimeRows(ok)],
    prepare: (ok) => client.prepareDeploy(ok.normalized),
    amountMicro: (ok) => ok.normalized.amountMicro,
    review: (ok, prepared) => <SwitchHireReview v={ok} prepared={prepared} history={switchHistory(ok.normalized.market, ok.normalized.preset)} />,
  };
}

export function SwitchDeployPanel({ adapter, ...props }: DeployPanelProps<RegimeDraftInput> & { adapter: DeployAdapter<RegimeValidation> }) {
  return <DeployPanel adapter={adapter} {...props} />;
}

/** The owner's live Smart Switch agent (any market: one agent per user), polled every 10 s while the page is visible. */
export function useActiveRegime(owner: string | null): AgentView | null {
  const [found, setFound] = useState<{ owner: string; agent: AgentView | null } | null>(null);
  useEffect(() => {
    if (!owner) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (!live) return;
      if (document.visibilityState === 'visible') {
        try {
          const all = await client.agents(owner);
          if (live) setFound({ owner, agent: activeRegime(all, owner) });
        } catch {
          // Signed out or a busy read: keep the last answer.
        }
      }
      if (live) timer = setTimeout(tick, 10_000);
    };
    void tick();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [owner]);
  return found && found.owner === owner ? found.agent : null;
}

/** Reports the owner's live Smart Switch agent to a class screen (chart lines, the account tab). Renders nothing. */
export function RegimeAgentWatch({ onAgent }: { onAgent(agent: AgentView | null): void }) {
  const { address } = useWallet();
  const agent = useActiveRegime(address);
  const key = agent ? agent.agentId + agent.state + JSON.stringify(agent.regime ?? null) : '';
  useEffect(() => {
    onAgent(agent);
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}
