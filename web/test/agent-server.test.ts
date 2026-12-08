// The web server's check and send routes, offline: session, derivation check, simulation, signed bytes, broadcast.
import { describe, expect, it, vi } from 'vitest';
import { getAddressDecoder, getBase58Decoder, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder } from '@solana/kit';
import { agentRoute, type AgentRpc } from '../lib/agent/server';
import { ownerMessage, signedWire, testOwner, unsignedWire } from './agent-helpers';

const randomAddress = () => getAddressDecoder().decode(Uint8Array.from({ length: 32 }, () => Math.floor(Math.random() * 256)));
const ORIGIN = 'https://localhost:3443';

function request(action: 'check' | 'send', body: unknown, headers: Record<string, string> = {}) {
  return new Request(ORIGIN + '/api/agent/' + action, {
    method: 'POST', body: JSON.stringify(body),
    headers: { origin: ORIGIN, 'content-type': 'application/json', cookie: '__Host-4lpha-session=s1', ...headers },
  });
}
function plane(owner: string, ok = true) {
  return vi.fn(async (url: URL | string, init?: RequestInit) => {
    // The session-only route (no venue read) answers the session check.
    expect(String(url)).toBe('http://plane/v1/auth/session');
    expect(new Headers(init?.headers).get('cookie')).toBe('__Host-4lpha-session=s1');
    return new Response(JSON.stringify(ok ? { data: { owner } } : { error: { code: 'unauthorized' } }), { status: ok ? 200 : 401 });
  }) as unknown as typeof fetch;
}
function rpc(over: Partial<AgentRpc> = {}): AgentRpc & { sent: string[] } {
  const sent: string[] = [];
  return { sent, simulate: async () => ({ err: null, unitsConsumed: 61_000n }), send: async (w) => (sent.push(w), 'unset'), ...over };
}

async function deployCase() {
  const { owner, sign } = await testOwner();
  const agentKey = randomAddress();
  const intent = { kind: 'deploy' as const, owner, agentKey, depositMicro: '10000000', swapsEnabled: false };
  const bytes = await ownerMessage({ ...intent, depositMicro: 10_000_000n });
  return { owner, sign, agentKey, intent, bytes };
}

describe('agent check and send routes', () => {
  it('refuses a cross-site call, a missing configuration and a caller without the owner session', async () => {
    const c = await deployCase();
    const env = { rpcUrl: 'https://rpc', planeUrl: 'http://plane', fetch: plane(c.owner), rpc: rpc() };
    expect((await agentRoute(request('check', { ...c.intent, wire: unsignedWire(c.bytes) }, { origin: 'https://evil.example' }), 'check', env)).status).toBe(403);
    expect((await agentRoute(request('check', {}), 'check', { rpcUrl: undefined, planeUrl: 'http://plane' })).status).toBe(503);
    const noSession = await agentRoute(request('check', { ...c.intent, wire: unsignedWire(c.bytes) }), 'check', { ...env, fetch: plane(c.owner, false) });
    expect(noSession.status).toBe(401);
    expect((await agentRoute(request('check', { ...c.intent, kind: 'swap' }), 'check', env)).status).toBe(400);
  });

  it('checks an unsigned start against the derivation and simulates it', async () => {
    const c = await deployCase();
    const r = rpc();
    const res = await agentRoute(request('check', { ...c.intent, wire: unsignedWire(c.bytes) }), 'check', { rpcUrl: 'https://rpc', planeUrl: 'http://plane', fetch: plane(c.owner), rpc: r });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ ok: true, unitsConsumed: '61000' });
    const wrongAgent = await agentRoute(request('check', { ...c.intent, agentKey: randomAddress(), wire: unsignedWire(c.bytes) }), 'check', { rpcUrl: 'https://rpc', planeUrl: 'http://plane', fetch: plane(c.owner), rpc: r });
    expect(wrongAgent.status).toBe(400);
    expect((await wrongAgent.json()).error.message).toContain('Independent verification failed');
    const failing = await agentRoute(request('check', { ...c.intent, wire: unsignedWire(c.bytes) }), 'check',
      { rpcUrl: 'https://rpc', planeUrl: 'http://plane', fetch: plane(c.owner), rpc: rpc({ simulate: async () => ({ err: { InstructionError: [3, 'Custom'] }, unitsConsumed: null }) }) });
    expect(failing.status).toBe(400);
  });

  it('broadcasts exactly the reviewed bytes signed by the owner alone, once', async () => {
    const c = await deployCase();
    const sig = await c.sign(c.bytes);
    const wire = signedWire(c.bytes, { [c.owner]: sig });
    const { getBase58Decoder } = await import('@solana/kit');
    const expected = getBase58Decoder().decode(sig);
    const r = rpc({ send: async (w) => (r.sent.push(w), expected) });
    const env = { rpcUrl: 'https://rpc', planeUrl: 'http://plane', fetch: plane(c.owner), rpc: r };
    const reviewed = Buffer.from(c.bytes).toString('base64');
    const ok = await agentRoute(request('send', { ...c.intent, reviewedMessageBase64: reviewed, signedWire: wire }), 'send', env);
    expect(ok.status).toBe(200);
    expect((await ok.json()).data).toEqual({ signature: expected });
    expect(r.sent).toEqual([wire]);
  });

  it('sends nothing for another message, a missing or forged signature, or a changed intent', async () => {
    const c = await deployCase();
    const r = rpc();
    const env = { rpcUrl: 'https://rpc', planeUrl: 'http://plane', fetch: plane(c.owner), rpc: r };
    const reviewed = Buffer.from(c.bytes).toString('base64');
    const other = await ownerMessage({ ...c.intent, depositMicro: 0n });
    const otherSigned = signedWire(other, { [c.owner]: await c.sign(other) });
    expect((await agentRoute(request('send', { ...c.intent, reviewedMessageBase64: reviewed, signedWire: otherSigned }), 'send', env)).status).toBe(400);
    expect((await agentRoute(request('send', { ...c.intent, reviewedMessageBase64: reviewed, signedWire: signedWire(c.bytes, { [c.owner]: null }) }), 'send', env)).status).toBe(400);
    const forged = await c.sign(other);
    const bad = await agentRoute(request('send', { ...c.intent, reviewedMessageBase64: reviewed, signedWire: signedWire(c.bytes, { [c.owner]: forged }) }), 'send', env);
    expect([bad.status, (await bad.json()).error.message]).toEqual([400, 'The owner signature is invalid. Nothing was sent.']);
    const sig = await c.sign(c.bytes);
    expect((await agentRoute(request('send', { ...c.intent, depositMicro: '1', reviewedMessageBase64: reviewed, signedWire: signedWire(c.bytes, { [c.owner]: sig }) }), 'send', env)).status).toBe(400);
    expect(r.sent).toEqual([]);
  });
});

