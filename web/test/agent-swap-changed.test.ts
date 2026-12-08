// The send route for an owner-signed swap that Solflare changed (Lighthouse assertions and their compute units), on
// the real G5 captures: the server checks the reviewed bytes in full, accepts only their Lighthouse variant, checks the
// owner signature and the simulation, then hands the wire to the plane's submit (which binds it and relays it once).
// It never sends a changed swap itself. The fixture owners' keys are not ours, so the signature check is stubbed here
// (a switch per test); the plane's tests cover the bind and relay with a real key.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getBase58Decoder, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder, getTransactionDecoder, getTransactionEncoder } from '@solana/kit';
import type { AccountState } from '../lib/agent/swap-server';
import type { AgentView } from '../lib/agent/types';

const sigOk = { value: true };
vi.mock('@solana/kit', async (importOriginal) => {
  const kit = await importOriginal<typeof import('@solana/kit')>();
  return { ...kit, verifySignature: async () => sigOk.value };
});
const { agentRoute } = await import('../lib/agent/server');

interface Fixture {
  readonly market: 'SOL' | 'HYPE'; readonly leg: 'usdc-to-spot'; readonly owner: string; readonly markUsdAtCapture: number;
  readonly payload: { readonly transaction: string }; readonly lookupTables: Record<string, string[]>;
}
const load = (n: string): Fixture => JSON.parse(readFileSync(join(__dirname, 'fixtures', 'swap', n), 'utf8'));
const SOL_BUY = load('sol-usdc-to-spot-owner-signs.json');
const HYPE_BUY = load('hype-usdc-to-spot-owner-signs.json');
const LIGHTHOUSE = 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95';
const AGENT_ID = 'ag_00000000-0000-4000-8000-000000000001';
const OP_ID = 'op_00000000-0000-4000-8000-000000000002';

const messageOf = (f: Fixture) => new Uint8Array(getTransactionDecoder().decode(Buffer.from(f.payload.transaction, 'base64')).messageBytes);
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const hexBytes = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));
const u64 = (v: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); return b; };
const solGuard = Uint8Array.from([...hexBytes('06050300'), ...u64(10_000_000n), ...hexBytes('0403000001000000000000000000')]);

/** Solflare's variant: Lighthouse appended to the read-only static keys (later indices shift), one owner SOL guard. */
function variant(f: Fixture, extraUnits = 20_000): Uint8Array {
  type Ix = { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array };
  type M = { staticAccounts: string[]; header: { numReadonlyNonSignerAccounts: number }; instructions: Ix[] };
  const m = getCompiledTransactionMessageDecoder().decode(messageOf(f)) as unknown as M;
  const n = m.staticAccounts.length;
  const shift = (i: number) => (i >= n ? i + 1 : i);
  const ixs = m.instructions.map((ix) => ({ ...ix, programAddressIndex: shift(ix.programAddressIndex), accountIndices: ix.accountIndices?.map(shift) }));
  const limit = new DataView(ixs[0]!.data!.buffer, ixs[0]!.data!.byteOffset, 5).getUint32(1, true);
  const cu = new Uint8Array(5); cu[0] = 2; new DataView(cu.buffer).setUint32(1, limit + extraUnits, true);
  ixs[0] = { ...ixs[0]!, data: cu };
  const next = { ...m, staticAccounts: [...m.staticAccounts, LIGHTHOUSE], header: { ...m.header, numReadonlyNonSignerAccounts: m.header.numReadonlyNonSignerAccounts + 1 },
    instructions: [...ixs, { programAddressIndex: n, accountIndices: [0], data: solGuard }] };
  return new Uint8Array(getCompiledTransactionMessageEncoder().encode(next as never));
}
const SIG = new Uint8Array(64).fill(7);
const SIG58 = getBase58Decoder().decode(SIG);
/** Whether the wire carries the owner's signature (Solflare's variant), not the unsigned reviewed bytes. */
const signedBy = (wire: string, owner: string) => !!getTransactionDecoder().decode(Buffer.from(wire, 'base64')).signatures[owner as never];
const signedWire = (f: Fixture, message: Uint8Array) => b64(new Uint8Array(getTransactionEncoder().encode({ messageBytes: message as never, signatures: { [f.owner]: SIG } as never })));

