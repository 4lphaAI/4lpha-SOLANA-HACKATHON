// The 4lpha fee payer (docs/specs/signer-privy.md section 4): a hot key that co-signs agent transactions after the
// signer's checks passed and Privy's answer was verified. Loaded once into a non-extractable key; the secret is
// never logged, returned or kept as bytes.
import { createKeyPairFromBytes, getAddressFromPublicKey, getBase58Encoder, signBytes, type SignatureBytes } from '@solana/kit';

export interface FeePayer {
  readonly address: string;
  /** Signs exactly these message bytes. */
  sign(messageBytes: Uint8Array): Promise<SignatureBytes>;
}

export class FeePayerConfigError extends Error {
  override readonly name = 'FeePayerConfigError';
}

/** Accepts a 64-byte Solana keypair as a JSON array of numbers or as base58. */
function secretBytes(secret: string): Uint8Array {
  const t = secret.trim();
  let bytes: Uint8Array;
  try {
    if (t.startsWith('[')) {
      const arr: unknown = JSON.parse(t);
      if (!Array.isArray(arr) || !arr.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) throw new Error('bad array');
      bytes = Uint8Array.from(arr as number[]);
    } else {
      bytes = new Uint8Array(getBase58Encoder().encode(t));
    }
  } catch {
    throw new FeePayerConfigError('FEE_PAYER_SECRET is not a 64-byte Solana keypair'); // never echo the value
  }
  if (bytes.length !== 64) throw new FeePayerConfigError('FEE_PAYER_SECRET is not a 64-byte Solana keypair');
  return bytes;
}

export async function loadFeePayer(secret: string): Promise<FeePayer> {
  const bytes = secretBytes(secret);
  let keyPair: Awaited<ReturnType<typeof createKeyPairFromBytes>>;
  try {
    keyPair = await createKeyPairFromBytes(bytes, false);
  } catch {
    throw new FeePayerConfigError('FEE_PAYER_SECRET is not a valid Solana keypair');
  } finally {
    bytes.fill(0);
  }
  const address = String(await getAddressFromPublicKey(keyPair.publicKey));
  return {
    address,
    sign: (messageBytes) => signBytes(keyPair.privateKey, messageBytes),
  };
}
