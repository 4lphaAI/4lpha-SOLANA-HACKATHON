// Scrubs secrets from user text before it reaches the LLM or a log (COPILOT-UI.md, "Limits and scrubbing").
// Precise on purpose: normal input, addresses and signatures survive.
// Server only (node:crypto). The browser uses lib/copilot/scrub-client.ts, built on the same core.
import { createPrivateKey, createPublicKey } from "node:crypto";
import { scrubWith, type ScrubResult } from "./copilot/scrub-core";

export { REDACTED, base58Decode, type ScrubResult } from "./copilot/scrub-core";

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** True when 64 bytes are an ed25519 keypair: the last 32 bytes are the public key of the first 32. */
export function isSolanaKeypair(bytes: Uint8Array): boolean {
  if (bytes.length !== 64) return false;
  try {
    const priv = createPrivateKey({
      key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(bytes.subarray(0, 32))]),
      format: "der",
      type: "pkcs8",
    });
    const spki = createPublicKey(priv).export({ format: "der", type: "spki" });
    const pub = spki.subarray(spki.length - 32);
    return Buffer.compare(pub, Buffer.from(bytes.subarray(32))) === 0;
  } catch {
    return false;
  }
}

export function scrub(input: string): ScrubResult {
  return scrubWith(input, isSolanaKeypair);
}
