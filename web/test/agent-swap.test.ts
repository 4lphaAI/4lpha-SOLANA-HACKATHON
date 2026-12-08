// The web app's own check of an owner-signed collateral swap (Arbitrage), on the real G5 owner-signed captures of
// 2026-12-06 (public data, trimmed copies of the plane's fixtures): the browser check, the server check with its
// derived addresses, floor and simulated effects, and the routes.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { getTransactionDecoder } from '@solana/kit';
import { OwnerCheckError } from '../lib/agent/message';
import { atomsText, checkSwapMessage, checkSwapPrepared, decimalToAtoms, SWAP_DISCRIMINATORS, swapAmountCap, swapPhaseOk, type SwapMarket } from '../lib/agent/swap';
import { checkSwapOnServer, fairOut, ownerSwapAddresses, SwapRefusal, type AccountState, type SwapDeps } from '../lib/agent/swap-server';
import { agentRoute } from '../lib/agent/server';
import { localPending } from '../lib/agent/flow';
import { TX_ID } from '../lib/agent/template';
import type { AgentView, PreparedOperation } from '../lib/agent/types';

interface Fixture {
  readonly market: SwapMarket; readonly leg: 'usdc-to-spot' | 'spot-to-usdc'; readonly owner: string; readonly traderAddress: string; readonly markUsdAtCapture: number;
  readonly payload: { readonly transaction: string; readonly amountInAtoms: string; readonly minAmountOutAtoms: string };
  readonly lookupTables: Record<string, string[]>;
}
const load = (name: string): Fixture => JSON.parse(readFileSync(join(__dirname, 'fixtures', 'swap', name), 'utf8'));
const SOL_BUY = load('sol-usdc-to-spot-owner-signs.json');
const HYPE_BUY = load('hype-usdc-to-spot-owner-signs.json');
const SOL_SELL = load('sol-spot-to-usdc-owner-signs-layout.json');
const ETH_SELL = load('eth-spot-to-usdc-owner-signs-layout.json');
const ALL = [SOL_BUY, HYPE_BUY, SOL_SELL, ETH_SELL];

const messageOf = (f: Fixture) => new Uint8Array(getTransactionDecoder().decode(Buffer.from(f.payload.transaction, 'base64')).messageBytes);
const direction = (f: Fixture) => (f.leg === 'usdc-to-spot' ? 'buy' : 'sell') as 'buy' | 'sell';
const kindOf = (f: Fixture) => (f.leg === 'usdc-to-spot' ? 'swap_in' : 'swap_out') as 'swap_in' | 'swap_out';
const want = (f: Fixture) => ({ owner: f.owner, direction: direction(f), market: f.market, amountInAtoms: BigInt(f.payload.amountInAtoms), minOutAtoms: BigInt(f.payload.minAmountOutAtoms) });
const refuses = (fn: () => unknown, text?: RegExp) => {
  try { fn(); } catch (e) { expect(e).toBeInstanceOf(OwnerCheckError); if (text) expect(String((e as Error).message)).toMatch(text); return; }
  throw new Error('expected a refusal');
};
/** Replaces the first occurrence of `find` in the message (a byte-level mutation of an otherwise real swap). */
function patch(bytes: Uint8Array, find: Uint8Array, replace: Uint8Array): Uint8Array {
  const out = bytes.slice();
  for (let i = 0; i + find.length <= out.length; i++) {
    if (find.every((b, k) => out[i + k] === b)) { out.set(replace, i); return out; }
  }
  throw new Error('pattern not found');
}
const u64 = (v: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); return b; };

