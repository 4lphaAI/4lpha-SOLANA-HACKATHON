// HTTP plane config, the wallet provisioner and the owner-operation routes (docs/specs/deploy-builder.md v0.7 sections
// 1, 6 and 7), offline.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { getAddressDecoder } from '@solana/kit';
import { ConfigError, loadConfig, loadHttpConfig } from '../src/config/env.ts';
import { PrivyCallError, type PrivyWalletApi, type PrivyWalletInfo } from '../src/signer/privy/privy-client.ts';
import { createAgentWalletProvisioner, ProvisionRefusedError } from '../src/signer/privy/provision.ts';
import { createMemoryExecutionStore } from '../src/store/execution.ts';
import { Hono } from 'hono';
import { ownerOpsRoutes } from '../src/http/owner-ops.ts';
import { fail } from '../src/http/envelope.ts';
import { createMemoryStore } from '../src/store/memory.ts';
import type { OwnerOperations } from '../src/chain/deploy/types.ts';

const addr = () => String(getAddressDecoder().decode(randomBytes(32)));
const PROVISIONER = {
  PRIVY_APP_ID: 'app', PRIVY_APP_SECRET: 'secret-value-1', PRIVY_POLICY_ID: 'policy', PRIVY_OWNER_QUORUM_ID: 'quorum-q',
  PRIVY_SIGNER_QUORUM_ID: 'quorum-s', FEE_PAYER_ADDRESS: addr(),
};

describe('HTTP plane config', () => {
  it('starts with exactly the provisioner values, signer block null', () => {
    const c = loadHttpConfig({ ...PROVISIONER, OWNER_ACTIONS_ENABLED: '1' });
    assert.equal(c.signer, null);
    assert.equal(c.walletProvisioner?.privyPolicyId, 'policy');
    assert.equal(c.ownerActionsEnabled, true);
    assert.equal(loadHttpConfig({}).walletProvisioner, null);
    assert.equal(loadHttpConfig({ OWNER_ACTIONS_ENABLED: 'yes' }).ownerActionsEnabled, false);
  });

  it('refuses either signing secret whatever the deploy flag, naming it but never its value', () => {
    for (const name of ['PRIVY_AUTHORIZATION_KEY', 'FEE_PAYER_SECRET']) {
      assert.throws(() => loadHttpConfig({ ...PROVISIONER, [name]: 'secret-xyz' }),
        (e: unknown) => e instanceof ConfigError && e.message.includes(name) && !e.message.includes('secret-xyz'));
    }
  });

  it('refuses a partial provisioner set and equal quorums; the worker loader ignores the block', () => {
    assert.throws(() => loadHttpConfig({ ...PROVISIONER, FEE_PAYER_ADDRESS: '' }), ConfigError);
    assert.throws(() => loadHttpConfig({ ...PROVISIONER, PRIVY_SIGNER_QUORUM_ID: 'quorum-q' }), ConfigError);
    const worker = loadConfig({ PRIVY_APP_ID: 'app', PRIVY_APP_SECRET: 's', PRIVY_AUTHORIZATION_KEY: 'a', PRIVY_POLICY_ID: 'p',
      PRIVY_OWNER_QUORUM_ID: 'q', PRIVY_SIGNER_QUORUM_ID: 's2', FEE_PAYER_SECRET: 'f' });
    assert.equal(worker.walletProvisioner, null);
    assert.equal(worker.signer?.privyPolicyId, 'p');
  });
});

