// In-memory Store for tests and local development. Not for production: state is lost on restart, so
// money-moving workers must refuse to start on it (docs/specs/deploy-builder.md).
import type { CarryCheckpoint } from './carry.ts';
import type { Market } from '../domain/markets.ts';
import type { ExecutionAccount } from '../venue/execution.ts';
import {
  type ActivityInput,
  type ActivityPage,
  type ActivityRecord,
  type AgentPatch,
  type AgentRecord,
  type AgentState,
  isActiveState,
  OPEN_OPERATION_STATUSES,
  type OperationRecord,
  type Store,
  StoreConflictError,
  SwapInFlightError,
} from './types.ts';

export interface MemoryStore extends Store {
  savePaperAccount(agentId: string, account: ExecutionAccount): void;
  getPaperAccount(agentId: string): ExecutionAccount | undefined;
  /** Test helpers for the memory owner-operation store. */
  listAllAgents(): AgentRecord[];
  listOperations(): OperationRecord[];
}

export function createMemoryStore(now: () => Date = () => new Date()): MemoryStore {
  const paperAccounts = new Map<string, ExecutionAccount>();
  const agents = new Map<string, AgentRecord>();
  const usedChallenges = new Map<string, number>();
  const sessions = new Map<string, { owner: string; expiresMs: number }>();
  const activity: ActivityRecord[] = [];
  const operations = new Map<string, OperationRecord>();
  const checkpoints = new Map<string, CarryCheckpoint>();
  const locks = new Set<string>();
  let seq = 0;
  const beats = new Map<string, { generation: number; atMs: number }>();

  const updatedAt = (a: AgentRecord) => new Date(Math.max(now().getTime(), Date.parse(a.updatedAt) + 1)).toISOString();
  // Only AgentPatch fields change; the allocation and the identity are immutable after insert (deploy spec B14).
  const PATCHABLE = ['state', 'heldReason', 'startedAt', 'stoppedAt', 'pausedFrom', 'resumeToken', 'carrySwap'] as const;
  const clean = (patch: AgentPatch): AgentPatch => Object.fromEntries(PATCHABLE.filter((k) => k in patch).map((k) => [k, patch[k]])) as AgentPatch;
  // Any state change invalidates a risk-adding send decided before it (deploy spec section 6).
  const bump = (a: AgentRecord, state: AgentState | undefined) => (a.controlRevision ?? 0) + (state !== undefined && state !== a.state ? 1 : 0);
  return {
    kind: 'memory',
    async beatCarry(agentId, generation, atMs) { beats.set(agentId, { generation, atMs }); },
    async carryBeat(agentId) { return beats.get(agentId) ?? null; },
    async hasOpenSwapOperation(agentId) {
      return [...operations.values()].some((o) => o.agentId === agentId && (o.kind === 'swap_in' || o.kind === 'swap_out') && OPEN_OPERATION_STATUSES.includes(o.status));
    },
    async updateAgentUnlessSwapOpen(agentId, patch, expectedState) {
      const open = [...operations.values()].some((o) => o.agentId === agentId && (o.kind === 'swap_in' || o.kind === 'swap_out') &&
        OPEN_OPERATION_STATUSES.includes(o.status));
      const cur = agents.get(agentId);
      if (!cur) return null;
      if (cur.state !== expectedState) throw new StoreConflictError('state_changed');
      if (open) throw new SwapInFlightError();
      const next: AgentRecord = { ...cur, ...clean(patch), updatedAt: updatedAt(cur), controlRevision: bump(cur, patch.state) };
      agents.set(agentId, next);
      return next;
    },
    async lockCarry(id) {
      if (locks.has(id)) return null;
      locks.add(id);
      let owned = true;
      return {
        async check() { if (!owned) throw new Error('carry_lock_lost'); },
        async release() { if (owned) locks.delete(id); owned = false; },
      };
    },
    async getCarry(id) { return structuredClone(checkpoints.get(id) ?? null); },
    async commitCarry(expected, patch, cp) {
      const current = agents.get(expected.agentId);
      if (!current || current.state !== expected.state || current.updatedAt !== expected.updatedAt ||
        (current.resumeToken ?? null) !== (expected.resumeToken ?? null)) throw new StoreConflictError('state_changed');
      const next = { ...current, ...clean(patch), updatedAt: updatedAt(current), controlRevision: bump(current, patch.state) };
      const copy = structuredClone(cp);
      agents.set(expected.agentId, next);
      checkpoints.set(expected.agentId, copy);
      return next;
    },
    listAllAgents() { return [...agents.values()]; },
    listOperations() { return [...operations.values()].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0)); },
    savePaperAccount(agentId, account) { paperAccounts.set(agentId, structuredClone(account)); },
    getPaperAccount(agentId) { return structuredClone(paperAccounts.get(agentId)); },
    async createOwnerSession(challenge, tokenHash, owner, expiresMs, nowMs) {
      for (const [key, expiry] of usedChallenges) if (expiry <= nowMs) usedChallenges.delete(key);
      for (const [key, session] of sessions) if (session.expiresMs <= nowMs) sessions.delete(key);
      if (usedChallenges.has(challenge)) return false;
      usedChallenges.set(challenge, expiresMs);
      sessions.set(tokenHash, { owner, expiresMs });
      return true;
    },
    async sessionOwner(tokenHash, nowMs) {
      const session = sessions.get(tokenHash);
      return session && session.expiresMs > nowMs ? session.owner : null;
    },
    async revokeOwnerSession(tokenHash) {
      sessions.delete(tokenHash);
    },
    async runningCounts() {
      const groups = new Map<string, { strategyId: AgentRecord['strategyId']; market: Market; count: number; agentIds: string[] }>();
      const sorted = [...agents.values()].sort((a,b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? '') || a.agentId.localeCompare(b.agentId));
      for (const { state, strategyId, market, agentId } of sorted) {
        if (state !== 'running' && state !== 'held') continue;
        const key = strategyId + '/' + market;
        const group = groups.get(key);
        if (group) {
          group.agentIds.push(agentId);
          group.count++;
        } else groups.set(key, { strategyId, market, count: 1, agentIds: [agentId] });
      }
      return [...groups.values()].sort((a,b) => a.strategyId.localeCompare(b.strategyId) || a.market.localeCompare(b.market));
    },
    async listAgentsByOwner(owner, stoppedSince) {
      return [...agents.values()]
        .filter((a) => a.owner === owner && (isActiveState(a.state) || (a.stoppedAt !== null && a.stoppedAt >= stoppedSince)))
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    },
    async getAgent(agentId) {
      return agents.get(agentId) ?? null;
    },
    async insertAgent(agent) {
      if (agents.has(agent.agentId)) throw new StoreConflictError('state_changed');
      if (isActiveState(agent.state) && [...agents.values()].some((a) => a.owner === agent.owner && isActiveState(a.state))) {
        throw new StoreConflictError('agent_exists');
      }
      if (agent.generation !== undefined && [...agents.values()].some((a) => a.owner === agent.owner && a.generation === agent.generation)) {
        throw new StoreConflictError('agent_exists');
      }
      agents.set(agent.agentId, { ...agent, pausedFrom: agent.pausedFrom ?? null, resumeToken: agent.resumeToken ?? null,
        controlRevision: agent.controlRevision ?? 0, draft: agent.draft ?? null, plan: agent.plan ?? null });
    },
    async updateAgent(agentId, patch: AgentPatch, expectedState?: AgentState) {
      const cur = agents.get(agentId);
      if (!cur) return null;
      if (expectedState !== undefined && cur.state !== expectedState) throw new StoreConflictError('state_changed');
      if (
        patch.state !== undefined &&
        isActiveState(patch.state) &&
        !isActiveState(cur.state) &&
        [...agents.values()].some((a) => a.owner === cur.owner && a.agentId !== agentId && isActiveState(a.state))
      ) {
        throw new StoreConflictError('agent_exists');
      }
      const next: AgentRecord = { ...cur, ...clean(patch), updatedAt: updatedAt(cur), controlRevision: bump(cur, patch.state) };
      agents.set(agentId, next);
      return next;
    },
    async appendActivity(input: ActivityInput) {
      if (input.receipt) {
        const prior = activity.find(a => a.agentId === input.agentId && a.receipt === input.receipt);
        if (prior) return prior;
      }
      const rec: ActivityRecord = { ...input, seq: ++seq };
      activity.push(rec);
      return rec;
    },
    async listActivity(agentId, cursor, limit): Promise<ActivityPage> {
      const before = cursor === null ? Infinity : Number(cursor);
      const items = activity
        .filter((a) => a.agentId === agentId && a.seq < before)
        .sort((a, b) => b.seq - a.seq)
        .slice(0, limit + 1);
      const page = items.slice(0, limit);
      const last = page[page.length - 1];
      return { items: page, nextCursor: items.length > limit && last ? String(last.seq) : null };
    },
    async getOperation(operationId) {
      return operations.get(operationId) ?? null;
    },
    async insertOperation(op) {
      if (operations.has(op.operationId)) throw new StoreConflictError('state_changed');
      operations.set(op.operationId, op);
    },
    async updateOperation(operationId, expectedStatus, patch) {
      const cur = operations.get(operationId);
      if (!cur || cur.status !== expectedStatus) throw new StoreConflictError('state_changed');
      if (patch.landedSignature && [...operations.values()].some((o) => o.operationId !== operationId && o.landedSignature === patch.landedSignature)) {
        throw new StoreConflictError('state_changed');
      }
      const next: OperationRecord = { ...cur, ...patch, landedSignature: patch.landedSignature ?? cur.landedSignature ?? null };
      operations.set(operationId, next);
      return next;
    },
    async activeDepositsMicro(market: Market, reservedSince: string) {
      let sum = 0n;
      for (const a of agents.values()) {
        if (a.market !== market || !isActiveState(a.state)) continue;
        if (a.state === 'preparing' && a.createdAt < reservedSince) continue;
        sum += a.depositedMicro;
      }
      return sum;
    },
    async close() {},
  };
}
