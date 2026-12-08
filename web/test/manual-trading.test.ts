import { afterEach, describe, expect, it, vi } from 'vitest';
import { manualPagePath, previewResponse } from '../lib/local-navigation.mjs';
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Instruction,
} from '@solana/kit';
import { verifyMessage, checkWalletDebit } from '../lib/manual/check';
import { captureSample, prepareSample } from '../app/diagnostics/solflare-deposit/sample';
import { manualPath, planeProxy } from '../lib/manual/proxy';
import {
  equalBytes,
  accountUsdc,
  preparePath,
  signInText,
  signReviewed,
  requestSetup,
  signDeposit,
  usdc,
  walletChangeReasons,
  WalletChangedOrder,
  type Draft,
  type Prepared,
  type Quote,
} from '../lib/manual/client';
import type { UiWalletAccount } from '@wallet-standard/react';
const mocks = vi.hoisted(() => ({ wallet: vi.fn(), message: vi.fn() }));
vi.mock('@wallet-standard/react', () => ({
  getWalletAccountFeature: () => ({ signTransaction: mocks.wallet, signMessage: mocks.message }),
}));
vi.mock('@wallet-standard/ui-registry', () => ({ getWalletAccountForUiWalletAccount: () => ({}) }));
const owner = address('11111111111111111111111111111111'),
  budget = address('ComputeBudget111111111111111111111111111111');