function agentFor(f: Fixture, over: Partial<AgentView> = {}): AgentView {
  const buy = f.leg === 'usdc-to-spot';
  return {
    agentId: 'ag_00000000-0000-4000-8000-000000000001', owner: f.owner, agentKey: 'E61VuARXyDEJ9WSdWzVua9GTCmtxi2duGQf7DMSi3hsV', state: buy ? 'held' : 'stopping',
    heldReason: buy ? 'swap_in_pending' : 'swap_out_pending', strategyId: 'neutral-carry', market: f.market, preset: 'standard', params: { bufferBps: 2000 },
    startedAt: '2026-12-06T04:00:00Z', depositedMicro: '10000000', equityMicro: null, positions: [], asOf: '2026-12-06T04:08:00Z',
    swap: { phase: buy ? 'awaiting_swap_in' : 'awaiting_swap_out', owned: '1', remaining: buy ? '0' : '1', unattributed: '0', receiptMismatch: false, hedgeIncompleteSince: null, swapInDeadline: null },
    ...over,
  };
}
function preparedFor(f: Fixture, over: Partial<PreparedOperation['expected']> = {}): PreparedOperation {
  const kind = kindOf(f);
  const msg = messageOf(f);
  const fair = (BigInt(f.payload.minAmountOutAtoms) * 10_000n) / 9_800n;
  return {
    operationId: 'op_00000000-0000-4000-8000-000000000002', kind, agentId: 'ag_00000000-0000-4000-8000-000000000001', account: { portfolioIndex: 0, subaccountIndex: 0 },
    agentKey: 'E61VuARXyDEJ9WSdWzVua9GTCmtxi2duGQf7DMSi3hsV', permissions: [],
    transactions: [{ id: kind + '-1', base64: f.payload.transaction, summary: ['Swaps.'] }],
    expected: {
      programs: ['ComputeBudget111111111111111111111111111111', 'PrtuqNtGg3ssmMP3mwj4cqzCm1yM69qdjexfgUQTqkL', 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
        'EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih', 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'],
      instructions: {}, feePayer: f.owner, signers: [f.owner], messageBase64: Buffer.from(msg).toString('base64'), lookupTables: f.lookupTables,
      swap: { direction: direction(f), market: f.market, asset: f.market, amountInAtoms: String(f.payload.amountInAtoms), minOutAtoms: String(f.payload.minAmountOutAtoms), fairOutAtoms: String(fair) },
      ...over,
    },
    expiresAt: '2099-01-01T00:00:00Z',
  };
}

describe('swap message check', () => {
  it('pins the discriminators to sha256("global:<name>")', () => {
    const anchor = (n: string) => new Uint8Array(createHash('sha256').update('global:' + n).digest().subarray(0, 8));
    expect(SWAP_DISCRIMINATORS.swapNative).toEqual(anchor('swap_native'));
    expect(SWAP_DISCRIMINATORS.swapSpotWithUsdc).toEqual(anchor('swap_spot_with_usdc'));
    expect(SWAP_DISCRIMINATORS.parrotCreateTempAccount).toEqual(anchor('create_temp_account'));
  });

  it('accepts every captured swap (SOL native, SPL with a custody create, both directions) and reports its accounts', () => {
    for (const f of ALL) {
      const facts = checkSwapMessage(messageOf(f), f.lookupTables, want(f));
      expect(facts.traderAccount).toBe(f.traderAddress);
      expect(facts.amountInAtoms).toBe(BigInt(f.payload.amountInAtoms));
      expect(facts.staging.length).toBe(f.market === 'SOL' ? 1 : 2);
      expect(facts.custody === null).toBe(f.market === 'SOL');
      expect(facts.unitLimit).toBeLessThanOrEqual(1_400_000);
    }
  });

  it('refuses another owner, another direction or market, other amounts and unresolved lookup tables', () => {
    const m = messageOf(SOL_BUY);
    refuses(() => checkSwapMessage(m, SOL_BUY.lookupTables, { ...want(SOL_BUY), owner: SOL_BUY.traderAddress }), /fee payer/);
    refuses(() => checkSwapMessage(m, SOL_BUY.lookupTables, { ...want(SOL_BUY), direction: 'sell' }), /direction/);
    refuses(() => checkSwapMessage(m, SOL_BUY.lookupTables, { ...want(SOL_BUY), market: 'HYPE' }));
    refuses(() => checkSwapMessage(m, SOL_BUY.lookupTables, { ...want(SOL_BUY), amountInAtoms: 2_000_000n }), /amount in/);
    refuses(() => checkSwapMessage(m, SOL_BUY.lookupTables, { ...want(SOL_BUY), minOutAtoms: 1n }), /minimum out/);
    refuses(() => checkSwapMessage(m, {}, want(SOL_BUY)), /lookup table/);
    const [first] = Object.keys(SOL_BUY.lookupTables);
    refuses(() => checkSwapMessage(m, { ...SOL_BUY.lookupTables, [first!]: SOL_BUY.lookupTables[first!]!.slice(0, 2) }, want(SOL_BUY)), /lookup tables/);
  });

  it('refuses byte-level changes to the swap: direction, minimum out, priority fee', () => {
    const m = messageOf(SOL_BUY);
    const head = Uint8Array.from([...SWAP_DISCRIMINATORS.swapNative, 1]);
    const flipped = patch(m, head, Uint8Array.from([...SWAP_DISCRIMINATORS.swapNative, 0]));
    refuses(() => checkSwapMessage(flipped, SOL_BUY.lookupTables, want(SOL_BUY)), /direction/);
    const lowFloor = patch(m, u64(BigInt(SOL_BUY.payload.minAmountOutAtoms)), u64(1n));
    refuses(() => checkSwapMessage(lowFloor, SOL_BUY.lookupTables, want(SOL_BUY)), /minimum out/);
    const pricey = patch(m, Uint8Array.from([3, ...u64(100_000n)]), Uint8Array.from([3, ...u64(10_000_000_000n)]));
    refuses(() => checkSwapMessage(pricey, SOL_BUY.lookupTables, want(SOL_BUY)), /priority/);
  });
});

describe('prepared swap check (browser)', () => {
  it('accepts the plane\'s prepared swap in and swap back for the agent waiting for it', () => {
    const c = checkSwapPrepared(preparedFor(SOL_BUY), { kind: 'swap_in', owner: SOL_BUY.owner, agent: agentFor(SOL_BUY) });
    expect([c.txId, c.swap.direction, c.swap.amountInAtoms]).toEqual(['swap_in-1', 'buy', 1_000_000n]);
    const out = checkSwapPrepared(preparedFor(ETH_SELL), { kind: 'swap_out', owner: ETH_SELL.owner, agent: agentFor(ETH_SELL) });
    expect(out.txId).toBe('swap_out-1');
  });

  it('refuses a swap the agent is not waiting for, one larger than the deposit or the bought spot, and a low floor', () => {
    const p = preparedFor(SOL_BUY);
    const review = (agent: AgentView) => ({ kind: 'swap_in' as const, owner: SOL_BUY.owner, agent });
    refuses(() => checkSwapPrepared(p, review(agentFor(SOL_BUY, { state: 'running' }))), /not waiting/);
    refuses(() => checkSwapPrepared(p, review(agentFor(SOL_BUY, { depositedMicro: '999999' }))), /larger than your deposit/);
    refuses(() => checkSwapPrepared(p, review(agentFor(SOL_BUY, { strategyId: 'grid' }))), /not waiting/);
    refuses(() => checkSwapPrepared(preparedFor(SOL_BUY, { swap: { ...p.expected.swap!, fairOutAtoms: '99999999999' } }), review(agentFor(SOL_BUY))), /floor/);
    refuses(() => checkSwapPrepared(preparedFor(SOL_BUY, { messageBase64: Buffer.from(messageOf(HYPE_BUY)).toString('base64') }), review(agentFor(SOL_BUY))), /reviewed message/);
    refuses(() => checkSwapPrepared({ ...p, kind: 'swap_out' }, review(agentFor(SOL_BUY))), /kind/);
    const sell = preparedFor(SOL_SELL);
    refuses(() => checkSwapPrepared(sell, { kind: 'swap_out', owner: SOL_SELL.owner, agent: agentFor(SOL_SELL, { swap: { ...agentFor(SOL_SELL).swap!, remaining: '0.01' } }) }), /sells more/);
  });

  it('amount helpers: exact decimals, caps and phases', () => {
    expect(decimalToAtoms('1.5', 9)).toBe(1_500_000_000n);
    expect(() => decimalToAtoms('1.0000000001', 9)).toThrow(OwnerCheckError);
    expect(atomsText(16_855_170n, 9)).toBe('0.01685517');
    expect(swapAmountCap(agentFor(SOL_SELL), 'swap_out')).toBe(1_000_000_000n);
    expect(swapPhaseOk(agentFor(SOL_BUY), 'swap_in')).toBe(true);
    expect(swapPhaseOk(agentFor(SOL_BUY), 'swap_out')).toBe(false);
  });

  it('keeps a signed swap in this browser like any owner action (no second signature after a reload)', () => {
    const mem = new Map<string, string>();
    const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
    const s = localPending('owner1', storage);
    s.save({ operationId: 'op_00000000-0000-4000-8000-000000000002', kind: 'swap_in', agentId: 'ag_x', txId: TX_ID.swap_in, signature: 'sig', savedAt: 1 });
    expect(s.load()?.kind).toBe('swap_in');
  });
});

describe('swap check (web server)', () => {
  const token = (amount: bigint | null): AccountState => ({ lamports: 2_039_280n, tokenAmount: amount });
  function deps(f: Fixture, over: Partial<SwapDeps> & { before?: (AccountState | null)[]; after?: (AccountState | null)[] } = {}): SwapDeps {
    const owner: AccountState = { lamports: 50_000_000n, tokenAmount: null };
    const before = over.before ?? [owner, token(5_000_000n), null, token(0n), ...(f.market === 'SOL' ? [] : [null])];
    const after = over.after ?? [{ lamports: owner.lamports - 200_000n, tokenAmount: null }, token(5_000_000n), null, token(0n), ...(f.market === 'SOL' ? [] : [null])];
    return {
      rpc: {
        lookupTables: async (addrs) => Object.fromEntries(addrs.map((a) => [a, f.lookupTables[a]!])),
        accounts: async () => before,
        simulateWithAccounts: async () => ({ err: null, accounts: after }),
        send: async () => 'unused',
      },
      readAgent: async () => agentFor(f),
      mark: async () => ({ price: f.markUsdAtCapture, timestampMs: 1_000 }),
      now: () => 2_000,
      ...over,
    };
  }
  const intent = (f: Fixture) => ({ kind: kindOf(f), owner: f.owner, agentId: 'ag_00000000-0000-4000-8000-000000000001' });

  it('derives the trader exactly as the captures show', async () => {
    for (const f of ALL) expect((await ownerSwapAddresses(f.owner, f.market)).trader).toBe(f.traderAddress);
  });

  it('accepts each captured swap with a fresh mark and a wallet that loses only fees', async () => {
    for (const f of ALL) {
      const r = await checkSwapOnServer(intent(f), messageOf(f), f.payload.transaction, deps(f));
      expect(r.facts.minOutAtoms).toBe(BigInt(f.payload.minAmountOutAtoms));
    }
  });

  it('refuses a stale mark, a far-off mark, a token debit, a large SOL loss, a failed simulation and another owner\'s agent', async () => {
    const f = SOL_BUY;
    await expect(checkSwapOnServer(intent(f), messageOf(f), f.payload.transaction, deps(f, { now: () => 1_000 + 121_000 }))).rejects.toBeInstanceOf(SwapRefusal);
    await expect(checkSwapOnServer(intent(f), messageOf(f), f.payload.transaction, deps(f, { mark: async () => ({ price: f.markUsdAtCapture * 0.9, timestampMs: 1_000 }) })))
      .rejects.toThrow(/floor/);
    const owner: AccountState = { lamports: 50_000_000n, tokenAmount: null };
    await expect(checkSwapOnServer(intent(f), messageOf(f), f.payload.transaction, deps(f, { after: [owner, token(4_000_000n), null, token(0n)] })))
      .rejects.toThrow(/tokens out of your wallet/);
    await expect(checkSwapOnServer(intent(f), messageOf(f), f.payload.transaction, deps(f, { after: [{ lamports: 40_000_000n, tokenAmount: null }, token(5_000_000n), null, token(0n)] })))
      .rejects.toThrow(/more SOL/);
    const failing = deps(f);
    await expect(checkSwapOnServer(intent(f), messageOf(f), f.payload.transaction, { ...failing, rpc: { ...failing.rpc, simulateWithAccounts: async () => ({ err: 'X', accounts: [] }) } }))
      .rejects.toThrow(/simulation/);
    await expect(checkSwapOnServer(intent(f), messageOf(f), f.payload.transaction, deps(f, { readAgent: async () => ({ ...agentFor(f), owner: f.traderAddress }) })))
      .rejects.toBeInstanceOf(SwapRefusal);
    // The message's fee payer is not the agent's owner: refused by the message check.
    const other = f.traderAddress;
    await expect(checkSwapOnServer({ ...intent(f), owner: other }, messageOf(f), f.payload.transaction, deps(f, { readAgent: async () => agentFor(SOL_BUY, { owner: other }) })))
      .rejects.toThrow(/fee payer/);
  });

  it('fair value at the mark, both directions', () => {
    expect(fairOut('buy', 'SOL', 1_000_000n, 59.08)).toBe(16_926_201n);
    expect(fairOut('sell', 'ETH', 71_380n, 1394.4)).toBe(995_322n);
  });

  it('routes a swap check and refuses a wallet-changed swap without sending it', async () => {
    const f = SOL_BUY;
    const fetchPlane = vi.fn(async (url: URL | string) => {
      const u = String(url);
      if (u.endsWith('/account')) return new Response(JSON.stringify({ data: { owner: f.owner } }), { status: 200 });
      return new Response(JSON.stringify({ data: agentFor(f) }), { status: 200 });
    }) as unknown as typeof fetch;
    const d = deps(f);
    const sent: string[] = [];
    const env = { rpcUrl: 'https://rpc', planeUrl: 'http://plane', fetch: fetchPlane, swapRpc: { ...d.rpc, send: async (w: string) => (sent.push(w), 'x') }, mark: d.mark, now: d.now };
    const req = (action: 'check' | 'send', body: unknown) => new Request('https://localhost:3443/api/agent/' + action, {
      method: 'POST', body: JSON.stringify(body), headers: { origin: 'https://localhost:3443', 'content-type': 'application/json', cookie: '__Host-4lpha-session=s1' },
    });
    const ok = await agentRoute(req('check', { ...intent(f), wire: f.payload.transaction }), 'check', env);
    expect(ok.status).toBe(200);
    const changed = await agentRoute(req('send', { ...intent(f), reviewedMessageBase64: Buffer.from(messageOf(HYPE_BUY)).toString('base64'), signedWire: f.payload.transaction }), 'send', env);
    expect(changed.status).toBe(400);
    expect((await changed.json()).error.code).toBe('wallet_change_refused');
    const unsigned = await agentRoute(req('send', { ...intent(f), reviewedMessageBase64: Buffer.from(messageOf(f)).toString('base64'), signedWire: f.payload.transaction }), 'send', env);
    expect(unsigned.status).toBe(400);
    expect(sent).toEqual([]);
  });
});