/** What Solflare returns: Lighthouse appended as a read-only key, its wallet guard, and +20,000 compute units. */
function solflare(bytes: Uint8Array, tweak?: (data: Buffer) => void) {
  const m = getCompiledTransactionMessageDecoder().decode(bytes) as unknown as {
    staticAccounts: string[]; header: { numReadonlyNonSignerAccounts: number }; instructions: { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array }[] };
  const limit = Buffer.from(m.instructions[0]!.data!);
  limit.writeUInt32LE(limit.readUInt32LE(1) + 20_000, 1);
  const floor = Buffer.alloc(8);
  floor.writeBigUInt64LE(1_000_000n);
  const guard = Buffer.concat([Buffer.from('06050300', 'hex'), floor, Buffer.from('0403000001000000000000000000', 'hex')]);
  tweak?.(guard);
  const staticAccounts = [...m.staticAccounts, 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95'];
  const next = { ...m, staticAccounts, header: { ...m.header, numReadonlyNonSignerAccounts: m.header.numReadonlyNonSignerAccounts + 1 },
    instructions: [{ ...m.instructions[0]!, data: limit }, ...m.instructions.slice(1), { programAddressIndex: staticAccounts.length - 1, accountIndices: [0], data: guard }] };
  return Uint8Array.from(getCompiledTransactionMessageEncoder().encode(next as never));
}
function planeWithSubmit(owner: string, answer: (wire: string) => Response) {
  const submitted: string[] = [];
  const f = vi.fn(async (url: URL | string, init?: RequestInit) => {
    expect(new Headers(init?.headers).get('cookie')).toBe('__Host-4lpha-session=s1');
    if (String(url).endsWith('/v1/auth/session')) return new Response(JSON.stringify({ data: { owner } }), { status: 200 });
    expect(String(url)).toBe('http://plane/v1/operations/op_0b6d6f43-8c6f-4c3e-9d0b-6a1c2f3e4d5a/submit');
    expect(new Headers(init?.headers).get('origin')).toBe(ORIGIN);
    const wire = JSON.parse(String(init?.body)).wire as string;
    submitted.push(wire);
    return answer(wire);
  }) as unknown as typeof fetch;
  return { f, submitted };
}

describe("Solflare's checked change (ruling 12)", () => {
  const OP = 'op_0b6d6f43-8c6f-4c3e-9d0b-6a1c2f3e4d5a';
  it('checks it independently, sends nothing itself and hands it to the plane to bind and relay once', async () => {
    const c = await deployCase();
    const changed = solflare(c.bytes);
    const sig = await c.sign(changed);
    const wire = signedWire(changed, { [c.owner]: sig });
    const signature = getBase58Decoder().decode(sig);
    const p = planeWithSubmit(c.owner, () => new Response(JSON.stringify({ data: { signature, operation: {} } }), { status: 200 }));
    const r = rpc();
    const res = await agentRoute(request('send', { ...c.intent, operationId: OP, reviewedMessageBase64: Buffer.from(c.bytes).toString('base64'), signedWire: wire }), 'send',
      { rpcUrl: 'https://rpc', planeUrl: 'http://plane', fetch: p.f, rpc: r });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ signature, submitted: true });
    expect(p.submitted).toEqual([wire]);
    expect(r.sent).toEqual([]);
  });

  it('refuses any other change, a failed simulation or a plane refusal with a code the flow clears on', async () => {
    const c = await deployCase();
    const reviewed = Buffer.from(c.bytes).toString('base64');
    const cases = [
      { bytes: solflare(c.bytes, (g) => { g[0] = 7; }), rpc: rpc(), plane: 200 },
      { bytes: solflare(c.bytes), rpc: rpc({ simulate: async () => ({ err: { InstructionError: [4, 'Custom'] }, unitsConsumed: null }) }), plane: 200 },
      { bytes: solflare(c.bytes), rpc: rpc(), plane: 400 },
    ];
    for (const k of cases) {
      const sig = await c.sign(k.bytes);
      const p = planeWithSubmit(c.owner, () => new Response(JSON.stringify(k.plane === 200 ? { data: { signature: getBase58Decoder().decode(sig) } } :
        { error: { code: 'validation_failed', message: 'This server does not accept a wallet-changed transaction. Nothing was sent.' } }), { status: k.plane }));
      const res = await agentRoute(request('send', { ...c.intent, operationId: OP, reviewedMessageBase64: reviewed, signedWire: signedWire(k.bytes, { [c.owner]: sig }) }), 'send',
        { rpcUrl: 'https://rpc', planeUrl: 'http://plane', fetch: p.f, rpc: k.rpc });
      const body = await res.json();
      expect([res.status, body.error.code]).toEqual([400, 'wallet_change_refused']);
      expect(k.rpc.sent).toEqual([]);
      if (k.plane === 200) expect(p.submitted).toEqual([]);
    }
  });
});

