// The executor smoke's logic (scripts/lib/executor-smoke.ts), offline: the real executor, signer and inspector on
// the recorded Phoenix snapshot, a fake chain, a fake trader account, a fake Privy in live modes. Nothing here can
// reach a network or hold value.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  acquireJournalLock,
  assembleRuntime,
  decodeStopAt,
  journalFileOpenAttempts,
  openFileJournal,
  parseSmokeArgs,
  readLiveSecrets,
  readSmokeSettings,
  runCleanup,
  runDry,
  runLive,
  runReconcile,
  type RuntimeParts,
  SMOKE_AGENT_ID,
  SmokeRefusal,
  type SmokeMode,
} from '../scripts/lib/executor-smoke.ts';
import { loadFeePayer, type FeePayer } from '../src/signer/privy/fee-payer.ts';
import { type AttemptStatus, createMemoryExecutionStore, type ExecutionStore, OPEN_STATUSES, type TxAttempt } from '../src/store/execution.ts';
import { type AgentMarket, createAgentBuilders } from '../src/venue/phoenix/agent-builders.ts';
import type { ChainTraderState } from '../src/venue/phoenix/chain-trader.ts';
import { type FakeChain, fakeChain, type FakePrivy, fakePrivy, installPhoenixReplay, newKey, phoenixClient, type TestKey } from './helpers/agent.ts';
import type { ReplayHandle } from './helpers/replay.ts';

const CFG = { policyId: 'policy-p', ownerQuorumId: 'quorum-q', signerQuorumId: 'quorum-s' };
const WALLET_SHAPE = { id: 'wallet-1', chainType: 'solana', ownerId: 'quorum-q', policyIds: ['policy-p'], additionalSigners: [{ signerId: 'quorum-s', overridePolicyIds: ['policy-p'] }] };

type MutableState = { -readonly [K in keyof ChainTraderState]: ChainTraderState[K] } & {
  positions: Map<number, bigint>;
  spotCollateral: Map<number, bigint>;
  occupiedConditionalOrderIndices: number[];
  stops: Map<number, number>;
};

const t0 = new Date().toISOString();
const attempt = (key: string, status: AttemptStatus, signature: string | null = null): TxAttempt => ({
  attemptKey: key, agentId: SMOKE_AGENT_ID, purpose: 'entry_order', intentId: `i-${key}`, step: 'open_short', blockhash: 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi',
  lastValidBlockHeight: '2000', feeBoundLamports: '5000', signature, status, slot: null, error: null, createdAt: t0, updatedAt: t0,
});

