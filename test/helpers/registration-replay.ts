import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  address,
  getTransactionDecoder,
  getPublicKeyFromAddress,
  verifySignature,
  type Address,
} from '@solana/kit';
import { getPhoenixProgramAddress } from '@ellipsis-labs/rise';
const fixture = JSON.parse(
  readFileSync(new URL('../fixtures/phoenix/manual-registration.json', import.meta.url), 'utf8'),
);
const payer = process.env.FIXTURE_PAYER as Address;
if (process.env.SOLANA_RPC_URL !== 'https://registration.invalid' || !payer)
  throw Error('Offline registration fixture required');
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  const req = JSON.parse(String(init?.body ?? '{}'));
  if (url.origin === 'https://perp-api.phoenix.trade') {
    if (url.pathname.endsWith('/build-register-ixs')) {
      const response = structuredClone(fixture.response);
      response.txFeePayer = payer;
      response.instructions[0].keys[3].pubkey = payer;
      return Response.json(response);
    }
    assert.equal(url.pathname, '/v1/exchange/send-register-ixs');
    const tx = getTransactionDecoder().decode(Buffer.from(req.transaction, 'base64'));
    const sig = tx.signatures[payer];
    assert.ok(sig);
    assert.ok(await verifySignature(await getPublicKeyFromAddress(payer), sig, tx.messageBytes));
    assert.equal(tx.signatures[address(fixture.response.traderOnboarder)], null);
    process.stderr.write('verified-offline-registration\n');
    throw Error('Simulated response loss');
  }
  assert.equal(url.origin, 'https://registration.invalid');
  const ctx = { context: { slot: 125 } };
  const account = (owner: string, lamports: number) => ({
    owner,
    lamports,
    executable: false,
    rentEpoch: 0,
    data: ['', 'base64'],
    space: 0,
  });
  let result;
  switch (req.method) {
    case 'getAccountInfo':
      result = { ...ctx, value: null };
      break;
    case 'getLatestBlockhash':
      result = { ...ctx, value: { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 890 } };
      break;
    case 'getBalance':
      result = { ...ctx, value: 50000000 };
      break;
    case 'getFeeForMessage':
      result = { ...ctx, value: 10000 };
      break;
    case 'simulateTransaction':
      result = {
        ...ctx,
        value: {
          err: null,
          unitsConsumed: 10000,
          logs: [],
          accounts: [
            account('11111111111111111111111111111111', 41618160),
            account(getPhoenixProgramAddress(), 8371840),
          ],
        },
      };
      break;
    default:
      throw Error('Unrecorded RPC method');
  }
  return Response.json({ jsonrpc: '2.0', id: req.id, result });
};