/** What Phantom returns: Lighthouse added, an assertion before the action and a lamport floor after, compute budget untouched. */
function phantom(bytes: Uint8Array, first = 6) {
  const m = getCompiledTransactionMessageDecoder().decode(bytes) as unknown as {
    staticAccounts: string[]; header: { numReadonlyNonSignerAccounts: number }; instructions: { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array }[] };
  const floor = Buffer.alloc(8);
  floor.writeBigUInt64LE(1_000_000n);
  const guard = (d: number) => ({ programAddressIndex: m.staticAccounts.length, accountIndices: [0],
    data: Buffer.concat([Buffer.of(d), Buffer.from('040300', 'hex'), floor, Buffer.from('0403000001000000000000000000', 'hex')]) });
  const next = { ...m, staticAccounts: [...m.staticAccounts, 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95'],
    header: { ...m.header, numReadonlyNonSignerAccounts: m.header.numReadonlyNonSignerAccounts + 1 },
    instructions: [...m.instructions.slice(0, 2), guard(first), ...m.instructions.slice(2), guard(6)] };
  return Uint8Array.from(getCompiledTransactionMessageEncoder().encode(next as never));
}

describe("Phantom's guard change (docs/specs/phantom-wallet-guards.md)", () => {
  const OP = 'op_0b6d6f43-8c6f-4c3e-9d0b-6a1c2f3e4d5a';
  it('is checked the same way and handed to the plane once; a Lighthouse memory write is refused', async () => {
    const c = await deployCase();
    const reviewed = Buffer.from(c.bytes).toString('base64');
    const run = async (changed: Uint8Array) => {
      const sig = await c.sign(changed);
      const wire = signedWire(changed, { [c.owner]: sig });
      const signature = getBase58Decoder().decode(sig);
      const p = planeWithSubmit(c.owner, () => new Response(JSON.stringify({ data: { signature, operation: {} } }), { status: 200 }));
      const r = rpc();
      const res = await agentRoute(request('send', { ...c.intent, operationId: OP, reviewedMessageBase64: reviewed, signedWire: wire }), 'send',
        { rpcUrl: 'https://rpc', planeUrl: 'http://plane', fetch: p.f, rpc: r });
      return { res, p, r, wire, signature };
    };
    const ok = await run(phantom(c.bytes));
    expect(ok.res.status).toBe(200);
    expect((await ok.res.json()).data).toEqual({ signature: ok.signature, submitted: true });
    expect(ok.p.submitted).toEqual([ok.wire]);
    expect(ok.r.sent).toEqual([]);
    for (const discriminator of [0, 1]) {
      const no = await run(phantom(c.bytes, discriminator));
      const body = await no.res.json();
      expect([no.res.status, body.error.code]).toEqual([400, 'wallet_change_refused']);
      expect(body.error.message).toBe('Your wallet changed this transaction in a way 4lpha does not accept. Nothing was sent.');
      expect(no.p.submitted).toEqual([]);
      expect(no.r.sent).toEqual([]);
    }
  });
});