function agentFor(f: Fixture): AgentView {
  return {
    agentId: AGENT_ID, owner: f.owner, agentKey: 'E61VuARXyDEJ9WSdWzVua9GTCmtxi2duGQf7DMSi3hsV', state: 'held', heldReason: 'swap_in_pending', strategyId: 'neutral-carry',
    market: f.market, preset: 'standard', params: { bufferBps: 2000 }, startedAt: '2026-12-06T04:00:00Z', depositedMicro: '10000000', equityMicro: null, positions: [],
    asOf: '2026-12-06T04:08:00Z',
    swap: { phase: 'awaiting_swap_in', owned: '1', remaining: '0', unattributed: '0', receiptMismatch: false, hedgeIncompleteSince: null, swapInDeadline: null },
  };
}

function world(f: Fixture, plane: { status?: number; signature?: string; simErr?: unknown } = {}) {
  const submits: { url: string; body: unknown }[] = [];
  const sent: string[] = [];
  const fetchPlane = vi.fn(async (url: URL | string, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/account')) return new Response(JSON.stringify({ data: { owner: f.owner } }), { status: 200 });
    if (u.endsWith('/submit')) {
      submits.push({ url: u, body: JSON.parse(String(init?.body)) });
      const status = plane.status ?? 200;
      return new Response(JSON.stringify(status === 200 ? { data: { signature: plane.signature ?? SIG58 } } : { error: { message: 'Refused by the plane.', code: 'x' } }), { status });
    }
    return new Response(JSON.stringify({ data: agentFor(f) }), { status: 200 });
  }) as unknown as typeof fetch;
  const token = (amount: bigint | null): AccountState => ({ lamports: 2_039_280n, tokenAmount: amount });
  const owner: AccountState = { lamports: 50_000_000n, tokenAmount: null };
  const rest = f.market === 'SOL' ? [] : [null];
  const env = {
    rpcUrl: 'https://rpc', planeUrl: 'http://plane', fetch: fetchPlane, now: () => 2_000,
    mark: async () => ({ price: f.markUsdAtCapture, timestampMs: 1_000 }),
    swapRpc: {
      lookupTables: async (addrs: readonly string[]) => Object.fromEntries(addrs.map((a) => [a, f.lookupTables[a]!])),
      accounts: async () => [owner, token(5_000_000n), null, token(0n), ...rest],
      simulateWithAccounts: async (wire: string) => ({ err: signedBy(wire, f.owner) ? plane.simErr ?? null : null, accounts: [{ lamports: owner.lamports - 200_000n, tokenAmount: null }, token(5_000_000n), null, token(0n), ...rest] }),
      send: async (w: string) => (sent.push(w), 'x'),
    },
  };
  const send = (body: Record<string, unknown>) => agentRoute(new Request('https://localhost:3443/api/agent/send', {
    method: 'POST', body: JSON.stringify({ kind: 'swap_in', owner: f.owner, agentId: AGENT_ID, reviewedMessageBase64: b64(messageOf(f)), ...body }),
    headers: { origin: 'https://localhost:3443', 'content-type': 'application/json', cookie: '__Host-4lpha-session=s1' },
  }), 'send', env);
  return { send, submits, sent };
}

