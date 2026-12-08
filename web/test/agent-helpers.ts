// Shared offline fixtures for the agent tests: real G2 and G7 templates (public chain data recorded by the plane),
// prepared operations shaped like the plane's deploy/prepare answer, and owner signatures from a test key.
import { generateKeyPair, getAddressFromPublicKey, getTransactionEncoder, signBytes, type SignatureBytes } from '@solana/kit';
import g2 from './fixtures/agent-g2-start-template.json';
import g7 from './fixtures/agent-g7-withdraw-revoke-template.json';
import { compileOwnerMessage, decodeOwnerMessage, expectedOwnerInstructions, type ExpectedIx, type OwnerIntent } from '../lib/agent/verify';
import { toBase64 } from '../lib/agent/template';
import type { PreparedOperation } from '../lib/agent/types';

export { g2, g7 };
export const BLOCKHASH = 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi';
export const OP_ID = 'op_0b6d6f43-8c6f-4c3e-9d0b-6a1c2f3e4d5a';
export const AGENT_ID = 'ag_7d1e2c3b-4a5f-4e6d-8c7b-9a0f1e2d3c4b';

export function fixtureIxs(f: { instructions: { kind: string; programId: string; accounts: { address: string; signer: boolean; writable: boolean }[]; dataBase64: string }[] }): ExpectedIx[] {
  return f.instructions.map((ix) => ({ label: ix.kind, programId: ix.programId, accounts: ix.accounts, data: new Uint8Array(Buffer.from(ix.dataBase64, 'base64')) }));
}

/** The unsigned wire for a message: one signature slot per signer, all empty. */
export function unsignedWire(messageBytes: Uint8Array): string {
  const m = decodeOwnerMessage(messageBytes);
  const signatures = Object.fromEntries(m.signers.map((s) => [s, null]));
  return toBase64(new Uint8Array(getTransactionEncoder().encode({ messageBytes, signatures } as never)));
}

export function signedWire(messageBytes: Uint8Array, signatures: Record<string, SignatureBytes | null>): string {
  return toBase64(new Uint8Array(getTransactionEncoder().encode({ messageBytes, signatures } as never)));
}

/** The plane's description of a message (src/venue/phoenix/owner-ops/build.ts templateOf), rebuilt from its bytes. */
export function templateOf(messageBytes: Uint8Array) {
  return decodeOwnerMessage(messageBytes).instructions.map((ix) => ({
    programId: ix.programAddress,
    accounts: ix.accounts.map((a) => ({ ...a })),
    dataBase64: Buffer.from(ix.data).toString('base64'),
    kind: 'instruction',
    named: {},
  }));
}

export function prepared(kind: 'deploy' | 'withdraw' | 'revoke', owner: string, agentKey: string, messageBytes: Uint8Array, extra: Partial<PreparedOperation['expected']> = {}): PreparedOperation {
  const txId = kind === 'deploy' ? 'start-1' : kind + '-1';
  return {
    operationId: OP_ID, kind, agentId: AGENT_ID, account: { portfolioIndex: 0, subaccountIndex: 0 }, agentKey,
    permissions: [{ kind: 'allow', text: 'Place, cancel and close orders.' }],
    transactions: [{ id: txId, base64: unsignedWire(messageBytes), summary: ['Deposits 10 USDC into your main Phoenix account.'] }],
    expected: {
      programs: [], instructions: { [txId]: templateOf(messageBytes) }, feePayer: owner, signers: [owner],
      messageBase64: toBase64(messageBytes), ...extra,
    },
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

export async function ownerMessage(intent: OwnerIntent, unitLimit = 83_840, unitPrice = 100_000n): Promise<Uint8Array> {
  return compileOwnerMessage(intent.owner, await expectedOwnerInstructions(intent, unitLimit, unitPrice), BLOCKHASH);
}

/** A fresh Ed25519 owner key (the test wallet), its address, and a signer over message bytes. */
export async function testOwner() {
  const keys = await generateKeyPair();
  const owner = String(await getAddressFromPublicKey(keys.publicKey));
  return { owner, sign: (bytes: Uint8Array) => signBytes(keys.privateKey, bytes) };
}
