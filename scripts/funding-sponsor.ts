// On-demand helper. Only the isolated child reads the operator-authorized fee payer.
// The HTTP parent chooses the fixed executable and sends the authenticated owner as an argument.
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import pg from 'pg';
import {
  address,
  createSolanaRpc,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getTransactionDecoder,
  isAddress,
  type Base64EncodedWireTransaction,
} from '@solana/kit';
import { createReadClient } from '../src/venue/phoenix/reader.ts';
import { createFundingStateReader } from '../src/venue/phoenix/owner-account.ts';
import { checkedRegistration, registerRequest, checkOpeningCost } from '../src/venue/phoenix/registration.ts';
import { loadFeePayer } from '../src/signer/privy/fee-payer.ts';
import { unsignedWireBase64 } from '../src/chain/transactions.ts';
import { retryOnSlotLag } from '../src/chain/slot-lag.ts';
import { createDeployRpc } from '../src/chain/deploy/rpc.ts';
import { createChainRpc, reconcileSignature } from '../src/chain/sender.ts';
import { registrationJournal } from '../src/store/sponsorship.ts';
import { sponsorRegistration } from '../src/services/sponsored-registration.ts';

async function main() {
  const [, , mode, owner] = process.argv;
  if (mode !== '--request' || !owner || !isAddress(owner) || !process.env.ONBOARDING_SPONSOR_CONFIG)
    throw new Error('sponsor_off');
  const config = JSON.parse(await readFile(process.env.ONBOARDING_SPONSOR_CONFIG, 'utf8')) as {
    live?: boolean;
    payer?: string;
    keyFile?: string;
    maxAttempts?: number;
    maxLamports?: string;
  };
  if (
    config.live !== true ||
    !config.payer ||
    !isAddress(config.payer) ||
    !config.keyFile ||
    !isAbsolute(config.keyFile) ||
    typeof config.maxAttempts !== 'number' ||
    !Number.isSafeInteger(config.maxAttempts) ||
    config.maxAttempts < 1 ||
    !config.maxLamports ||
    !/^[1-9]\d{0,15}$/.test(config.maxLamports)
  )
    throw new Error('sponsor_off');
  const payer = config.payer,
    cap = BigInt(config.maxLamports),
    keyFile = config.keyFile;
  const rpcUrl = process.env.SOLANA_RPC_URL,
    db = process.env.DATABASE_URL;
  if (!rpcUrl?.startsWith('https://') || !db) throw new Error('sponsor_off');
  const rpc = createSolanaRpc(rpcUrl),
    chain = createChainRpc(rpcUrl),
    read = createDeployRpc(rpcUrl);
  const client = createReadClient({ apiUrl: 'https://perp-api.phoenix.trade', rpcUrl });
  const pool = new pg.Pool({ connectionString: db, max: 2 });
  const timed = () => ({ abortSignal: AbortSignal.timeout(8000) });
  try {
    const status = await sponsorRegistration(owner, {
      payer,
      limit: config.maxAttempts,
      account: createFundingStateReader(rpcUrl),
      journal: registrationJournal(pool),
      async settle(a) {
        const s = await reconcileSignature(chain, a.signature, BigInt(a.lastHeight));
        if (
          s.status === 'failed_on_chain' &&
          (await chain.signatureStatus(a.signature, true)).status?.confirmationStatus !== 'finalized'
        )
          return { status: 'unknown' };
        return s;
      },
      async build(who, existing) {
        const res = await client.api.exchange().buildRegisterIxs(registerRequest(who, payer));
        const life = await read.latestBlockhash();
        const msg = await checkedRegistration(who, payer, existing, res, life);
        const unsigned = unsignedWireBase64(msg.messageBytes);
        const before = await rpc.getBalance(address(payer), { commitment: 'confirmed' }).send(timed());
        const sim = await retryOnSlotLag(() =>
          rpc
            .simulateTransaction(unsigned as Base64EncodedWireTransaction, {
              commitment: 'confirmed',
              encoding: 'base64',
              sigVerify: false,
              minContextSlot: before.context.slot,
              accounts: { encoding: 'base64', addresses: [address(payer), address(res.traderPda)] },
            })
            .send(timed()),
        );
        const after = sim.value.accounts?.[0];
        if (sim.value.err !== null || !after || after.owner !== '11111111111111111111111111111111')
          throw new Error('sponsor_simulation');
        const fee = (
          await rpc
            .getFeeForMessage(
              Buffer.from(msg.messageBytes).toString('base64') as Parameters<typeof rpc.getFeeForMessage>[0],
              { commitment: 'confirmed' },
            )
            .send(timed())
        ).value;
        const trader = sim.value.accounts?.[1];
        if (!trader || trader.owner !== 'EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih')
          throw new Error('sponsor_simulation');
        const rentBound = existing ? 0n : BigInt(trader.lamports);
        checkOpeningCost(cap, before.value, BigInt(after.lamports), fee, rentBound);
        const key = await loadFeePayer(await readFile(keyFile, 'utf8'));
        if (key.address !== payer) throw new Error('sponsor_off');
        const sig = await key.sign(msg.messageBytes);
        const tx = getTransactionDecoder().decode(Buffer.from(unsigned, 'base64'));
        const wire = getBase64EncodedWireTransaction({ ...tx, signatures: { ...tx.signatures, [payer]: sig } });
        return { wire, signature: getBase58Decoder().decode(sig), lastHeight: String(life.lastValidBlockHeight) };
      },
      async relay(who, a) {
        await client.api.exchange().sendRegisterIxs({ ...registerRequest(who, payer), transaction: a.wire });
      },
    });
    console.log(JSON.stringify({ status }));
  } finally {
    await pool.end();
  }
}
main().catch((e: unknown) => {
  const code =
    e instanceof Error &&
    [
      'sponsor_off',
      'sponsor_budget',
      'sponsor_simulation',
      'account_delegated',
      'registration_pending',
      'owner_sponsor_spent',
    ].includes(e.message)
      ? e.message
      : 'sponsor_unavailable';
  console.log(JSON.stringify({ error: code }));
});