describe('send route: a swap Solflare changed', () => {
  beforeEach(() => { sigOk.value = true; });

  it('hands the checked Lighthouse variant to the plane submit once and never sends it itself', async () => {
    for (const f of [SOL_BUY, HYPE_BUY]) {
      const w = world(f);
      const wire = signedWire(f, variant(f));
      const res = await w.send({ operationId: OP_ID, signedWire: wire });
      expect(res.status).toBe(200);
      expect((await res.json()).data).toEqual({ signature: SIG58, submitted: true });
      expect(w.submits).toEqual([{ url: 'http://plane/v1/operations/' + OP_ID + '/submit', body: { wire } }]);
      expect(w.sent).toEqual([]);
    }
  });

  it('refuses without an operation id, on any other change, a bad signature or a failed simulation, and submits nothing', async () => {
    const f = SOL_BUY;
    const cases: [Record<string, unknown>, () => void][] = [
      [{ signedWire: signedWire(f, variant(f)) }, () => undefined],
      [{ operationId: OP_ID, signedWire: signedWire(f, variant(f, 40_000)) }, () => undefined],
      [{ operationId: OP_ID, signedWire: signedWire(f, variant(f)) }, () => { sigOk.value = false; }],
    ];
    for (const [body, arrange] of cases) {
      sigOk.value = true;
      arrange();
      const w = world(f);
      const res = await w.send(body);
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe('wallet_change_refused');
      expect(w.submits).toEqual([]);
      expect(w.sent).toEqual([]);
    }
    sigOk.value = true;
    const failing = world(f, { simErr: { InstructionError: [3, 'Custom'] } });
    const res = await failing.send({ operationId: OP_ID, signedWire: signedWire(f, variant(f)) });
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('wallet_change_refused');
    expect(failing.submits).toEqual([]);
  });

  it('passes a plane refusal back as a wallet-change refusal, and flags another bound signature', async () => {
    const f = HYPE_BUY;
    const refused = world(f, { status: 400 });
    const r1 = await refused.send({ operationId: OP_ID, signedWire: signedWire(f, variant(f)) });
    expect(r1.status).toBe(400);
    expect((await r1.json()).error.code).toBe('wallet_change_refused');
    const other = world(f, { signature: getBase58Decoder().decode(new Uint8Array(64).fill(9)) });
    const r2 = await other.send({ operationId: OP_ID, signedWire: signedWire(f, variant(f)) });
    expect(r2.status).toBe(502);
    expect(other.sent).toEqual([]);
  });
});

/** Phantom's variant: Lighthouse appended, an assertion before the swap and a lamport floor after, compute budget untouched. */
function phantomVariant(f: Fixture, first = 6): Uint8Array {
  type Ix = { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array };
  type M = { staticAccounts: string[]; header: { numReadonlyNonSignerAccounts: number }; instructions: Ix[] };
  const m = getCompiledTransactionMessageDecoder().decode(messageOf(f)) as unknown as M;
  const n = m.staticAccounts.length;
  const shift = (i: number) => (i >= n ? i + 1 : i);
  const ixs = m.instructions.map((ix) => ({ ...ix, programAddressIndex: shift(ix.programAddressIndex), accountIndices: ix.accountIndices?.map(shift) }));
  const guard = (d: number): Ix => ({ programAddressIndex: n, accountIndices: [0],
    data: Uint8Array.from([d, ...hexBytes('040300'), ...u64(10_000_000n), ...hexBytes('0403000001000000000000000000')]) });
  const next = { ...m, staticAccounts: [...m.staticAccounts, LIGHTHOUSE], header: { ...m.header, numReadonlyNonSignerAccounts: m.header.numReadonlyNonSignerAccounts + 1 },
    instructions: [...ixs.slice(0, 2), guard(first), ...ixs.slice(2), guard(6)] };
  return new Uint8Array(getCompiledTransactionMessageEncoder().encode(next as never));
}

describe('send route: a swap Phantom changed (docs/specs/phantom-wallet-guards.md)', () => {
  beforeEach(() => { sigOk.value = true; });

  it('hands the guarded swap to the plane submit once, and refuses it with a Lighthouse memory write', async () => {
    for (const f of [SOL_BUY, HYPE_BUY]) {
      const w = world(f);
      const wire = signedWire(f, phantomVariant(f));
      const res = await w.send({ operationId: OP_ID, signedWire: wire });
      expect(res.status).toBe(200);
      expect((await res.json()).data).toEqual({ signature: SIG58, submitted: true });
      expect(w.submits).toEqual([{ url: 'http://plane/v1/operations/' + OP_ID + '/submit', body: { wire } }]);
      expect(w.sent).toEqual([]);
      const refused = world(f);
      const no = await refused.send({ operationId: OP_ID, signedWire: signedWire(f, phantomVariant(f, 0)) });
      expect(no.status).toBe(400);
      expect((await no.json()).error.code).toBe('wallet_change_refused');
      expect(refused.submits).toEqual([]);
      expect(refused.sent).toEqual([]);
    }
  });
});