const account = {
  address: owner,
  publicKey: new Uint8Array(32),
  chains: ['solana:mainnet'],
} as unknown as UiWalletAccount;
const expected: Instruction = {
  programAddress: address('F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W'),
  data: new Uint8Array([7]),
  accounts: [],
};
function wire(body: readonly Instruction[] = [expected], micro = 100000n) {
  const price = Buffer.alloc(9);
  price[0] = 3;
  price.writeBigUInt64LE(micro, 1);
  const limit = Buffer.alloc(5);
  limit[0] = 2;
  limit.writeUInt32LE(400000, 1);
  const ix = (data: Buffer) => ({ programAddress: budget, accounts: [], data });
  const message = setTransactionMessageLifetimeUsingBlockhash(
    {
      blockhash: owner as unknown as Parameters<
        typeof setTransactionMessageLifetimeUsingBlockhash
      >[0]['blockhash'],
      lastValidBlockHeight: 1n,
    },
    setTransactionMessageFeePayer(owner, createTransactionMessage({ version: 0 })),
  );
  return getBase64EncodedWireTransaction(
    compileTransaction(appendTransactionMessageInstructions([ix(limit), ix(price), ...body], message)),
  );
}
const prepared = (): Prepared => ({
  operationId: 'manual_fixture',
  slot: '100',
  expiresAt: new Date(Date.now() + 60000).toISOString(),
  transactions: [{ id: 'manual-1', base64: wire() }],
});
const quote = {
  ticket: {
    symbol: 'SOL',
    action: 'order',
    side: 'buy',
    type: 'market',
    size: '0.01',
    price: '65',
    postOnly: false,
    stopLoss: '60',
    takeProfit: null,
    id: null,
    slippageBps: 50,
  },
} as Quote;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  mocks.wallet.mockReset();
  mocks.message.mockReset();
});
describe('manual wallet review', () => {
  it('captures only unsigned message bytes after explicit approval with no relay, including an unmodified return', async () => {
    vi.stubGlobal('location', new URL('https://localhost:3443/diagnostics/solflare-deposit'));
    const server = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (url.endsWith('/funding/prepare')) return Response.json({ data: {
        ...prepared(), operationId: 'manual_' + body.requestId, owner, kind: 'manual_deposit', amountMicro: '5000000',
      } });
      if (url === '/api/manual/check') return Response.json({ data: true });
      throw Error('Unexpected request');
    });
    vi.stubGlobal('fetch', server);
    const p = await prepareSample(owner);
    const original = getTransactionDecoder().decode(Buffer.from(p.transactions[0].base64, 'base64'));
    for (const template of [wire(), wire([expected, expected])]) {
      const returned = getTransactionDecoder().decode(Buffer.from(template, 'base64'));
      const signed = getTransactionEncoder().encode({
        ...returned, signatures: { [owner]: new Uint8Array(64).fill(0x77) } as typeof returned.signatures,
      });
      mocks.wallet.mockResolvedValueOnce([{ signedTransaction: signed }]);
      const result = await captureSample(account, p);
      expect(result.preparedMessageBase64).toBe(Buffer.from(original.messageBytes).toString('base64'));
      expect(result.walletMessageBase64).toBe(Buffer.from(returned.messageBytes).toString('base64'));
      expect(Object.keys(result).sort()).toEqual(['amountMicro','format','operationId','owner','preparedMessageBase64','walletMessageBase64']);
    }
    expect(server.mock.calls.map(([url]) => url)).toEqual(['/api/plane/manual/funding/prepare', '/api/manual/check']);
  });
  it('rounds only the account display to two decimals with exact micro-USDC arithmetic', () => {
    expect(accountUsdc('10221234')).toBe('10.22');
    expect(accountUsdc('10225000')).toBe('10.23');
    expect(accountUsdc('-4999')).toBe('0.00');
    expect(accountUsdc('999999999999999999')).toBe('1000000000000.00');
    expect(usdc('10221234')).toBe('10.221234');
  });
  it('requires a setup-only message for this wallet and domain and spends nothing on rejection', async () => {
    vi.stubGlobal('location', new URL('https://localhost:3443/'));
    const nonce = 'b'.repeat(32),
      expiresAt = new Date(Date.now() + 240000).toISOString();
    const message = [
      'Setup Phoenix Account',
      'I authorize 4lpha to open my Phoenix account only. 4lpha pays the setup fee.',
      'Wallet: ' + owner,
      'Site: https://localhost:3443',
      'Network: Solana mainnet',
      'Nonce: ' + nonce,
      'Expires: ' + expiresAt,
    ].join('\n');
    const challenge = { status: 'signature_required', expiresAt, nonce, message };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: { ...challenge, message: message + '\nDeposit USDC' } }));
    vi.stubGlobal('fetch', fetch);
    await expect(requestSetup(account, () => true)).rejects.toThrow('did not match');
    expect(mocks.message).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(Response.json({ data: challenge }));
    mocks.message.mockRejectedValueOnce(Error('Declined'));
    await expect(requestSetup(account, () => true)).rejects.toThrow('Declined');
    expect(fetch.mock.calls.every((c) => c[0] === '/api/plane/manual/funding/challenge')).toBe(true);
    fetch
      .mockResolvedValueOnce(Response.json({ data: challenge }))
      .mockResolvedValueOnce(Response.json({ data: { status: 'opening' } }));
    mocks.message.mockResolvedValueOnce([
      { signedMessage: new TextEncoder().encode(message), signature: new Uint8Array(64).fill(4) },
    ]);
    await expect(requestSetup(account, () => true)).resolves.toEqual({ status: 'opening' });
    expect(fetch.mock.calls.at(-1)?.[0]).toBe('/api/plane/manual/funding/open');
    expect(Object.keys(JSON.parse(fetch.mock.calls.at(-1)?.[1].body)).sort()).toEqual([
      'expiresAt',
      'nonce',
      'signature',
    ]);
    expect(mocks.wallet).not.toHaveBeenCalled();
  });
  it('checks the user-entered deposit intent before Solflare and handles wallet refusal', async () => {
    const { slot: _, ...tx } = prepared();
    const p = { ...tx, owner, amountMicro: '2000000', kind: 'manual_deposit' as const };
    const server = vi.fn(async () => Response.json({ data: true }));
    vi.stubGlobal('fetch', server);
    expect(() => signDeposit(account, p, '2000001', () => true)).toThrow('review changed');
    expect(() => signDeposit(account, { ...p, owner: expected.programAddress }, '2000000', () => true)).toThrow();
    expect(server).not.toHaveBeenCalled();
    mocks.wallet.mockRejectedValueOnce(new Error('User declined'));
    await expect(signDeposit(account, p, '2000000', () => true)).rejects.toThrow('User declined');
    const [, init] = server.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({ owner, amountMicro: '2000000', kind: 'deposit' });
    expect(server).toHaveBeenCalledTimes(1);
  });
  it('allows exactly the simulated PDA rent and the quoted network fee', () => {
    expect(() => checkWalletDebit(20000n, 15000n, 5000n, 0n)).not.toThrow();
    expect(() => checkWalletDebit(20000n, 19000n, 5000n, 1000n)).not.toThrow();
    expect(() => checkWalletDebit(20000n, 14000n, 5000n, 1000n)).not.toThrow();
    expect(() => checkWalletDebit(20000n, 13999n, 5000n, 1000n)).toThrow();
    expect(() => checkWalletDebit(20000n, 20001n, 5000n, 0n)).toThrow();
  });
  it('releases an unanswered Solflare request at expiry and discards a late reply', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: true })));
      let respond!: (value: unknown) => void;
      mocks.wallet.mockReturnValueOnce(new Promise((resolve) => { respond = resolve; }));
      const tx = { ...prepared(), kind: 'manual_deposit' as const, amountMicro: '5000000', owner };
      const onWallet = vi.fn();
      const signing = signDeposit(account, tx, '5000000', () => true, onWallet);
      const rejected = expect(signing).rejects.toThrow('before the wallet returned');
      await vi.advanceTimersByTimeAsync(60000);
      await rejected;
      expect(onWallet).toHaveBeenCalledOnce();
      respond([{ signedTransaction: new Uint8Array(0) }]);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
  it('matches only the independently rebuilt instructions and caps the priority fee', () => {
    expect(verifyMessage(owner, wire(), [expected]).accounts[0]).toBe(owner);
    for (const changed of [
      wire([{ ...expected, data: new Uint8Array([8]) }]),
      wire([expected, expected]),
      wire([expected], 999999n),
    ])
      expect(() => verifyMessage(owner, changed, [expected])).toThrow();
    expect(() => verifyMessage(expected.programAddress, wire(), [expected])).toThrow();
  });
  it('rechecks wallet, expiry and independent simulation before calling signTransaction', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ data: true })),
    );
    await expect(signReviewed(account, prepared(), quote, () => false)).rejects.toThrow();
    await expect(
      signReviewed(account, { ...prepared(), expiresAt: new Date(0).toISOString() }, quote, () => true),
    ).rejects.toThrow();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ error: { message: 'Simulation failed' } }, { status: 400 })),
    );
    await expect(signReviewed(account, prepared(), quote, () => true)).rejects.toThrow('Simulation failed');
    expect(mocks.wallet).not.toHaveBeenCalled();
  });
  it('hands signed bytes back once and refuses a wallet-rewritten order', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ data: true })),
    );
    const signed = (input: string) => {
      const tx = getTransactionDecoder().decode(Buffer.from(input, 'base64'));
      return {
        signedTransaction: new Uint8Array(
          getTransactionEncoder().encode({
            ...tx,
            signatures: { [owner]: new Uint8Array(64).fill(9) } as typeof tx.signatures,
          }),
        ),
      };
    };
    mocks.wallet.mockResolvedValueOnce([signed(wire())]);
    expect((await signReviewed(account, prepared(), quote, () => true)).signature.length).toBeGreaterThan(64);
    mocks.wallet.mockResolvedValueOnce([signed(wire([expected, expected]))]);
    await expect(signReviewed(account, prepared(), quote, () => true)).rejects.toThrow('changed this order');
  });
  it('refuses a wallet-changed order and keeps only unsigned messages in its sample', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: true })));
    const lighthouse: Instruction = {
      programAddress: address('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95'),
      data: new Uint8Array([6, 5, 3, 0]),
      accounts: [],
    };
    const walletWire = wire([expected, lighthouse]);
    const tx = getTransactionDecoder().decode(Buffer.from(walletWire, 'base64'));
    const signedBytes = getTransactionEncoder().encode({
      ...tx,
      signatures: { [owner]: new Uint8Array(64).fill(9) } as typeof tx.signatures,
    });
    mocks.wallet.mockResolvedValueOnce([{ signedTransaction: new Uint8Array(signedBytes) }]);
    const p = prepared();
    const error = await signReviewed(account, p, quote, () => true).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(WalletChangedOrder);
    const sample = (error as WalletChangedOrder).sample;
    expect((error as Error).message).toContain('Lighthouse');
    expect((error as Error).message).toContain('Nothing was sent');
    expect(sample.reasons).toEqual(['Lighthouse']);
    expect(sample.preparedMessageBase64).toBe(
      Buffer.from(getTransactionDecoder().decode(Buffer.from(p.transactions[0]!.base64, 'base64')).messageBytes).toString('base64'),
    );
    expect(sample.walletMessageBase64).toBe(Buffer.from(tx.messageBytes).toString('base64'));
    expect(JSON.stringify(sample)).not.toContain(Buffer.from(signedBytes).toString('base64'));
    expect(walletChangeReasons(tx.messageBytes, tx.messageBytes)).toEqual([]);
  });
  it('continues a changed order only when quote, prepare and a second independent check all allow it', async () => {
    const walletWire = wire([expected, expected]);
    const tx = getTransactionDecoder().decode(Buffer.from(walletWire, 'base64'));
    const signedBytes = new Uint8Array(getTransactionEncoder().encode({
      ...tx,
      signatures: { [owner]: new Uint8Array(64).fill(7) } as typeof tx.signatures,
    }));
    mocks.wallet.mockResolvedValue([{ signedTransaction: signedBytes }]);
    let allow = true;
    const check = vi.fn(async (_path: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (body.reviewedWire) {
        expect(body.reviewedWire).toBe(p.transactions[0]!.base64);
        expect(body.wire).toBe(walletWire);
        expect(body.ticket).toEqual(quote.ticket);
        return Response.json({ data: allow });
      }
      return Response.json({ data: true });
    });
    vi.stubGlobal('fetch', check);
    const p = { ...prepared(), walletAssertions: true };
    const q = { ...quote, walletAssertions: true } as Quote;
    expect((await signReviewed(account, p, q, () => true)).wire).toBe(Buffer.from(signedBytes).toString('base64'));
    expect(check).toHaveBeenCalledTimes(2);
    allow = false;
    await expect(signReviewed(account, p, q, () => true)).rejects.toBeInstanceOf(WalletChangedOrder);
    // Without the quote's capability (fee not shown) no second check is asked.
    check.mockClear();
    await expect(signReviewed(account, p, quote, () => true)).rejects.toBeInstanceOf(WalletChangedOrder);
    expect(check).toHaveBeenCalledTimes(1);
  });
  it('requires a successful second independent check of an unsigned wallet variant before returning signed deposit bytes', async () => {
    const p = { ...prepared(), kind:'manual_deposit' as const,owner,amountMicro:'5000000', walletAssertions:true };
    const walletWire = wire([expected, expected]);
    const tx = getTransactionDecoder().decode(Buffer.from(walletWire,'base64'));
    const signed = Uint8Array.from(getTransactionEncoder().encode({ ...tx,
      signatures:{[owner]:new Uint8Array(64).fill(8)} as typeof tx.signatures }));
    mocks.wallet.mockResolvedValue([{signedTransaction:signed}]);
    let allow = true;
    const check = vi.fn(async (path:string, init:RequestInit) => {
      expect(path).toBe('/api/manual/check');
      const body = JSON.parse(String(init.body));
      if (body.reviewedWire) {
        expect(body.wire).toBe(walletWire);
        expect(body.reviewedWire).toBe(p.transactions[0].base64);
        expect(Object.values(getTransactionDecoder().decode(Buffer.from(body.wire,'base64')).signatures)).toEqual([null]);
        return Response.json({data:allow});
      }
      return Response.json({data:true});
    });
    vi.stubGlobal('fetch',check);
    const result = await signDeposit(account,p,'5000000',()=>true);
    expect(result.wire).toBe(Buffer.from(signed).toString('base64'));
    expect(check).toHaveBeenCalledTimes(2);
    allow=false;
    await expect(signDeposit(account,p,'5000000',()=>true)).rejects.toThrow('Deposit blocked');
    expect(check).toHaveBeenCalledTimes(4);
  });
  it('preserves exact USDC values, wallet-bound sign-in and action routes', () => {
    expect(usdc('500000001')).toBe('500.000001');
    expect(usdc('-123')).toBe('-0.000123');
    expect(equalBytes([1], [2])).toBe(false);
    const msg = [
      'web.example wants you to sign in with your Solana account:',
      owner,
      '',
      'Sign in to 4lpha SOL. This message authorizes no transactions.',
      '',
      'URI: https://web.example',
      'Version: 1',
      'Chain ID: mainnet',
      'Nonce: ' + 'a'.repeat(32),
      'Issued At: ' + new Date().toISOString(),
      'Expiration Time: ' + new Date(Date.now() + 60000).toISOString(),
    ].join('\n');
    expect(signInText(msg, owner, 'web.example')).toBe(true);
    expect(signInText(msg + '\nOther permission', owner, 'web.example')).toBe(false);
    for (const action of ['order', 'cancel', 'close', 'cancelTrigger'] as const)
      expect(manualPath(preparePath({ action, symbol: 'BTC', id: '1' } as Draft), 'POST')).toBe(true);
  });
  it('keeps Marketplace, market bookmarks and Manual on the same HTTPS origin', () => {
    for (const host of ['localhost:3017', '127.0.0.1:3017', '[::1]:3017']) {
      expect(previewResponse('GET', host, '/').headers.location).toBe('https://localhost:3443/');
      expect(
        previewResponse('GET', host, '/strategies/neutral-carry?market=ETH&preset=standard').headers.location,
      ).toBe('https://localhost:3443/strategies/neutral-carry?market=ETH&preset=standard');
      for (const path of ['/trade/btc', '/trade/btc/manual']) {
        expect(previewResponse('HEAD', host, path + '?amount=100').headers.location).toBe(
          'https://localhost:3443/trade/btc/manual',
        );
      }
    }
    expect(manualPagePath('/trade')).toBe('/trade/sol/manual');
    expect(manualPagePath('/trade/sol/manual')).toBeNull();
    expect(manualPagePath('/trade/sol/running')).toBeNull();
    expect(previewResponse('POST', 'localhost:3017', '/api/manual/submit').status).toBe(405);
    expect(previewResponse('GET', 'localhost:3017', '/api/manual/check').status).toBe(404);
    expect(previewResponse('GET', 'example.com:3017', '/').status).toBe(400);
    expect(previewResponse('GET', 'localhost:3017', '//elsewhere.example').status).toBe(400);
  });
  it('isolates the same-origin proxy, strips unrelated cookies and rejects other plane actions', async () => {
    const upstream = vi.fn(async () => Response.json({ data: true }));
    vi.stubGlobal('fetch', upstream);
    const request = (origin: string) =>
      new Request('https://web.example/api/plane/auth/nonce', {
        method: 'POST',
        headers: {
          origin,
          'content-type': 'application/json',
          cookie: 'private=secret; __Host-4lpha-session=fixture',
        },
        body: '{}',
      });
    expect(
      (await planeProxy(request('https://other.example'), ['auth', 'nonce'], 'https://plane.invalid')).status,
    ).toBe(403);
    expect(
      (await planeProxy(request('https://web.example'), ['deploy', 'prepare'], 'https://plane.invalid')).status,
    ).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
    await planeProxy(request('https://web.example'), ['auth', 'nonce'], 'https://plane.invalid');
    const [, opts] = upstream.mock.calls[0] as unknown as [URL, RequestInit];
    expect(new Headers(opts.headers).get('cookie')).toBe('__Host-4lpha-session=fixture');
    for (const [segments, cookie] of [
      [['markets', 'order-preview'], null], [['owners', owner, 'order-preview'], '__Host-4lpha-session=fixture'],
    ] as const) {
      await planeProxy(request('https://web.example'), [...segments], 'https://plane.invalid');
      const [, args] = upstream.mock.calls.at(-1) as unknown as [URL, RequestInit];
      expect(new Headers(args.headers).get('cookie')).toBe(cookie);
    }
  });
});
