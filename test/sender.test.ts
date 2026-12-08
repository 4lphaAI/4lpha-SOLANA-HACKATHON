// Settling a sent transaction from the chain (docs/specs/executor.md section 5): a timeout is not a failure, and
// "expired" only after the FINALIZED height has passed the last valid block height with nothing found.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { reconcileSignature, waitForSettlement } from '../src/chain/sender.ts';
import { fakeChain } from './helpers/agent.ts';

const LVBH = 2_000n;

describe('reconcileSignature', () => {
  it('settles confirmed and failed transactions from their status', async () => {
    const c = fakeChain();
    c.statuses.set('ok', { slot: 10n, confirmationStatus: 'confirmed', failed: false });
    c.statuses.set('bad', { slot: 11n, confirmationStatus: 'finalized', failed: true });
    assert.deepEqual(await reconcileSignature(c, 'ok', LVBH), { status: 'confirmed', slot: 10n });
    assert.deepEqual(await reconcileSignature(c, 'bad', LVBH), { status: 'failed_on_chain', slot: 11n });
  });

  it('stays pending while the finalized height has not passed the last valid height', async () => {
    const c = fakeChain();
    c.finalizedHeight = 2_000n;
    assert.deepEqual(await reconcileSignature(c, 'none', LVBH), { status: 'pending' });
  });

  it('expires only past the finalized height with nothing found', async () => {
    const c = fakeChain();
    c.finalizedHeight = 2_001n;
    assert.deepEqual(await reconcileSignature(c, 'none', LVBH), { status: 'expired' });
  });

  it('is unknown, not expired, when the status node is behind the finalized slot or getTransaction finds it (audit C1)', async () => {
    const c = fakeChain();
    c.finalizedHeight = 2_001n;
    c.finalizedSlot = 6_000n;
    c.statusContextSlot = 5_999n;
    assert.deepEqual(await reconcileSignature(c, 'none', LVBH), { status: 'unknown' });
    c.statusContextSlot = 6_000n;
    c.found.add('none');
    assert.deepEqual(await reconcileSignature(c, 'none', LVBH), { status: 'unknown' });
    c.found.clear();
    assert.deepEqual(await reconcileSignature(c, 'none', LVBH), { status: 'expired' });
  });

  it('is unknown when seen but never confirmed after expiry, or when the chain cannot be read', async () => {
    const c = fakeChain();
    c.finalizedHeight = 2_001n;
    c.statuses.set('seen', { slot: 9n, confirmationStatus: 'processed', failed: false });
    assert.deepEqual(await reconcileSignature(c, 'seen', LVBH), { status: 'unknown' });
    c.failReads = true;
    assert.deepEqual(await reconcileSignature(c, 'none', LVBH), { status: 'unknown' });
  });
});

describe('waitForSettlement', () => {
  it('returns pending at the timeout instead of failing', async () => {
    const c = fakeChain();
    let t = 0;
    const r = await waitForSettlement(c, 'none', LVBH, { timeoutMs: 10, pollMs: 5, sleep: async (ms) => { t += ms; }, nowMs: () => t });
    assert.deepEqual(r, { status: 'pending' });
  });

  it('returns as soon as the chain settles it', async () => {
    const c = fakeChain();
    let polls = 0;
    const r = await waitForSettlement(c, 'later', LVBH, {
      pollMs: 1,
      sleep: async () => {
        if (++polls === 2) c.statuses.set('later', { slot: 12n, confirmationStatus: 'confirmed', failed: false });
      },
    });
    assert.deepEqual(r, { status: 'confirmed', slot: 12n });
  });
});
