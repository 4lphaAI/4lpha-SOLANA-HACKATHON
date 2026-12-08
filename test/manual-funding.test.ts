import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import pg from 'pg';
import {
  address,
  generateKeyPair,
  getAddressFromPublicKey,
  getTransactionDecoder,
  getBase64EncodedWireTransaction,
  getBase58Decoder,
  signBytes,
  signTransaction,
} from '@solana/kit';
import { checkedRegistration, checkOpeningCost } from '../src/venue/phoenix/registration.ts';
import { fundingAmount } from '../src/http/manual-funding.ts';
import { PLACEHOLDER_LIFETIME, compileV0Message, messageHashHex } from '../src/chain/transactions.ts';
import { sponsorRegistration, type RegistrationDeps } from '../src/services/sponsored-registration.ts';
import { registrationJournal, sponsorshipSchema, type RegistrationAttempt } from '../src/store/sponsorship.ts';
import { setupChallenges, setupChallengeSchema, type SetupChallenges } from '../src/store/setup-challenges.ts';
import { createMemoryOwnerOps } from '../src/store/owner-ops.ts';
import { createMemoryStore } from '../src/store/memory.ts';
import { createMemoryExecutionStore } from '../src/store/execution.ts';
import { createManualVenue } from '../src/venue/phoenix/manual.ts';
import { depositSolEstimate } from '../src/venue/phoenix/deposit-cost.ts';
import { BuildRefusal, simulationRefusal } from '../src/venue/phoenix/owner-ops/build.ts';
import { SYSTEM_PROGRAM, TOKEN_PROGRAM } from '../src/venue/phoenix/owner-ops/verify.ts';
import { FIXTURE_API_URL, installReplay } from './helpers/replay.ts';
import { manualRoutes } from '../src/http/manual-orders.ts';
import { fail } from '../src/http/envelope.ts';
import { loadConfig } from '../src/config/env.ts';
import type { AppDeps } from '../src/http/app.ts';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/phoenix/manual-registration.json', import.meta.url), 'utf8'),
) as {
  owner: string;
  payer: string;
  response: Parameters<typeof checkedRegistration>[3];
};
test('compares every registration instruction, account, signer, size and permission with the successful mainnet layout', async () => {
  const { owner, payer, response } = fixture;
  const check = (r: typeof response) => checkedRegistration(owner, payer, false, r, PLACEHOLDER_LIFETIME);
  assert.equal((await check(response)).size, 583);
  const wrong = () => structuredClone(response);
  const extra = wrong();
  extra.instructions.push(extra.instructions[1]!);
  const role = wrong();
  role.instructions[0]!.keys[4]!.isSigner = true;
  const permission = wrong();
  permission.instructions[1]!.keys[4]!.pubkey = owner;
  const flags = wrong();
  flags.instructions[1]!.data[12] = 255;
  const size = wrong();
  size.instructions[0]!.data[8] = 128;
  for (const r of [
    extra,
    role,
    permission,
    flags,
    size,
    { ...response, traderPda: owner },
    { ...response, txFeePayer: owner },
  ])
    await assert.rejects(check(r));
  const inactive = wrong();
  inactive.includeRegisterTrader = false;
  inactive.instructions.shift();
  await checkedRegistration(owner, payer, true, inactive, PLACEHOLDER_LIFETIME);
});
test('rejects malformed USDC and uses exact micro-units', () => {
  assert.equal(fundingAmount('2.100001'), 2100001n);
  for (const v of ['1.0000001', '0', '-1', '1e3', '1.', '18446744073709.551616', null, 1])
    assert.throws(() => fundingAmount(v));
});
test('deposit quote prices the first token account and the fee, and recognizes an existing or prefunded account', async () => {
  const rpc = 'https://rpc.invalid';
  let wallet = 890880, fee: number | null = 45000;
  const account = (owner: string, lamports: number, space = 0) => ({
    owner, lamports, executable: false, rentEpoch: 0, space, data: [Buffer.alloc(space).toString('base64'), 'base64'],
  });
  let ata: ReturnType<typeof account> | null = null;
  const context = { slot: 55 };
  const replay = installReplay((url, init) => {
    if (url.origin !== rpc) return;
    const { method, id, params } = JSON.parse(String(init?.body));
    let result;
    if (method === 'getMultipleAccounts') {
      assert.equal(params[0][0], fixture.owner);
      result = { context, value: [account(SYSTEM_PROGRAM, wallet), ata] };
    } else if (method === 'getLatestBlockhash') {
      result = { context, value: { blockhash: SYSTEM_PROGRAM, lastValidBlockHeight: 100 } };
    } else if (method === 'getFeeForMessage') {
      assert.equal(params[1].minContextSlot, context.slot);
      result = { context, value: fee };
    } else {
      assert.equal(method, 'getMinimumBalanceForRentExemption');
      assert.ok([0, 165].includes(params[0]));
      result = params[0] === 0 ? 650240 : 1488440;
    }
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  try {
    const venue = createManualVenue(rpc, FIXTURE_API_URL, fixture.payer);
    const quote = () => venue.depositCost(fixture.owner);
    assert.deepEqual(await quote(), {
      walletSol: '0.00089088', tokenAccountRentSol: '0.00148844', estimatedFeeSol: '0.000045',
      walletReserveSol: '0.00065024', suggestedTopUpSol: '0.0012928', insufficient: true,
    });
    wallet += 1300000;
    assert.equal((await quote()).suggestedTopUpSol, '0');
    ata = account(SYSTEM_PROGRAM, 250000);
    assert.equal((await quote()).tokenAccountRentSol, '0.00123844');
    ata = account(TOKEN_PROGRAM, 1488440, 165);
    wallet = 890880;
    const existing = await quote();
    assert.equal(existing.tokenAccountRentSol, '0');
    assert.equal(existing.insufficient, false);
    assert.equal(existing.suggestedTopUpSol, '0');
    fee = null;
    await assert.rejects(quote, /fee unavailable/);
  } finally {
    replay.restore();
  }
});
test('deposit preflight distinguishes SOL shortfalls from token errors and unknown failures', () => {
  const refusal = (logs: string[], feePayerShortfall = false) =>
    simulationRefusal({ ok: false, unitsConsumed: null, logs, feePayerShortfall }).reason;
  assert.equal(refusal(['Transfer: insufficient lamports 845880, need 1488440']), 'wallet_sol');
  assert.equal(refusal([], true), 'wallet_sol');
  assert.equal(refusal(['Program log: insufficient funds']), 'wallet_usdc');
  assert.equal(refusal([]), 'simulation_failed');
});
test('limits sponsor rent and fees even when the RPC excludes fees in simulation', () => {
  const cap = 10000000n,
    balance = 50000000n,
    fee = 10000n;
  for (const included of [0n, fee])
    checkOpeningCost(cap, balance, balance - (cap - fee) - included, fee, cap - fee);
  assert.throws(() => checkOpeningCost(cap, balance, balance - cap, fee, cap), /budget/);
  assert.throws(() => checkOpeningCost(cap, balance, balance - 1n, fee, 0n), /budget/);
  assert.throws(() => checkOpeningCost(cap, balance, balance, null, 0n), /budget/);
});
test('activated accounts skip sponsorship; pending attempts retain their signature across lost replies', async () => {
  let active = false,
    delegated = false,
    attempt: RegistrationAttempt | null = null,
    builds = 0,
    relays = 0;
  const d: RegistrationDeps = {
    payer: fixture.payer,
    limit: 5,
    account: async () => ({ registered: active, depositEnabled: active, delegated }),
    settle: async () => ({ status: 'pending' }),
    journal: {
      latest: async () => attempt,
      repeat: async () => true,
      reserve: async (_o, _p, _l, _s, build) => {
        attempt = await build();
        return attempt;
      },
    },
    build: async () => ({ wire: 'wire' + ++builds, signature: 'sig' + builds, lastHeight: '500' }),
    relay: async (_o, a) => {
      assert.deepEqual(a, attempt);
      relays++;
      throw Error('reply lost');
    },
  };
  assert.equal(await sponsorRegistration(fixture.owner, d), 'opening');
  assert.equal(await sponsorRegistration(fixture.owner, d), 'opening');
  assert.equal(builds, 1);
  assert.equal(relays, 2);
  for (const status of ['confirmed', 'unknown'] as const) {
    await sponsorRegistration(fixture.owner, { ...d, settle: async () => ({ status, slot: 2n }) });
    assert.equal(builds, 1);
    assert.equal(relays, 2);
  }
  await assert.rejects(
    sponsorRegistration(fixture.owner, { ...d, settle: async () => ({ status: 'failed_on_chain', slot: 2n }) }),
    /owner_sponsor_spent/,
  );
  active = true;
  assert.equal(await sponsorRegistration(fixture.owner, d), 'ready');
  assert.equal(builds, 1);
  delegated = true;
  await assert.rejects(sponsorRegistration(fixture.owner, d), /delegated/);
  active = false;
  delegated = false;
  await sponsorRegistration(fixture.owner, { ...d, settle: async () => ({ status: 'expired' }) });
  assert.equal(builds, 2);
});
test(
  'budget reservations serialize across database connections and survive reopening',
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 });
    const payer = randomUUID(),
      fresh = () => ({ wire: 'fixture', signature: randomUUID(), lastHeight: '2' });
    try {
      await pool.query(sponsorshipSchema);
      const journal = registrationJournal(pool),
        owners = Array.from({ length: 8 }, () => randomUUID());
      const results = await Promise.allSettled(
        owners.map((o) => journal.reserve(o, payer, 5, null, async () => fresh())),
      );
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 5);
      assert.equal(
        results.filter((r) => r.status === 'rejected' && String(r.reason).includes('sponsor_budget')).length,
        3,
      );
      const winner = owners[results.findIndex((r) => r.status === 'fulfilled')]!;
      assert.ok(await registrationJournal(pool).latest(winner));
      await assert.rejects(
        journal.reserve(winner, payer, 10, null, async () => fresh()),
        /pending/,
      );
    } finally {
      await pool.query('DELETE FROM manual_registrations WHERE payer=$1', [payer]);
      await pool.end();
    }
  },
);
test(
  'setup challenges survive process changes, are session-bound, expire and are consumed once',
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL }),
      wallet = randomUUID(),
      session = randomUUID(),
      now = Date.now();
    try {
      await pool.query(setupChallengeSchema);
      const first = await setupChallenges(pool).issue(wallet, session, now);
      const current = await setupChallenges(pool).issue(wallet, session, now);
      const use = (owner: string, s: string, c: typeof first, at = now) =>
        setupChallenges(pool).consume(owner, s, c.nonce, Date.parse(c.expiresAt), at);
      assert.equal(await use(wallet, session, first), false);
      assert.equal(await use(wallet, 'different', current), false);
      assert.equal(await use('different', session, current), false);
      assert.equal(
        (await Promise.all([use(wallet, session, current), use(wallet, session, current)])).filter(Boolean).length,
        1,
      );
      const expired = await setupChallenges(pool).issue(wallet, session, now);
      assert.equal(await use(wallet, session, expired, Date.parse(expired.expiresAt)), false);
    } finally {
      await pool.query('DELETE FROM manual_setup_challenges WHERE owner=$1', [wallet]);
      await pool.end();
    }
  },
);
test('authenticated funding routes cover signed setup without funds, inactive, active and delegated accounts, duplicate prepare and signed submission', async () => {
  const keys = await generateKeyPair(),
    owner = await getAddressFromPublicKey(keys.publicKey);
  const store = createMemoryStore(),
    ops = createMemoryOwnerOps(store, createMemoryExecutionStore()),
    now = Date.now(),
    token = 'c'.repeat(64);
  await store.createOwnerSession(
    'fixture',
    createHash('sha256').update(token).digest('hex'),
    owner,
    now + 600000,
    now,
  );
  let registered = false,
    active = false,
    delegated = false,
    balance = 25000000n,
    lowSol = false,
    opens = 0,
    sends = 0;
  const fake = createManualVenue('https://rpc.invalid', 'https://venue.invalid', fixture.payer);
  const msg = compileV0Message(
    owner,
    [
      {
        programAddress: address('ComputeBudget111111111111111111111111111111'),
        accounts: [],
        data: new Uint8Array([2, 1, 0, 0, 0]),
      },
    ],
    PLACEHOLDER_LIFETIME,
  );
  const d = {
    config: loadConfig({ SIWS_DOMAIN: 'test.example', SESSION_SECRET: 'f'.repeat(40) }),
    store,
    ownerOps: {},
    now: () => now,
    manual: {
      enabled: true,
      ops,
      setupChallenges: (() => {
        const issued = new Set<string>();
        return {
          async issue(o, s, t) {
            const nonce = randomBytes(16).toString('hex'),
              expires = t + 300000;
            issued.add([o, s, nonce, expires].join('/'));
            return { nonce, expiresAt: new Date(expires).toISOString() };
          },
          async consume(o, s, n, e, t) {
            return t < e && issued.delete([o, s, n, e].join('/'));
          },
        } satisfies SetupChallenges;
      })(),
      sponsor: {
        available: async () => true,
        open: async () => {
          opens++;
          return 'opening';
        },
      },
      venue: {
        ...fake,
        depositCost: async () => depositSolEstimate(lowSol ? 890880n : 10000000n, 1488440n, 45000n, 650240n),
        fundingState: async () => ({ registered, depositEnabled: active, delegated }),
        account: async () => ({ registered, depositEnabled: active, delegated }),
        rpc: {
          ...fake.rpc,
          lamports: async () => (balance === 0n ? 0n : 10000000n),
          tokenAccountBalance: async () => balance,
          signatures: async () => [{ signature: 'boundary', slot: 10n, failed: false }],
          blockHeight: async () => 11n,
        },
        buildDeposit: async (_owner: string, amount: bigint) => {
          if (lowSol) throw new BuildRefusal('wallet_sol');
          assert.equal(_owner, owner);
          assert.equal(amount, 2000000n);
          return { ...msg, messageHash: messageHashHex(msg.messageBytes), lastValidBlockHeight: 1000n };
        },
        broadcast: async () => {
          sends++;
          throw Error('reply lost');
        },
      },
    },
  };
  const app = new Hono();
  app.onError((e, c) => {
    const r = fail(e);
    return c.json(r.body, r.status);
  });
  app.route('/v1/manual', manualRoutes(d as unknown as AppDeps));
  const post = (p: string, body: unknown, auth = token) =>
    app.request('/v1/manual/' + p, {
      method: 'POST',
      headers: {
        cookie: '__Host-4lpha-session=' + auth,
        origin: 'https://test.example',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  const draft = { amount: '2', requestId: randomUUID() };
  assert.equal((await post('funding/open', draft, 'bad')).status, 401);
  assert.equal((await post('funding/prepare', draft)).status, 409);
  balance = 0n;
  assert.equal((await post('funding/open', draft)).status, 400);
  const challenge = async () => {
    const r = await post('funding/challenge', {});
    assert.equal(r.status, 200);
    const { data } = (await r.json()) as { data: { nonce: string; expiresAt: string; message: string } };
    assert.match(data.message, /Setup Phoenix Account/);
    assert.ok(data.message.includes(owner));
    const signature = getBase58Decoder().decode(await signBytes(keys.privateKey, Buffer.from(data.message)));
    return { nonce: data.nonce, expiresAt: data.expiresAt, signature };
  };
  const proof = await challenge();
  assert.equal(opens, 0);
  const wrongSign = getBase58Decoder().decode(await signBytes(keys.privateKey, Buffer.from('Sign in only')));
  assert.equal((await post('funding/open', { ...proof, signature: wrongSign })).status, 401);
  assert.equal((await post('funding/open', proof)).status, 200);
  assert.equal((await post('funding/open', proof)).status, 410);
  assert.equal(opens, 1);
  registered = true;
  assert.equal((await post('funding/open', await challenge())).status, 200);
  assert.equal(opens, 2);
  active = true;
  await post('funding/open', draft);
  assert.equal(opens, 2);
  assert.equal((await post('funding/prepare', draft)).status, 400);
  delegated = true;
  assert.equal((await post('funding/open', draft)).status, 409);
  assert.equal((await post('funding/prepare', draft)).status, 409);
  delegated = false;
  balance = 1n;
  assert.equal((await post('funding/prepare', draft)).status, 400);
  balance = 25000000n;
  d.manual.enabled = false;
  assert.equal((await post('funding/prepare', draft)).status, 403);
  d.manual.enabled = true;
  lowSol = true;
  const status = await app.request('/v1/manual/funding/status?solCost=1', {
    headers: { cookie: '__Host-4lpha-session=' + token },
  });
  const statusBody = await status.json() as { data: { solCost: { suggestedTopUpSol: string } } };
  assert.equal(statusBody.data.solCost.suggestedTopUpSol, '0.0012928');
  const refused = await post('funding/prepare', draft);
  assert.equal(refused.status, 400);
  const refusal = await refused.json() as { error: { message: string } };
  assert.match(refusal.error.message, /Add 0\.0012928 SOL/);
  assert.ok(!(await ops.getOperation('manual_' + draft.requestId)));
  assert.equal(sends, 0);
  lowSol = false;
  const res = await post('funding/prepare', draft);
  assert.equal(res.status, 200);
  type Data = {
    data: { operationId: string; owner: string; amountMicro: string; transactions: [{ base64: string }] };
  };
  const { data } = (await res.json()) as Data;
  assert.equal(data.owner, owner);
  assert.equal(data.amountMicro, '2000000');
  assert.deepEqual(((await (await post('funding/prepare', draft)).json()) as Data).data, data);
  assert.equal((await post('funding/prepare', { ...draft, requestId: randomUUID() })).status, 409);
  const signed = await signTransaction(
    [keys],
    getTransactionDecoder().decode(Buffer.from(data.transactions[0].base64, 'base64')),
  );
  const relay = { operationId: data.operationId, wire: getBase64EncodedWireTransaction(signed) };
  delegated = true;
  assert.equal((await post('submit', relay)).status, 409);
  delegated = false;
  assert.equal((await post('submit', relay)).status, 200);
  assert.equal((await post('submit', relay)).status, 200);
  assert.equal(sends, 1);
  assert.equal((await ops.getOperation(data.operationId))?.status, 'submitted');
});
