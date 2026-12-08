// Secret detection shared by the server scrubber (lib/scrub.ts) and the browser (scrub-client.ts).
// Pure: no Node-only imports, so a client component can use it. The keypair check is injected,
// because the server verifies ed25519 with node:crypto and the browser with WebCrypto.
import { wordlist } from "@scure/bip39/wordlists/english";

const BIP39 = new Set(wordlist);
const MNEMONIC_MIN = 12;
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_MAP = new Map([...B58].map((c, i) => [c, i]));

export const REDACTED = "[removed: secret]";

export type SecretKind = "mnemonic" | "secret_key" | "api_key";
export type ScrubResult = { text: string; found: SecretKind[] };
/** True when 64 bytes are an ed25519 keypair (the last 32 bytes are the public key of the first 32). */
export type KeypairCheck = (bytes: Uint8Array) => boolean;

export function base58Decode(s: string): Uint8Array | null {
  let n = 0n;
  for (const c of s) {
    const v = B58_MAP.get(c);
    if (v === undefined) return null;
    n = n * 58n + BigInt(v);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of s) {
    if (c !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

const JSON_KEYPAIR = /\[\s*\d{1,3}(?:\s*,\s*\d{1,3}){63}\s*\]/g;
const B58_LONG = /\b[1-9A-HJ-NP-Za-km-z]{80,90}\b/g;

/** Every 64-byte value in the text that could be a keypair (JSON byte array or base58), before the ed25519 check. */
export function keypairCandidates(text: string): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const m of text.matchAll(JSON_KEYPAIR)) {
    const nums = m[0].slice(1, -1).split(",").map((x) => Number(x.trim()));
    if (!nums.some((n) => n > 255)) out.push(Uint8Array.from(nums));
  }
  for (const m of text.matchAll(B58_LONG)) {
    const bytes = base58Decode(m[0]);
    if (bytes && bytes.length === 64) out.push(bytes);
  }
  return out;
}

function scrubKeypairs(text: string, found: SecretKind[], isKeypair: KeypairCheck): string {
  // JSON byte arrays, as in a Solana CLI keypair file.
  text = text.replace(JSON_KEYPAIR, (m) => {
    const nums = m.slice(1, -1).split(",").map((x) => Number(x.trim()));
    if (nums.some((n) => n > 255)) return m;
    if (!isKeypair(Uint8Array.from(nums))) return m;
    found.push("secret_key");
    return REDACTED;
  });
  // Base58 strings long enough to hold 64 bytes (addresses are 32 bytes, about 44 characters).
  return text.replace(B58_LONG, (m) => {
    const bytes = base58Decode(m);
    if (!bytes || bytes.length !== 64 || !isKeypair(bytes)) return m;
    found.push("secret_key");
    return REDACTED;
  });
}

// Between two words of a pasted phrase: spaces, newlines, commas, semicolons, list numbers
// ("1.", "2)", "(3)", "#4"), dashes, pipes, slashes, brackets, quotes and bullets.
const SEPARATOR = /^[\s,;.:|/\\()[\]{}#\d"'`*•·-]+$/;
// An apostrophe alone joins a contraction ("don't"); it does not separate two words.
const APOSTROPHE_ONLY = /^['’]$/;

function scrubMnemonics(text: string, found: SecretKind[]): string {
  const words = [...text.matchAll(/[A-Za-z]+/g)].map((m) => ({ start: m.index, end: m.index + m[0].length, w: m[0].toLowerCase() }));
  const spans: Array<[number, number]> = [];
  let i = 0;
  while (i < words.length) {
    if (!BIP39.has(words[i]!.w)) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < words.length && BIP39.has(words[j + 1]!.w)) {
      const gap = text.slice(words[j]!.end, words[j + 1]!.start);
      if (!SEPARATOR.test(gap) || APOSTROPHE_ONLY.test(gap)) break;
      j++;
    }
    const run = j - i + 1;
    // Any run of 12 or more wordlist words (12, 15, 18, 21 and 24 are the BIP39 lengths) is removed whole.
    if (run >= MNEMONIC_MIN) {
      spans.push([words[i]!.start, words[j]!.end]);
      found.push("mnemonic");
    }
    i = j + 1;
  }
  if (!spans.length) return text;
  let out = "";
  let at = 0;
  for (const [s, e] of spans) {
    out += text.slice(at, s) + REDACTED;
    at = e;
  }
  return out + text.slice(at);
}

function scrubApiKeys(text: string, found: SecretKind[]): string {
  const patterns = [
    /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g,
    /\b(?:sk|bk|pk|rk|key|api|token|secret)_[A-Za-z0-9_-]{16,}\b/gi,
    /\b(?:api[_-]?key|secret|token|bearer)\s*[:=]\s*["']?[A-Za-z0-9_\-+/=.]{16,}["']?/gi,
    /\b(?:0x)?[a-f0-9]{64,}\b/gi,
  ];
  for (const re of patterns) {
    text = text.replace(re, () => {
      found.push("api_key");
      return REDACTED;
    });
  }
  return text;
}

export function scrubWith(input: string, isKeypair: KeypairCheck): ScrubResult {
  const found: SecretKind[] = [];
  let text = scrubKeypairs(input, found, isKeypair);
  text = scrubMnemonics(text, found);
  text = scrubApiKeys(text, found);
  return { text, found };
}

/**
 * Synchronous scrub for text already stored in the browser (old chats, titles). Without an
 * ed25519 check here, every 64-byte value is treated as a key: losing a pasted signature from
 * old history is cheaper than keeping a key.
 */
export function scrubStored(input: string): string {
  return scrubWith(input, () => true).text;
}
