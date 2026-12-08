// Owner controls on the agent row (docs/specs/deploy-builder.md v0.7 section 6): pause, resume, stop, and the Neutral
// Carry operator clears. Moved unchanged from neutral-carry-live.ts, which re-exports them. Every applied state change
// bumps the row's control revision in the store (a risk-adding send decided earlier is then refused by beginSend).
import { StoreConflictError, type AgentPatch, type AgentRecord, type Store } from '../store/types.ts';

/** Pause while the agent is placing its hedge would leave bought spot unhedged (docs/specs/owner-swaps.md 4.4). */
export class HedgeInProgressError extends Error {
  override readonly name = 'HedgeInProgressError';
}

/**
 * Smart Switch: the agent is in `stopping` only to leave its Arbitrage leg (a switch), not because the owner stopped it.
 * The marker is `pausedFrom: { state: 'running' }` set together with `stopping` by the regime worker.
 */
export function isRegimeSwitchExit(a: Pick<AgentRecord, 'strategyId' | 'state' | 'pausedFrom'>): boolean {
  return a.strategyId === 'regime' && a.state === 'stopping' && a.pausedFrom?.state === 'running';
}

/** A Neutral Carry agent with an owner-signed swap record that is not finished. */
const swapManaged = (a: AgentRecord) => a.carrySwap !== null && a.carrySwap !== undefined && a.carrySwap.phase !== 'done';

export type Control = 'pause' | 'resume' | 'stop' | 'clear-latch' | 'clear-stop-repair';

async function recordControl(store: Store, id: string, action: Control) {
  const agent = await store.getAgent(id);
  if (!agent) return null;
  if (action === 'clear-stop-repair') {
    const cp = await store.getCarry(id);
    if (!cp?.unrecognizedStopSignature || agent.state === 'stopped' || agent.state === 'preparing') return agent;
    const next = await store.commitCarry(agent, {}, { ...cp, unrecognizedStopSignature: null });
    await store.appendActivity({ agentId: id, t: next.updatedAt, kind: 'resumed', text: 'Operator cleared the stop repair hold.',
      signature: null, receipt: 'clear-stop-repair:' + next.updatedAt });
    return next;
  }
  const resetting = action === 'clear-latch' || (action === 'resume' && agent.state === 'held' && agent.heldReason === 'swap_unavailable');
  if (resetting) {
    const cp = await store.getCarry(id);
    if (!cp?.latched || agent.state === 'stopped' || agent.state === 'preparing') return agent;
    const patch: AgentPatch = agent.state === 'held' && agent.heldReason === 'swap_unavailable' ? { state: 'running', heldReason: null } : {};
    const next = await store.commitCarry(agent, patch, { ...cp, latched: false, retryAt: 0, failures: [] });
    await store.appendActivity({ agentId: id, t: next.updatedAt, kind: 'resumed', text: 'Failed-sequence backoff cleared.',
      signature: null, receipt: 'clear-latch:' + next.updatedAt });
    return next;
  }
  // Smart Switch (docs/specs/regime-switch-worker.md section 7): a switch exit runs the Arbitrage leg's Stop path with a
  // marker that returns the agent to running. An owner Stop during it clears the marker, so the agent ends stopped.
  if (action === 'stop' && isRegimeSwitchExit(agent)) {
    const next = await store.updateAgent(id, { pausedFrom: null }, 'stopping');
    if (next) await store.appendActivity({ agentId: id, t: next.updatedAt, kind: 'stopped', text: 'Owner stopped. The agent stops after the swap back.',
      signature: null, receipt: 'stop:' + next.updatedAt });
    return next;
  }
  if (agent.state === 'stopped' || agent.state === 'stopping' || agent.state === 'preparing') return agent;
  let patch: AgentPatch;
  // A Smart Switch Stop also clears any Pause record, which would otherwise read as a switch marker.
  if (action === 'stop') patch = { state: 'stopping', heldReason: null, ...(agent.strategyId === 'regime' ? { pausedFrom: null } : {}) };
  else if (action === 'pause' && (agent.state === 'running' || agent.state === 'held')) {
    patch = { state: 'paused', pausedFrom: { state: agent.state, reason: agent.heldReason }, heldReason: null };
  } else if (action === 'resume' && agent.state === 'paused') {
    patch = { state: agent.pausedFrom?.state ?? 'running', heldReason: agent.pausedFrom?.reason ?? null, pausedFrom: null };
  } else return agent;
  // Owner-signed swaps (ruling 9): Stop and Pause are refused while a swap operation is open, checked under the
  // agent row lock (SwapInFlightError); Pause is also refused while the hedge is being placed.
  if (action === 'pause' && agent.carrySwap?.phase === 'hedging') throw new HedgeInProgressError();
  const next = swapManaged(agent) && (action === 'stop' || action === 'pause')
    ? await store.updateAgentUnlessSwapOpen(id, patch, agent.state)
    : await store.updateAgent(id, patch, agent.state);
  if (next && action !== 'stop') await store.appendActivity({ agentId: id, t: next.updatedAt, kind: action === 'pause' ? 'paused' : 'resumed',
    text: action === 'pause' ? 'Owner paused strategy.' : 'Owner resumed strategy.', signature: null, receipt: action + ':' + next.updatedAt });
  return next;
}

async function control(store: Store, id: string, action: Control) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await recordControl(store, id, action); }
    catch (err) { if (!(err instanceof StoreConflictError) || err.reason !== 'state_changed') throw err; }
  }
  return null;
}

export const clearStopRepair = (s: Store, id: string) => control(s, id, 'clear-stop-repair');
export const clearCarryLatch = (s: Store, id: string) => control(s, id, 'clear-latch');
export const requestPause = (s: Store, id: string) => control(s, id, 'pause');
export const requestResume = (s: Store, id: string) => control(s, id, 'resume');
export const requestStop = (s: Store, id: string) => control(s, id, 'stop');
