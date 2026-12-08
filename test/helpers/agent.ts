// Offline fixtures for the signer, inspector and executor tests: real ed25519 keys generated per run, a fake Privy
// that signs with the test agent key, a scriptable fake chain, and the Phoenix client on the recorded snapshot.
// Nothing here can reach a network or hold value.
import { generateKeyPairSync } from 'node:crypto';
import {
  address,
  createKeyPairFromBytes,
  getAddressFromPublicKey,
  getBase64EncodedWireTransaction,
  getTransactionDecoder,
  type SignatureBytes,
  signBytes,
  type Transaction,
} from '@solana/kit';
import type { ChainRpc, SignatureStatus, SimulationResult } from '../../src/chain/sender.ts';
import type { Lifetime, LookupTableContents } from '../../src/chain/transactions.ts';
import type { PrivyApi, PrivyWalletInfo } from '../../src/signer/privy/privy-client.ts';
import { PrivyCallError } from '../../src/signer/privy/privy-client.ts';
import { createReadClient } from '../../src/venue/phoenix/reader.ts';
import { FIXTURE_API_URL, installReplay, type ReplayHandle } from './replay.ts';

export interface TestKey {
  readonly address: string;
  /** The 64-byte keypair as a JSON array (the FEE_PAYER_SECRET format). */
  readonly secretJson: string;
  sign(bytes: Uint8Array): Promise<SignatureBytes>;
}

export async function newKey(): Promise<TestKey> {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const secret = new Uint8Array([...seed, ...pub]);
  const secretJson = JSON.stringify([...secret]);
  const kp = await createKeyPairFromBytes(secret);
  const addr = String(await getAddressFromPublicKey(kp.publicKey));
  return { address: addr, secretJson, sign: (bytes) => signBytes(kp.privateKey, bytes) };
}

/** Phoenix client on the recorded snapshot, with an RPC stand-in that knows no accounts. */
export const FAKE_RPC = 'https://rpc.offline.test';

export function installPhoenixReplay(): ReplayHandle {
  return installReplay((url, init) => {
    if (url.origin === new URL(FAKE_RPC).origin) {
      const req = JSON.parse(String(init?.body ?? '{}')) as { id?: unknown; method?: string };
      if (req.method !== 'getAccountInfo') throw new Error(`offline test: unexpected RPC method ${req.method}`);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { context: { slot: 1 }, value: null } }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    return undefined;
  });
}

export const phoenixClient = () => createReadClient({ apiUrl: FIXTURE_API_URL, rpcUrl: FAKE_RPC });

export type PrivyMode = 'sign' | 'policy' | 'down' | 'other_bytes' | 'bad_signature';

export interface FakePrivy extends PrivyApi {
  mode: PrivyMode;
  wallet: PrivyWalletInfo;
  readonly signCalls: { walletId: string; idempotencyKey: string }[];
  readonly createCalls: { idempotencyKey: string }[];
}

export function fakePrivy(agent: TestKey, wallet: Omit<PrivyWalletInfo, 'address'>): FakePrivy {
  const fake: FakePrivy = {
    mode: 'sign',
    wallet: { ...wallet, address: agent.address },
    signCalls: [],
    createCalls: [],
    async createSolanaWallet({ idempotencyKey }) {
      fake.createCalls.push({ idempotencyKey });
      if (fake.mode === 'down') throw new PrivyCallError(503, false);
      return fake.wallet;
    },
    async signSolanaTransaction(walletId, { transactionBase64, idempotencyKey }) {
      fake.signCalls.push({ walletId, idempotencyKey });
      if (fake.mode === 'policy') throw new PrivyCallError(400, true);
      if (fake.mode === 'down') throw new PrivyCallError(null, false);
      const tx = getTransactionDecoder().decode(Buffer.from(transactionBase64, 'base64'));
      let bytes = new Uint8Array(tx.messageBytes);
      if (fake.mode === 'other_bytes') {
        bytes = new Uint8Array(bytes);
        bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
      }
      let sig = await agent.sign(bytes);
      if (fake.mode === 'bad_signature') {
        const s = new Uint8Array(sig);
        s[0] = (s[0] ?? 0) ^ 0xff;
        sig = s as SignatureBytes;
      }
      const signatures = { ...tx.signatures, [address(agent.address)]: sig };
      return getBase64EncodedWireTransaction({ messageBytes: bytes, signatures } as unknown as Transaction);
    },
  };
  return fake;
}

/** A scriptable chain: every behaviour is a field the test may replace. */
export interface FakeChain extends ChainRpc {
  blockhashValid: boolean;
  simulateResult: SimulationResult;
  sendThrows: boolean;
  finalizedSlot: bigint;
  finalizedHeight: bigint;
  /** The slot the node answering signature lookups is at. */
  statusContextSlot: bigint;
  /** Signatures getTransaction can find. */
  found: Set<string>;
  statuses: Map<string, SignatureStatus>;
  /** What send() does to the status table (default: confirms at slot 1000). */
  onSend: (signature: string) => void;
  failReads: boolean;
  readonly sent: string[];
  tables: LookupTableContents;
}

export function fakeChain(lifetime: Lifetime = { blockhash: 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi', lastValidBlockHeight: 2_000n }): FakeChain {
  const chain: FakeChain = {
    blockhashValid: true,
    simulateResult: { ok: true, unitsConsumed: 60_000 },
    sendThrows: false,
    finalizedSlot: 4_000n,
    finalizedHeight: 1_480n,
    statusContextSlot: 5_000n,
    found: new Set(),
    statuses: new Map(),
    onSend: (sig) => chain.statuses.set(sig, { slot: 1_000n, confirmationStatus: 'confirmed', failed: false }),
    failReads: false,
    sent: [],
    tables: {},
    async latestBlockhash() {
      return lifetime;
    },
    async isBlockhashValid() {
      return chain.blockhashValid;
    },
    async finalized() {
      if (chain.failReads) throw new Error('rpc down');
      return { slot: chain.finalizedSlot, height: chain.finalizedHeight };
    },
    async simulate() {
      return chain.simulateResult;
    },
    async send(wire) {
      const tx = getTransactionDecoder().decode(Buffer.from(wire, 'base64'));
      const first = Object.values(tx.signatures)[0];
      const { getBase58Decoder } = await import('@solana/kit');
      const sig = first ? getBase58Decoder().decode(first) : '';
      chain.sent.push(sig);
      chain.onSend(sig);
      if (chain.sendThrows) throw new Error('send failed');
    },
    async signatureStatus(signature) {
      if (chain.failReads) throw new Error('rpc down');
      return { status: chain.statuses.get(signature) ?? null, contextSlot: chain.statusContextSlot };
    },
    async transactionFound(signature) {
      if (chain.failReads) throw new Error('rpc down');
      return chain.found.has(signature);
    },
    async lookupTables(addresses) {
      const out: Record<string, readonly string[]> = {};
      for (const a of addresses) {
        const t = chain.tables[a];
        if (!t) throw new Error('unknown table');
        out[a] = t;
      }
      return out;
    },
  };
  return chain;
}
