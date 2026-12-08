// The swap RPC adapter's account decoding (src/venue/phoenix/owner-ops/swap-rpc.ts accountView), on recorded public
// mainnet trader bytes and a synthetic SPL token account. The RPC calls themselves run only against mainnet (the
// operator's dry probe and G11).
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { getAddressDecoder, getAddressEncoder, address } from '@solana/kit';
import { accountView } from '../src/venue/phoenix/owner-ops/swap-rpc.ts';
import trader from './fixtures/phoenix/chain-trader.json' with { type: 'json' };

const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const addr = () => String(getAddressDecoder().decode(randomBytes(32)));

describe('swap rpc: account views', () => {
  it('decodes the recorded trader: quote, spot balances and position authority', () => {
    const data = (trader.accounts as Record<string, string>)[trader.traderAddress]!;
    const v = accountView(trader.traderAddress, { lamports: 1_000_000n, owner: 'EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih', data: [data, 'base64'] }, trader.traderAddress);
    assert.ok(v && typeof v.trader === 'object');
    assert.match((v.trader as { quoteLotCollateral: string }).quoteLotCollateral, /^-?[0-9]+$/);
    assert.ok(Array.isArray((v.trader as { spot: readonly unknown[] }).spot));
    assert.equal(v.lamports, '1000000');
    // The same bytes under another address are not read as the trader.
    assert.equal(accountView(addr(), { lamports: 1n, owner: 'x', data: [data, 'base64'] }, trader.traderAddress)?.trader, undefined);
  });

  it('decodes a token account in full: mint, owner, amount, delegate, state, close authority', () => {
    const enc = getAddressEncoder();
    const mint = addr(); const owner = addr(); const delegate = addr();
    const b = Buffer.alloc(165);
    Buffer.from(enc.encode(address(mint))).copy(b, 0);
    Buffer.from(enc.encode(address(owner))).copy(b, 32);
    b.writeBigUInt64LE(71_738n, 64);
    b.writeUInt32LE(1, 72); Buffer.from(enc.encode(address(delegate))).copy(b, 76);
    b[108] = 1;
    b.writeUInt32LE(0, 109);
    b.writeBigUInt64LE(5n, 121);
    b.writeUInt32LE(0, 129);
    const v = accountView(addr(), { lamports: 2_039_280n, owner: TOKEN, data: [b.toString('base64'), 'base64'] }, addr());
    assert.deepEqual(v?.token, { mint, owner, amount: '71738', delegate, state: 1, isNative: null, delegatedAmount: '5', closeAuthority: null });
    assert.equal(accountView(addr(), null, addr()), null);
    // Token-2022: the same first 165 bytes, then extensions.
    const ext = Buffer.concat([b, Buffer.from([2, 0, 0, 0])]);
    assert.equal(accountView(addr(), { lamports: 1n, owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', data: [ext.toString('base64'), 'base64'] }, addr())?.token?.amount, '71738');
  });

  it('reads a Token-2022 mint as a mint, not a token account, and flags it when it names the owner (Fable re-check R1)', () => {
    const enc = getAddressEncoder();
    const owner = addr();
    const mint = Buffer.alloc(200);
    Buffer.from(enc.encode(address(owner))).copy(mint, 4); // the mint authority
    mint[165] = 1; // account type: mint
    const v = accountView(addr(), { lamports: 1n, owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', data: [mint.toString('base64'), 'base64'] }, addr(), owner);
    assert.equal(v?.token, undefined);
    assert.equal(v?.namesOwner, true);
  });

  it('flags an account of another program whose data names the owner', () => {
    const enc = getAddressEncoder();
    const owner = addr();
    const data = Buffer.concat([Buffer.alloc(12), Buffer.from(enc.encode(address(owner))), Buffer.alloc(40)]);
    const stake = 'Stake11111111111111111111111111111111111111';
    assert.equal(accountView(addr(), { lamports: 1n, owner: stake, data: [data.toString('base64'), 'base64'] }, addr(), owner)?.namesOwner, true);
    assert.equal(accountView(addr(), { lamports: 1n, owner: stake, data: [Buffer.alloc(84).toString('base64'), 'base64'] }, addr(), owner)?.namesOwner, false);
  });
});