describe('wallet provisioner', () => {
  const policy = { policyId: 'policy', ownerQuorumId: 'quorum-q', signerQuorumId: 'quorum-s' };
  const good = (id: string, address: string): PrivyWalletInfo => ({ id, address, chainType: 'solana', ownerId: 'quorum-q', policyIds: ['policy'],
    additionalSigners: [{ signerId: 'quorum-s', overridePolicyIds: ['policy'] }] });
  function api(wallets: Map<string, PrivyWalletInfo>, create: () => PrivyWalletInfo): PrivyWalletApi {
    return {
      async createSolanaWallet() { const w = create(); wallets.set(w.id, w); return w; },
      async getWallet(id) { const w = wallets.get(id); if (!w) throw new PrivyCallError(404, false); return w; },
    };
  }

  it('creates a checked wallet once and re-verifies a stored mapping against Privy', async () => {
    const wallets = new Map<string, PrivyWalletInfo>();
    const executionStore = createMemoryExecutionStore();
    const agent = addr();
    const fee = addr();
    const p = createAgentWalletProvisioner({ ...policy, privy: api(wallets, () => good('w1', agent)), executionStore, feePayerAddress: fee });
    const owner = addr();
    assert.equal((await p.ensureAgentWallet(owner)).address, agent);
    assert.equal((await p.ensureAgentWallet(owner)).walletId, 'w1');
    wallets.set('w1', { ...good('w1', agent), policyIds: ['other-policy'] });
    await assert.rejects(p.ensureAgentWallet(owner), ProvisionRefusedError);
  });

  it('refuses a wallet equal to the owner or the fee payer, or with the wrong shape', async () => {
    const owner = addr();
    const fee = addr();
    for (const w of [good('w', owner), good('w', fee), { ...good('w', addr()), additionalSigners: [] }]) {
      const p = createAgentWalletProvisioner({ ...policy, privy: api(new Map(), () => w), executionStore: createMemoryExecutionStore(), feePayerAddress: fee });
      await assert.rejects(p.ensureAgentWallet(owner), ProvisionRefusedError);
    }
  });
});

describe('owner-operation routes', () => {
  const auth = { domain: 'app.example', secret: 'x'.repeat(32) };
  const ops: OwnerOperations = {
    async prepareDeploy() { throw new Error('not called'); }, async prepareWithdraw() { throw new Error('not called'); },
    async prepareRevoke() { throw new Error('not called'); }, async prepareSwap() { throw new Error('not called'); }, async confirm() { throw new Error('not called'); },
    async status() { throw new Error('not called'); }, async reconcileOnce() { return 0; }, async submit() { throw new Error('not called'); },
  };
  // Mounted like createApp does, with the same error handler, plus a public route registered after it.
  const mount = (o: OwnerOperations | null) => {
    const parent = new Hono();
    parent.onError((e, c) => { const f = fail(e); return c.json(f.body, f.status); });
    parent.route('/v1', ownerOpsRoutes({ auth, store: createMemoryStore(), ops: o, session: null, now: Date.now }));
    parent.get('/v1/health', (c) => c.json({ ok: true }));
    return parent;
  };
  const app = mount(ops);

  it('refuses a foreign Origin, a non-JSON body, a missing session, and is private no-store', async () => {
    const foreign = await app.request('/v1/deploy/prepare', { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(foreign.status, 401);
    const form = await app.request('/v1/deploy/prepare', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
    assert.equal(form.status, 400);
    const anon = await app.request('/v1/deploy/prepare', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(anon.status, 401);
    assert.equal(anon.headers.get('Cache-Control'), 'private, no-store');
    const health = await app.request('/v1/health');
    assert.equal(health.status, 200); // the owner-route guard does not leak onto other /v1 routes
  });

  it('answers 501 without its dependencies', async () => {
    const off = mount(null);
    const r = await off.request('/v1/agents/ag_1/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 501);
  });

  it('submit (ruling 12) needs the session and the dependencies like every owner route', async () => {
    const body = JSON.stringify({ wire: 'A'.repeat(120) });
    const anon = await app.request('/v1/operations/op_00000000-0000-4000-8000-000000000001/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    assert.equal(anon.status, 401);
    assert.equal(anon.headers.get('Cache-Control'), 'private, no-store');
    const off = await mount(null).request('/v1/operations/op_00000000-0000-4000-8000-000000000001/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    assert.equal(off.status, 501);
  });
});

describe('provisioner boundary guard', () => {
  it('HTTP and the deploy module import only provision.ts, privy-client types and wallet types from the signer', () => {
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
      .flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));
    for (const f of [...files('src/http'), ...files('src/chain/deploy')]) {
      const imports = [...readFileSync(f, 'utf8').matchAll(/from '([^']*signer\/privy\/[^']*)'/g)].map((m) => m[1]!);
      for (const i of imports) assert.match(i, /signer\/privy\/(provision|types|wallet-check)\.ts$/, `${f} imports ${i}`);
    }
    const provision = readFileSync('src/signer/privy/provision.ts', 'utf8');
    assert.doesNotMatch(provision, /signSolanaTransaction|createPrivyApi|signAgentTransaction|authorizationKey/);
  });
});
