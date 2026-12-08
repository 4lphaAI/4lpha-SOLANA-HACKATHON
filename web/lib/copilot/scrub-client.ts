// Browser-side scrub: runs before the user's text enters the chat, the chat title, localStorage
// or a request. The server scrubs again (lib/scrub.ts); this copy keeps a pasted secret out of the browser.
import { keypairCandidates, scrubWith, type ScrubResult } from "./scrub-core";

const PKCS8_ED25519_PREFIX = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

function base64UrlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

/**
 * ed25519 keypair check with WebCrypto. When the browser cannot run Ed25519, the value is
 * treated as a secret: removing a pasted signature by mistake is cheaper than keeping a key.
 */
export async function isKeypairWebCrypto(bytes: Uint8Array): Promise<boolean> {
  if (bytes.length !== 64) return false;
  try {
    const der = new Uint8Array(PKCS8_ED25519_PREFIX.length + 32);
    der.set(PKCS8_ED25519_PREFIX);
    der.set(bytes.subarray(0, 32), PKCS8_ED25519_PREFIX.length);
    const key = await crypto.subtle.importKey("pkcs8", der, { name: "Ed25519" }, true, ["sign"]);
    const jwk = await crypto.subtle.exportKey("jwk", key);
    if (typeof jwk.x !== "string") return true;
    return hex(base64UrlDecode(jwk.x)) === hex(bytes.subarray(32));
  } catch {
    return true;
  }
}

export async function scrubClient(input: string): Promise<ScrubResult> {
  const keypairs = new Set<string>();
  for (const bytes of keypairCandidates(input)) if (await isKeypairWebCrypto(bytes)) keypairs.add(hex(bytes));
  return scrubWith(input, (bytes) => keypairs.has(hex(bytes)));
}

/** Code-built warning shown when the browser removed a secret. Never written by the model. */
export const SECRET_WARNING =
  "That looked like a seed phrase, private key or API key. It was removed and not sent. If it was a real seed phrase or private key, move your funds to a new wallet now. Sigma never needs it.";
