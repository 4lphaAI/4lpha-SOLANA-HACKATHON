import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  address,
  getAddressEncoder,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Blockhash,
} from '@solana/kit';
import {
  deriveTraderAddresses,
  createPhoenixClient,
  getPhoenixProgramAddress,
  USDC_MINT_ADDRESS,
  type Authority,
} from '@ellipsis-labs/rise';
import { microAmount } from '../components/manual/FundingPanel';
import { canWithdraw, withdrawalDisplay, type WithdrawalStatus } from '../components/manual/WithdrawPanel';
import { verifyWithdrawEffects } from '@4lpha/phoenix-manual/deposit';
import { verifyDepositEffects, verifyDepositOnWebRpc } from '../lib/manual/deposit-check';
import exchange from './fixtures/funding-exchange.json';
import { manualPath, planeProxy } from '../lib/manual/proxy';

const owner = address('7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU') as Authority;
const other = address('11111111111111111111111111111111');
const canonical = address('PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A');
const data = (b: Buffer) => [b.toString('base64'), 'base64'];
function token(mint: string, value: bigint) {
  const bytes = Buffer.alloc(165);
  bytes.set(getAddressEncoder().encode(address(mint)), 0);
  bytes.set(getAddressEncoder().encode(owner), 32);
  bytes.writeBigUInt64LE(value, 64);
  return { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', lamports: 2000n, data: data(bytes) };
}
async function state() {
  const trader = await deriveTraderAddresses(owner, 0, 0).traderAccount();
  function account(credit: bigint, delegate: string = owner) {
    const b = Buffer.alloc(240);
    createHash('sha256').update('account:trader').digest().copy(b, 0, 0, 8);
    b.set(getAddressEncoder().encode(trader), 24);
    b.set(getAddressEncoder().encode(owner), 56);
    b.writeBigInt64LE(credit, 88);
    b.set(getAddressEncoder().encode(address(delegate)), 120);
    return { data: data(b), owner: getPhoenixProgramAddress(), lamports: 1n };
  }
  const wallet = (lamports: bigint) => ({ owner: other, lamports, data: data(Buffer.alloc(0)) });
  return {
    trader,
    account,
    wallet,
    before: [wallet(100000n), token(USDC_MINT_ADDRESS, 3000000n), account(0n), null],
    after: [wallet(93000n), token(USDC_MINT_ADDRESS, 1000000n), account(2000000n), token(canonical, 0n)],
  };
}
describe('Manual USDC funding', () => {
  it('uses withdrawable USDC for MAX and blocks unavailable and over-limit withdrawals', () => {
    const s: WithdrawalStatus = { owner, registered: true, enabled: true, manualLocked: false, availableMicro: '1234567', feeMicro: '0', walletAssertions: false, reason: null };
    expect(canWithdraw(s, microAmount('1.234567'))).toBe(true);
    expect(canWithdraw(s, microAmount('1.234568'))).toBe(false);
    expect(canWithdraw(s, microAmount('0'))).toBe(false);
    const locked = { ...s, manualLocked: true, availableMicro: '0' };
    expect(withdrawalDisplay({ ...locked, phoenixAvailableMicro: '9996472' }).micro).toBe('9996472');
    expect(withdrawalDisplay({ ...locked, withdrawalMarginMicro: '9996472' }).micro).toBe('9996472');
    expect(withdrawalDisplay(locked).micro).toBeNull();
    expect(canWithdraw({ ...locked, phoenixAvailableMicro: '9996472' }, 1n)).toBe(false);
    for (const state of [null, { ...s, reason: 'Cooldown' }, { ...s, manualLocked: true }, { ...s, enabled: false }])
      expect(canWithdraw(state, 1n)).toBe(false);
    expect(manualPath('manual/funding/withdraw/status', 'GET')).toBe(true);
    expect(manualPath('manual/funding/withdraw/prepare', 'POST')).toBe(true);
    expect(manualPath('manual/funding/withdraw/prepare', 'GET')).toBe(false);
  });
  it('verifies exact SPL payout, unchanged intermediate tokens, fees and authority for a new receiving ATA', async () => {
    const f = await state();
    const before = [f.wallet(100000n), null, f.account(3000000n), token(canonical, 25n)];
    const after = [f.wallet(93000n), token(USDC_MINT_ADDRESS, 2000000n), f.account(1000000n), token(canonical, 25n)];
    const check = (v: typeof after) => verifyWithdrawEffects(owner, f.trader, 2000000n, 5000n, before, v);
    expect(() => check(after)).not.toThrow();
    for (const [index, change] of [[0, f.wallet(92000n)], [1, token(USDC_MINT_ADDRESS, 1999999n)],
      [2, f.account(1000000n, other)], [3, token(canonical, 0n)]] as const) {
      const changed = [...after]; changed[index] = change;
      expect(() => check(changed)).toThrow();
    }
  });
  it('requests the wallet SOL quote only for an opted-in funding status read', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: URL) => {
      urls.push(url.pathname + url.search);
      return Response.json({ data: {} });
    });
    try {
      for (const path of ['manual/funding/status?solCost=1', 'manual/funding/status', 'manual/pending?solCost=1']) {
        const request = new Request('https://app.invalid/api/plane/' + path);
        await planeProxy(request, path.split('?')[0].split('/'), 'https://plane.invalid');
      }
      expect(urls).toEqual(['/v1/manual/funding/status?solCost=1', '/v1/manual/funding/status', '/v1/manual/pending']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('rebuilds the real Ember deposit independently and simulates the exact wallet and trader effects', async () => {
    const rpcUrl = 'https://deposit-rpc.invalid',
      f = await state();
    let simulations = 0, laggedWire: string | null = null;
    const rpcAccounts = (values: typeof f.before) =>
      values.map((a) =>
        a === null
          ? null
          : {
              ...a,
              lamports: Number(a.lamports),
              rentEpoch: 0,
              executable: false,
              space: Buffer.from(a.data[0], 'base64').length,
            },
      );
    vi.stubGlobal('fetch', async (input: Request | string | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (url.origin === 'https://perp-api.phoenix.trade' && url.pathname === '/v1/exchange/snapshot')
        return Response.json(exchange);
      expect(url.origin).toBe(rpcUrl);
      const req = JSON.parse(String(init?.body));
      let value;
      if (req.method === 'getMultipleAccounts') value = rpcAccounts(f.before);
      else if (req.method === 'getFeeForMessage') value = 5000;
      else if (req.method === 'simulateTransaction') {
        expect(req.params[1].sigVerify).toBe(false);
        expect(req.params[1].minContextSlot).toBe(30);
        if (laggedWire === null) {
          laggedWire = req.params[0];
          return Response.json({jsonrpc:'2.0',id:req.id,error:{code:-32016,message:'Minimum context slot has not been reached',data:{contextSlot:29}}});
        }
        expect(req.params[0]).toBe(laggedWire);
        expect(req.params[1].accounts.addresses[2]).toBe(f.trader);
        value = { err: null, logs: [], accounts: rpcAccounts(f.after), unitsConsumed: 35000 };
        simulations++;
      } else throw Error('Unrecorded RPC');
      return Response.json({ jsonrpc: '2.0', id: req.id, result: { context: { slot: 30 }, value } });
    });
    try {
      const client = createPhoenixClient({
        rpcUrl,
        apiUrl: 'https://perp-api.phoenix.trade',
        ws: false,
        exchangeMetadata: { stream: false },
      });
      const { instructions } = await client.ixs.buildDepositIxs({
        authority: owner,
        amount: 2000000n,
        traderPdaIndex: 0,
        traderSubaccountIndex: 0,
      });
      const budget = address('ComputeBudget111111111111111111111111111111');
      const limit = Buffer.alloc(5);
      limit[0] = 2;
      limit.writeUInt32LE(100000, 1);
      const price = Buffer.alloc(9);
      price[0] = 3;
      price.writeBigUInt64LE(100000n, 1);
      const msg = setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: other as unknown as Blockhash, lastValidBlockHeight: 180n },
        setTransactionMessageFeePayer(owner, createTransactionMessage({ version: 0 })),
      );
      const wire = getBase64EncodedWireTransaction(
        compileTransaction(
          appendTransactionMessageInstructions(
            [...[limit, price].map((data) => ({ programAddress: budget, accounts: [], data })), ...instructions],
            msg,
          ),
        ),
      );
      await verifyDepositOnWebRpc(rpcUrl, owner, '2000000', wire);
      await expect(verifyDepositOnWebRpc(rpcUrl, owner, '2000001', wire)).rejects.toThrow();
      expect(simulations).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('converts the user amount exactly and restricts proxy methods', () => {
    expect(microAmount('0.000001')).toBe(1n);
    expect(microAmount('2.10')).toBe(2100000n);
    for (const v of ['', '0', '01', '1e3', '-1', '1.0000001']) expect(microAmount(v)).toBeNull();
    expect(manualPath('manual/funding/open', 'GET')).toBe(false);
    expect(manualPath('manual/funding/open', 'POST')).toBe(true);
    expect(manualPath('manual/funding/prepare', 'POST')).toBe(true);
    expect(manualPath('manual/funding/status', 'GET')).toBe(true);
  });
  it('requires the exact debit, exact credit and owner authority, including first-ATA rent', async () => {
    const f = await state();
    const check = (after: typeof f.after) =>
      verifyDepositEffects(owner, f.trader, 2000000n, 5000n, f.before, after);
    expect(() => check(f.after)).not.toThrow();
    for (const [i, change] of [
      [0, f.wallet(92999n)],
      [1, token(USDC_MINT_ADDRESS, 999999n)],
      [2, f.account(1999999n)],
      [2, f.account(2000000n, other)],
      [3, token(canonical, 1n)],
    ] as const) {
      const altered = [...f.after];
      altered[i] = change;
      expect(() => check(altered)).toThrow();
    }
    const funded = [...f.before];
    funded[3] = token(canonical, 3n);
    const after = [...f.after];
    after[0] = f.wallet(95000n);
    after[3] = token(canonical, 3n);
    expect(() => verifyDepositEffects(owner, f.trader, 2000000n, 5000n, funded, after)).not.toThrow();
  });
});
