// The owner operation state machine with mocks: prepare, checks, wallet, save, send, confirm hint, poll.
import { describe, expect, it, vi } from 'vitest';
import { getAddressDecoder } from '@solana/kit';
import { localPending, OperationOpen, POLL_LIMIT_MS, resumeOperation, runOwnerOperation, type SavedOperation } from '../lib/agent/flow';
import type { OperationView } from '../lib/agent/types';
import { WalletChangedTransaction } from '../lib/agent/client';
import { OP_ID, ownerMessage, prepared } from './agent-helpers';

const randomAddress = () => getAddressDecoder().decode(Uint8Array.from({ length: 32 }, () => Math.floor(Math.random() * 256)));

function memoryStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
}
const view = (status: OperationView['status']): OperationView => ({ operationId: OP_ID, kind: 'deploy', status, transactions: [], updatedAt: 'now' });

async function setup(statuses: OperationView['status'][]) {
  const owner = randomAddress();
  const agentKey = randomAddress();
  const bytes = await ownerMessage({ kind: 'deploy', owner, agentKey, depositMicro: 0n, swapsEnabled: false });
  const p = prepared('deploy', owner, agentKey, bytes, { depositMicro: '0', positionAuthority: agentKey, swapsEnabled: false });
  const storage = memoryStorage();
  const store = localPending(owner, storage);
  let clock = 0;
  const queue = [...statuses];
  const calls: string[] = [];
  const deps = {
    review: { kind: 'deploy' as const, owner, amountMicro: '20000000', swapsEnabled: false },
    prepared: async () => (calls.push('prepare'), p),
    check: vi.fn(async () => void calls.push('check')),
    sign: vi.fn(async () => (calls.push('sign'), { signedWire: 'wire', signature: 'sig1' })),
    send: vi.fn(async () => void calls.push('send')),
    confirm: vi.fn(async (op: SavedOperation) => (calls.push('confirm:' + op.signature), { operation: view('submitted'), agent: { agentId: op.agentId, state: 'preparing', heldReason: null } })),
    operation: vi.fn(async () => view(queue.length > 1 ? queue.shift()! : queue[0]!)),
    store,
    sleep: async (ms: number) => void (clock += ms),
    now: () => clock,
  };
  return { owner, p, storage, store, deps, calls };
}