describe('executor smoke', () => {
  let replay: ReplayHandle;
  let owner: TestKey;
  let walletKey: TestKey;
  let feeKey: TestKey;
  let feePayer: FeePayer;
  let sol: AgentMarket;
  const client = phoenixClient();
  let tmp: string;

  before(async () => {
    replay = installPhoenixReplay();
    [owner, walletKey, feeKey] = await Promise.all([newKey(), newKey(), newKey()]);
    feePayer = await loadFeePayer(feeKey.secretJson);
    sol = await createAgentBuilders(client).market('SOL');
    tmp = mkdtempSync(join(tmpdir(), 'smoke-test-'));
  });
  after(() => {
    replay.restore();
    rmSync(tmp, { recursive: true, force: true });
  });

  interface Harness {
    rt: Awaited<ReturnType<typeof assembleRuntime>>;
    chain: FakeChain;
    state: MutableState;
    privy: FakePrivy;
    logs: string[];
    saved: boolean[];
    journal: ExecutionStore;
    /** Test switches for the probe and the fixture write. */
    hooks: { probeThrows: boolean; triggerTicksOffset: bigint; saveThrows: boolean; orderActive: boolean };
  }

  async function harness(mode: SmokeMode, o: { state?: Partial<MutableState>; lamports?: bigint; killSwitch?: boolean; journal?: ExecutionStore } = {}): Promise<Harness> {
    const chain = fakeChain();
    const state: MutableState = {
      exists: true, traderAddress: 'trader', conditionalOrdersAddress: 'conditional', conditionalOrdersExists: true,
      authority: owner.address, positionAuthority: walletKey.address, positions: new Map(), spotCollateral: new Map(),
      occupiedConditionalOrderIndices: [], stops: new Map(), ...o.state,
    };
    const copy = (): ChainTraderState => ({
      ...state, positions: new Map(state.positions), spotCollateral: new Map(state.spotCollateral),
      occupiedConditionalOrderIndices: [...state.occupiedConditionalOrderIndices], stops: new Map(state.stops),
    });
    const privy = fakePrivy(walletKey, WALLET_SHAPE);
    const journal = o.journal ?? createMemoryExecutionStore();
    const logs: string[] = [];
    const saved: boolean[] = [];
    const live = mode === 'live' || mode === 'cleanup-live';
    const hooks = { probeThrows: false, triggerTicksOffset: 0n, saveThrows: false, orderActive: true };
    let rt: Awaited<ReturnType<typeof assembleRuntime>> | null = null;
    const parts: RuntimeParts = {
      mode, owner: owner.address, walletAddress: walletKey.address, walletId: 'wallet-1', feePayerAddress: feePayer.address,
      client, chain, traders: { read: async () => copy() },
      probe: async (minContextSlot) => {
        if (hooks.probeThrows) throw new Error('rpc down at https://rpc.example.test/?api-key=secret');
        const st = copy();
        const only = st.occupiedConditionalOrderIndices.length === 1 ? st.occupiedConditionalOrderIndices[0] : undefined;
        // What the chain would hold for the stop this run sent (mark 100, trigger +25 %), unless a test shifts it.
        const sent = rt!.stopTicks(125_000_000n);
        const decodedStop = only === undefined ? null : {
          index: only, orderActive: hooks.orderActive, assetId: st.stops.get(only) ?? -1, usePercent: true, percent: 100, greaterActive: true,
          tradeSide: 0, triggerTicks: sent.triggerTicks + hooks.triggerTicksOffset, executionTicks: sent.executionTicks, lessActive: false,
        };
        return { state: st, accounts: {}, minContextSlot, decodedStop };
      },
      marks: { read: async () => ({ markPrice: '100', oraclePrice: '100.1', asOf: new Date().toISOString() }) },
      feePayerLamports: async () => o.lamports ?? 50_000_000n,
      journal,
      liveJournalOpen: () => journal.listAttempts({ agentId: SMOKE_AGENT_ID, statuses: OPEN_STATUSES }),
      killSwitch: o.killSwitch ?? false,
      computeUnitPrice: 100_000n,
      signing: live ? { privy, feePayer, config: CFG } : null,
      log: (l) => logs.push(l),
      saveProbe: (_p, passed) => {
        if (hooks.saveThrows) throw new Error('disk full');
        saved.push(passed);
      },
      wait: { pollMs: 1, timeoutMs: 15, sleep: async () => {} },
    };
    rt = await assembleRuntime(parts);
    return { rt, chain, state, privy, logs, saved, journal, hooks };
  }

  /** Each send confirms and applies the next change to the fake account. */
  function scriptSends(h: Harness, changes: (() => void)[]): void {
    let n = 0;
    h.chain.onSend = (sig) => {
      h.chain.statuses.set(sig, { slot: 1_000n + BigInt(n), confirmationStatus: 'confirmed', failed: false });
      changes[n++]?.();
    };
  }

  describe('options and settings', () => {
    it('parses the modes and refuses unknown or conflicting options', () => {
      assert.equal(parseSmokeArgs([]).mode, 'dry');
      assert.equal(parseSmokeArgs(['--live']).mode, 'live');
      assert.equal(parseSmokeArgs(['--cleanup']).mode, 'cleanup-dry');
      assert.equal(parseSmokeArgs(['--cleanup', '--live']).mode, 'cleanup-live');
      assert.equal(parseSmokeArgs(['--reconcile']).mode, 'reconcile');
      assert.equal(parseSmokeArgs(['--env-file=D:/x/.env']).envFile, 'D:/x/.env');
      assert.equal(parseSmokeArgs(['--cu-price=200000']).cuPrice, 200_000n);
      assert.throws(() => parseSmokeArgs(['--lots=5']), SmokeRefusal);
      assert.throws(() => parseSmokeArgs(['--usdc=10']), SmokeRefusal);
      assert.throws(() => parseSmokeArgs(['live']), SmokeRefusal);
      assert.throws(() => parseSmokeArgs(['--reconcile', '--live']), SmokeRefusal);
      assert.throws(() => parseSmokeArgs(['--cu-price=500001']), SmokeRefusal);
      assert.throws(() => parseSmokeArgs(['--cu-price=1.5']), SmokeRefusal);
      assert.throws(() => parseSmokeArgs(['--env-file=']), SmokeRefusal);
    });

    it('reads the settings, pins live modes to a custom RPC and the official API, and uses the plane kill switch rule', () => {
      const env = { GATE_OWNER_ADDRESS: owner.address, GATE_PRIVY_WALLET_ADDRESS: walletKey.address, GATE_FEE_PAYER_ADDRESS: feeKey.address };
      const dry = readSmokeSettings(env, 'dry');
      assert.equal(dry.rpcLabel, 'public mainnet RPC');
      assert.equal(dry.killSwitch, false);
      assert.equal(readSmokeSettings({ ...env, KILL_SWITCH: 'yes' }, 'dry').killSwitch, true);
      assert.equal(readSmokeSettings({ ...env, KILL_SWITCH: '0' }, 'dry').killSwitch, false);
      assert.throws(() => readSmokeSettings({ ...env, GATE_OWNER_ADDRESS: '' }, 'dry'), /GATE_OWNER_ADDRESS is not set/);
      assert.throws(() => readSmokeSettings({ ...env, GATE_PRIVY_WALLET_ADDRESS: 'nope' }, 'dry'), /not a valid Solana address/);
      assert.throws(() => readSmokeSettings({ ...env, GATE_PRIVY_WALLET_ADDRESS: owner.address }, 'dry'), /must differ/);
      assert.throws(() => readSmokeSettings({ ...env, GATE_FEE_PAYER_ADDRESS: '' }, 'dry'), /GATE_FEE_PAYER_ADDRESS/);
      assert.throws(() => readSmokeSettings(env, 'reconcile'), /GATE_PRIVY_WALLET_ID/);
      assert.equal(readSmokeSettings(env, 'dry').walletId, null);
      const liveEnv = { ...env, GATE_PRIVY_WALLET_ID: 'w1', SOLANA_RPC_URL: 'https://rpc.example.test/?api-key=secret' };
      assert.throws(() => readSmokeSettings({ ...env, GATE_PRIVY_WALLET_ID: 'w1' }, 'live'), /SOLANA_RPC_URL or GATE_RPC_URL/);
      assert.throws(() => readSmokeSettings({ ...liveEnv, GATE_PRIVY_WALLET_ID: '' }, 'live'), /GATE_PRIVY_WALLET_ID/);
      assert.throws(() => readSmokeSettings({ ...liveEnv, PHOENIX_API_URL: 'https://evil.example.test' }, 'live'), /live modes use only/);
      const live = readSmokeSettings(liveEnv, 'live');
      assert.equal(live.rpcLabel, 'custom RPC (not printed)');
      assert.equal(readSmokeSettings({ ...liveEnv, GATE_FEE_PAYER_ADDRESS: '' }, 'live').feePayerAddress, null);
    });

    it('reads the live secrets without ever echoing a value, and finds the key file only next to the env file', () => {
      const privy = { PRIVY_APP_ID: 'app', PRIVY_APP_SECRET: 'app-secret-value', PRIVY_AUTHORIZATION_KEY: 'auth-key-value', PRIVY_POLICY_ID: 'p', PRIVY_OWNER_QUORUM_ID: 'q', PRIVY_SIGNER_QUORUM_ID: 's' };
      const noFile = () => { throw new Error('ENOENT secret-path-should-not-leak'); };
      try {
        readLiveSecrets({ ...privy, PRIVY_APP_SECRET: '' }, null, noFile);
        assert.fail('expected a refusal');
      } catch (err) {
        assert.ok(err instanceof SmokeRefusal);
        assert.match(err.message, /PRIVY_APP_SECRET/);
        assert.doesNotMatch(err.message, /auth-key-value/);
      }
      assert.throws(() => readLiveSecrets({ ...privy, PRIVY_SIGNER_QUORUM_ID: 'q' }, null, noFile), /must differ/);
      assert.equal(readLiveSecrets({ ...privy, FEE_PAYER_SECRET: feeKey.secretJson }, null, noFile).feePayerSource, 'FEE_PAYER_SECRET');
      assert.throws(() => readLiveSecrets(privy, null, noFile), /pass --env-file/);
      assert.throws(() => readLiveSecrets({ ...privy, GATE_FEE_PAYER_KEYPAIR: 'keys/fp.json' }, null, noFile), /pass --env-file/);
      const read: string[] = [];
      const reader = (p: string) => { read.push(p); return feeKey.secretJson; };
      readLiveSecrets(privy, join('D:', 'repo'), reader);
      readLiveSecrets({ ...privy, GATE_FEE_PAYER_KEYPAIR: 'keys/fp.json' }, join('D:', 'repo'), reader);
      assert.deepEqual(read, [join('D:', 'repo', '.gates', 'fee-payer.local.json'), join('D:', 'repo', 'keys', 'fp.json')]);
      try {
        readLiveSecrets(privy, join('D:', 'repo'), noFile);
        assert.fail('expected a refusal');
      } catch (err) {
        assert.ok(err instanceof SmokeRefusal);
        assert.doesNotMatch(err.message, /secret-path-should-not-leak/);
      }
    });
  });

  describe('file journal', () => {
    it('writes every change to disk before returning, so the signature is on disk before the send', async () => {
      const path = join(tmp, 'j1', 'journal.json');
      const j = await openFileJournal(path);
      await j.insertAgentWallet({ owner: owner.address, walletId: 'wallet-1', address: walletKey.address });
      await j.insertAttempt(attempt('k1', 'prepared'));
      assert.equal(JSON.parse(readFileSync(path, 'utf8')).attempts[0].status, 'prepared');
      await j.updateAttempt('k1', 'prepared', { status: 'sending', signature: 'SIG1' });
      const onDisk = JSON.parse(readFileSync(path, 'utf8'));
      assert.equal(onDisk.attempts[0].status, 'sending');
      assert.equal(onDisk.attempts[0].signature, 'SIG1');
      assert.equal(journalFileOpenAttempts(path).length, 1);
      const again = await openFileJournal(path);
      assert.equal((await again.getAttempt('k1'))?.signature, 'SIG1');
      assert.equal((await again.getAgentWallet(owner.address))?.walletId, 'wallet-1');
    });

    it('refuses a corrupt journal instead of starting empty', async () => {
      const path = join(tmp, 'corrupt.json');
      writeFileSync(path, '{"version":1,"wallets":[],"attempts":[{"status":"weird"}]}');
      await assert.rejects(openFileJournal(path), SmokeRefusal);
      writeFileSync(path, 'not json');
      await assert.rejects(openFileJournal(path), SmokeRefusal);
      assert.throws(() => journalFileOpenAttempts(path), SmokeRefusal);
    });
  });

  describe('journal lock and stop decode', () => {
    it('lets one process hold the journal at a time', () => {
      const path = join(tmp, 'j3', 'journal.json');
      const release = acquireJournalLock(path);
      assert.throws(() => acquireJournalLock(path), /another smoke run holds the journal/);
      release();
      acquireJournalLock(path)();
    });

    it('decodes a conditional order straight from real account bytes', () => {
      const fix = JSON.parse(readFileSync(new URL('./fixtures/phoenix/chain-trader.json', import.meta.url), 'utf8')) as { conditionalOrdersAddress: string; accounts: Record<string, string> };
      const bytes = fix.accounts[fix.conditionalOrdersAddress] as string;
      const d = decodeStopAt(bytes, 1);
      assert.ok(d, 'index 1 (where G3 placed its stop) decodes');
      assert.equal(typeof d.triggerTicks, 'bigint');
      assert.equal(decodeStopAt(bytes, 100_000), null);
    });
  });

  describe('dry run', () => {
    it('loads keys in live modes only', async () => {
      const h = await harness('dry');
      await assert.rejects(assembleRuntime({ ...h.rt.parts, signing: { privy: h.privy, feePayer, config: CFG } }), /live modes only/);
      await assert.rejects(assembleRuntime({ ...h.rt.parts, mode: 'live' }), /live modes only/);
    });

    it('before delegation: all three steps pass the real signer and inspector against a virtual state; nothing reaches Privy or the chain', async () => {
      const h = await harness('dry', { state: { positionAuthority: owner.address } });
      const r = await runDry(h.rt);
      assert.equal(r.ready, false);
      assert.equal(r.checks.find((c) => c.name === 'delegated to the Privy wallet')?.ok, false);
      assert.deepEqual(r.steps.map((s) => [s.step, s.virtual, s.shapePassed]), [
        ['open_short', true, true], ['close_position', true, true], ['cancel_stops', true, true],
      ]);
      assert.equal(h.chain.sent.length, 0);
      assert.equal(h.privy.signCalls.length, 0, 'the fake Privy is never wired in a dry run');
      assert.ok(h.logs.some((l) => l.includes(`--agent=${walletKey.address}`)), 'prints the G2 command');
    });

    it('when delegated and flat: open_short runs against the real state (meaningful simulation)', async () => {
      const h = await harness('dry');
      const r = await runDry(h.rt);
      assert.equal(r.ready, true);
      assert.ok(h.logs.some((l) => l.startsWith('Ready.')));
      assert.deepEqual(r.steps.map((s) => s.virtual), [false, true, true]);
      assert.ok(r.steps.every((s) => s.shapePassed));
      assert.equal(h.chain.sent.length, 0);
    });

    it('reports a real simulation failure when the state is real', async () => {
      const h = await harness('dry');
      h.chain.simulateResult = { ok: false, unitsConsumed: null };
      const r = await runDry(h.rt);
      assert.equal(r.steps[0]?.virtual, false);
      assert.equal(r.steps[0]?.shapePassed, false);
      assert.equal(r.steps[0]?.outcome.status, 'simulation_failed');
      assert.equal(r.steps[1]?.shapePassed, true, 'a virtual step still checks its shape');
      assert.equal(r.ready, false, 'no go signal when the real simulation failed');
      assert.ok(h.logs.some((l) => l.startsWith('Not ready')));
    });
  });

  describe('live run', () => {
    const cases: [string, Parameters<typeof harness>[1]][] = [
      ['not delegated', { state: { positionAuthority: 'So11111111111111111111111111111111111111112' } }],
      ['a position in another market', { state: { positions: new Map([[99, 5n]]) } }],
      ['an occupied conditional order', { state: { occupiedConditionalOrderIndices: [3], stops: new Map([[3, 99]]) } }],
      ['spot collateral held', { state: { spotCollateral: new Map([[1, 10n]]) } }],
      ['fee payer short of SOL', { lamports: 9_999_999n }],
      ['kill switch engaged', { killSwitch: true }],
      ['no trader account', { state: { exists: false } }],
    ];
    for (const [name, o] of cases) {
      it(`preflight refuses (${name}) and sends nothing`, async () => {
        const h = await harness('live', o);
        const r = await runLive(h.rt);
        assert.equal(r.ok, false);
        assert.equal(r.stoppedAt, 'preflight');
        assert.equal(h.chain.sent.length, 0);
        assert.equal(h.privy.signCalls.length, 0);
        assert.equal((await h.journal.listAttempts({ statuses: OPEN_STATUSES })).length, 0);
      });
    }

    it('preflight refuses while the journal holds an open attempt', async () => {
      const journal = createMemoryExecutionStore();
      await journal.insertAttempt(attempt('old', 'sending', 'OLDSIG'));
      const h = await harness('live', { journal });
      const r = await runLive(h.rt);
      assert.equal(r.stoppedAt, 'preflight');
      assert.equal(r.checks.find((c) => c.name === 'journal has no open attempt')?.ok, false);
      assert.equal(h.chain.sent.length, 0);
    });

    it('opens one lot with its stop, proves the stop maps to SOL, flattens and ends clean', async () => {
      const h = await harness('live');
      scriptSends(h, [
        () => { h.state.positions.set(sol.assetId, -1n); h.state.occupiedConditionalOrderIndices.push(1); h.state.stops.set(1, sol.assetId); },
        () => { h.state.positions.delete(sol.assetId); },
        () => { h.state.occupiedConditionalOrderIndices = []; h.state.stops.clear(); },
      ]);
      const r = await runLive(h.rt);
      assert.equal(r.ok, true, r.guidance);
      assert.equal(r.probe?.passed, true);
      assert.deepEqual(h.saved, [true]);
      assert.equal(h.chain.sent.length, 3);
      assert.equal(h.privy.signCalls.length, 3);
      assert.deepEqual(r.final?.indices, []);
      const done = await h.journal.listAttempts({ agentId: SMOKE_AGENT_ID, statuses: ['confirmed'] });
      assert.deepEqual(done.map((a) => a.step), ['open_short', 'close_position', 'cancel_stops']);
      assert.ok(h.logs.some((l) => l.includes('sending once')));
    });

    it('halts before flatten when the new stop maps to another market', async () => {
      const h = await harness('live');
      scriptSends(h, [() => { h.state.positions.set(sol.assetId, -1n); h.state.occupiedConditionalOrderIndices.push(1); h.state.stops.set(1, sol.assetId + 1); }]);
      const r = await runLive(h.rt);
      assert.equal(r.stoppedAt, 'probe');
      assert.equal(r.probe?.passed, false);
      assert.deepEqual(h.saved, [false]);
      assert.equal(h.chain.sent.length, 1, 'no close is sent');
    });

    it('stops after an open that has not settled and points to --reconcile', async () => {
      const h = await harness('live');
      h.chain.onSend = () => {}; // the chain never reports it
      const r = await runLive(h.rt);
      assert.equal(r.stoppedAt, 'open_short');
      assert.equal(r.open?.status, 'reconcile_pending');
      assert.match(r.guidance, /--reconcile/);
      assert.equal(h.chain.sent.length, 1);
    });

    const openWithStop = (h: Harness, assetId = sol.assetId) => () => {
      h.state.positions.set(sol.assetId, -1n);
      h.state.occupiedConditionalOrderIndices.push(1);
      h.state.stops.set(1, assetId);
    };

    it('halts before flatten when the decoded stop does not carry the trigger this run sent (SOL is asset 0)', async () => {
      const h = await harness('live');
      h.hooks.triggerTicksOffset = 1n;
      scriptSends(h, [openWithStop(h)]);
      const r = await runLive(h.rt);
      assert.equal(r.stoppedAt, 'probe');
      assert.equal(r.probe?.mappedAsset, sol.assetId, 'the reader alone would have passed');
      assert.equal(r.probe?.passed, false);
      assert.equal(h.chain.sent.length, 1);
    });

    it('halts before flatten when the decoded order is not active (a cancelled slot keeps its contents)', async () => {
      const h = await harness('live');
      h.hooks.orderActive = false;
      scriptSends(h, [openWithStop(h)]);
      const r = await runLive(h.rt);
      assert.equal(r.stoppedAt, 'probe');
      assert.equal(h.chain.sent.length, 1);
    });

    it('halts before flatten when the probe read fails, and never prints the RPC URL', async () => {
      const h = await harness('live');
      h.hooks.probeThrows = true;
      scriptSends(h, [openWithStop(h)]);
      const r = await runLive(h.rt);
      assert.equal(r.stoppedAt, 'probe');
      assert.equal(h.chain.sent.length, 1);
      assert.ok(!h.logs.join('\n').includes('api-key'));
    });

    it('goes on when the probe bytes cannot be written', async () => {
      const h = await harness('live');
      h.hooks.saveThrows = true;
      scriptSends(h, [openWithStop(h), () => { h.state.positions.delete(sol.assetId); }, () => { h.state.occupiedConditionalOrderIndices = []; h.state.stops.clear(); }]);
      const r = await runLive(h.rt);
      assert.equal(r.ok, true, r.guidance);
      assert.ok(h.logs.some((l) => l.includes('could not write the probe bytes')));
    });

    it('stops after an open that failed on chain, and after a Privy policy refusal (nothing sent)', async () => {
      const a = await harness('live');
      a.chain.onSend = (sig) => a.chain.statuses.set(sig, { slot: 1_000n, confirmationStatus: 'confirmed', failed: true });
      const ra = await runLive(a.rt);
      assert.equal(ra.stoppedAt, 'open_short');
      assert.equal(ra.open?.status, 'failed_on_chain');
      assert.equal(a.chain.sent.length, 1);
      const b = await harness('live');
      b.privy.mode = 'policy';
      const rb = await runLive(b.rt);
      assert.equal(rb.stoppedAt, 'open_short');
      assert.deepEqual(rb.open, { status: 'refused', reason: 'sign_policy_rejected' });
      assert.equal(b.chain.sent.length, 0);
    });

    it('keeps the stop when the close has not settled: no cancel is sent', async () => {
      const h = await harness('live');
      let n = 0;
      h.chain.onSend = (sig) => {
        if (n++ === 0) {
          h.chain.statuses.set(sig, { slot: 1_000n, confirmationStatus: 'confirmed', failed: false });
          openWithStop(h)();
        } // the close is never reported
      };
      const r = await runLive(h.rt);
      assert.equal(r.stoppedAt, 'flatten');
      assert.equal(r.flatten?.stoppedAt, 'close_position');
      assert.equal(h.chain.sent.length, 2, 'open and close only');
    });

    it('sends nothing when the journal cannot write the signature before the send', async () => {
      const path = join(tmp, 'j4', 'journal.json');
      const file = await openFileJournal(path);
      const sabotaged: ExecutionStore = {
        ...file,
        async updateAttempt(key, expected, patch) {
          if (patch.status === 'sending') mkdirSync(`${path}.tmp`, { recursive: true }); // the next write fails
          return file.updateAttempt(key, expected, patch);
        },
      };
      const h = await harness('live', { journal: sabotaged });
      await assert.rejects(runLive(h.rt));
      assert.equal(h.chain.sent.length, 0);
      assert.equal(h.privy.signCalls.length, 1, 'signed, journal write failed, never sent');
      assert.equal(JSON.parse(readFileSync(path, 'utf8')).attempts[0].status, 'prepared', 'on disk it was never sent');
    });
  });

  describe('cleanup and reconcile', () => {
    it('cleanup closes the position and cancels the SOL stop through Privy', async () => {
      const h = await harness('cleanup-live', { state: { positions: new Map([[sol.assetId, -1n]]), occupiedConditionalOrderIndices: [1], stops: new Map([[1, sol.assetId]]) } });
      scriptSends(h, [
        () => { h.state.positions.delete(sol.assetId); },
        () => { h.state.occupiedConditionalOrderIndices = []; h.state.stops.clear(); },
      ]);
      const r = await runCleanup(h.rt);
      assert.equal(r.ok, true, r.guidance);
      assert.equal(h.chain.sent.length, 2);
    });

    it('cleanup refuses while the journal holds an open attempt, and when the account is not delegated', async () => {
      const journal = createMemoryExecutionStore();
      await journal.insertAttempt(attempt('old', 'unknown', 'OLDSIG'));
      const a = await harness('cleanup-live', { journal });
      assert.equal((await runCleanup(a.rt)).ok, false);
      assert.equal(a.chain.sent.length, 0);
      const b = await harness('cleanup-live', { state: { positionAuthority: owner.address } });
      const r = await runCleanup(b.rt);
      assert.equal(r.ok, false);
      assert.match(r.guidance, /not delegated/);
      assert.equal(b.chain.sent.length, 0);
    });

    it('cleanup keeps the stop when a confirmed close left the position open', async () => {
      const h = await harness('cleanup-live', { state: { positions: new Map([[sol.assetId, -1n]]), occupiedConditionalOrderIndices: [1], stops: new Map([[1, sol.assetId]]) } });
      scriptSends(h, [() => {}]); // confirmed, but nothing filled
      const r = await runCleanup(h.rt);
      assert.equal(r.ok, false);
      assert.equal(r.flatten?.stoppedAt, 'close_position');
      assert.equal(r.flatten?.open.stops, true);
      assert.equal(h.chain.sent.length, 1, 'no cancel sent');
    });

    it('cleanup refuses with spot collateral held, and a dry cleanup reports an open journal', async () => {
      const a = await harness('cleanup-live', { state: { positions: new Map([[sol.assetId, -1n]]), spotCollateral: new Map([[1, 5n]]) } });
      const ra = await runCleanup(a.rt);
      assert.equal(ra.ok, false);
      assert.match(ra.guidance, /unhedged/);
      assert.equal(a.chain.sent.length, 0);
      const journal = createMemoryExecutionStore();
      await journal.insertAttempt(attempt('old2', 'sending', 'OLDSIG2'));
      const b = await harness('cleanup-dry', { journal });
      const rb = await runCleanup(b.rt);
      assert.equal(rb.ok, false);
      assert.match(rb.guidance, /--reconcile/);
    });

    it('a dry cleanup stops every step before Privy', async () => {
      const h = await harness('cleanup-dry', { state: { positions: new Map([[sol.assetId, -1n]]), occupiedConditionalOrderIndices: [1], stops: new Map([[1, sol.assetId]]) } });
      const r = await runCleanup(h.rt);
      assert.equal(r.ok, true);
      assert.deepEqual(r.steps.map((s) => s.privyReached), [true, true]);
      assert.equal(h.chain.sent.length, 0);
    });

    it('reconcile settles an attempt the chain confirmed and sends nothing', async () => {
      const path = join(tmp, 'j2', 'journal.json');
      const journal = await openFileJournal(path);
      await journal.insertAttempt(attempt('k2', 'sending', 'SIG2'));
      const h = await harness('reconcile', { journal });
      h.chain.statuses.set('SIG2', { slot: 1_234n, confirmationStatus: 'confirmed', failed: false });
      const r = await runReconcile(h.rt);
      assert.equal(r.clear, true);
      assert.equal(r.attempts[0]?.status, 'confirmed');
      assert.equal(h.chain.sent.length, 0);
      assert.equal(journalFileOpenAttempts(path).length, 0, 'the settled status is on disk');
    });
  });
});