describe('owner operation flow', () => {
  it('prepares, checks, signs, saves, sends, posts the hint and polls to confirmed, then forgets the operation', async () => {
    const s = await setup(['submitted', 'submitted', 'confirmed']);
    let savedDuringSend: SavedOperation | null = null;
    s.deps.send.mockImplementation(async () => {
      savedDuringSend = s.store.load();
    });
    const r = await runOwnerOperation(s.deps);
    expect(r.view?.status).toBe('confirmed');
    expect(r.sendError).toBeNull();
    expect(s.calls).toEqual(['prepare', 'check', 'sign', 'confirm:sig1']);
    expect(savedDuringSend).toMatchObject({ operationId: OP_ID, kind: 'deploy', txId: 'start-1', signature: 'sig1' });
    expect(s.store.load()).toBeNull();
    expect(s.deps.operation).toHaveBeenCalledTimes(3);
  });

  it('never offers a second signature while an operation is open, and resumes it after a reload', async () => {
    const s = await setup(['submitted', 'confirmed']);
    const saved: SavedOperation = { operationId: OP_ID, kind: 'deploy', agentId: s.p.agentId, txId: 'start-1', signature: 'sig0', savedAt: 1 };
    s.store.save(saved);
    await expect(runOwnerOperation(s.deps)).rejects.toBeInstanceOf(OperationOpen);
    expect(s.deps.sign).not.toHaveBeenCalled();
    expect(s.calls).toEqual([]);
    // After a reload: a fresh store over the same storage finds it, posts the hint again and polls.
    const reloaded = localPending(s.owner, s.storage);
    const v = await resumeOperation({ ...s.deps, store: reloaded }, reloaded.load()!);
    expect(v?.status).toBe('confirmed');
    expect(s.calls).toEqual(['confirm:sig0']);
    expect(reloaded.load()).toBeNull();
  });

  it('keeps polling after a send error, and keeps the operation open past the poll limit', async () => {
    const s = await setup(['expired']);
    s.deps.send.mockRejectedValueOnce(new Error('The network did not answer.'));
    const r = await runOwnerOperation(s.deps);
    expect([r.sendError, r.view?.status]).toEqual(['The network did not answer.', 'expired']);
    expect(s.calls).toContain('confirm:sig1');

    const t = await setup(['submitted']);
    const r2 = await runOwnerOperation(t.deps);
    expect(r2.view?.status).toBe('submitted');
    expect(t.store.load()?.signature).toBe('sig1');
    expect(t.deps.operation.mock.calls.length).toBeGreaterThanOrEqual(POLL_LIMIT_MS / 2000);
  });

  it('saves nothing when the check or the wallet refuses', async () => {
    const s = await setup(['confirmed']);
    s.deps.sign.mockRejectedValueOnce(new Error('User rejected the request.'));
    await expect(runOwnerOperation(s.deps)).rejects.toThrow('rejected');
    expect(s.store.load()).toBeNull();
    const t = await setup(['confirmed']);
    t.deps.check.mockRejectedValueOnce(new Error('Independent verification failed.'));
    await expect(runOwnerOperation(t.deps)).rejects.toThrow('Independent');
    expect(t.deps.sign).not.toHaveBeenCalled();
    // A prepared operation that does not match the review never reaches the server check.
    const u = await setup(['confirmed']);
    await expect(runOwnerOperation({ ...u.deps, review: { ...u.deps.review, amountMicro: '1' }, prepared: { ...u.p, agentKey: randomAddress() } })).rejects.toThrow();
    expect(u.deps.check).not.toHaveBeenCalled();
  });

  it('ignores a malformed saved entry', () => {
    const storage = memoryStorage();
    storage.setItem('4lpha.agent.pending.X', JSON.stringify({ operationId: 'manual_1', kind: 'deploy', signature: 's' }));
    expect(localPending('X', storage).load()).toBeNull();
  });
});

describe('a Solflare-changed message (ruling 12)', () => {
  const changed = { reasons: ['program L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95'], sample: { operationId: OP_ID, preparedMessageBase64: 'AA==', walletMessageBase64: 'AQ==' } };
  it('forgets a change the server refused and reports it with its evidence; nothing is polled', async () => {
    const s = await setup(['submitted']);
    s.deps.sign.mockImplementation(async () => ({ signedWire: 'wire', signature: 'sig2', changed }));
    s.deps.send.mockImplementation(async () => { throw Object.assign(new Error('refused'), { code: 'wallet_change_refused' }); });
    await expect(runOwnerOperation(s.deps)).rejects.toBeInstanceOf(WalletChangedTransaction);
    expect(s.store.load()).toBeNull();
    expect(s.deps.confirm).not.toHaveBeenCalled();
    expect(s.deps.operation).not.toHaveBeenCalled();
  });
  it('settles an accepted change like an exact message', async () => {
    const s = await setup(['submitted', 'confirmed']);
    s.deps.sign.mockImplementation(async () => ({ signedWire: 'wire', signature: 'sig3', changed }));
    const r = await runOwnerOperation(s.deps);
    expect([r.view?.status, r.sendError]).toEqual(['confirmed', null]);
  });
  it('keeps a changed message pending when the plane only timed out', async () => {
    const s = await setup(['submitted', 'expired']);
    s.deps.sign.mockImplementation(async () => ({ signedWire: 'wire', signature: 'sig4', changed }));
    s.deps.send.mockImplementation(async () => { throw Object.assign(new Error('The trading server did not answer.'), { code: undefined }); });
    const r = await runOwnerOperation(s.deps);
    expect([r.view?.status, r.sendError]).toEqual(['expired', 'The trading server did not answer.']);
  });
});
