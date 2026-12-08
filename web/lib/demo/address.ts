// Demo owner addresses: 44-character base58 strings that start with "Demo", so a demo account can never be read as a
// real wallet. Built from random bytes on the server; no private key exists for them anywhere, and nothing is ever
// signed by them on chain (the demo wallet's signatures are placeholders, docs/specs/demo-mode.md).
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const PREFIX = "Demo";
const B58 = 58n;

function value(text: string): bigint {
  let v = 0n;
  for (const ch of text) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error("not base58");
    v = v * B58 + BigInt(i);
  }
  return v;
}

export function base58(bytes: Uint8Array): string {
  let v = 0n;
  for (const b of bytes) v = (v << 8n) | BigInt(b);
  let out = "";
  while (v > 0n) {
    out = ALPHABET[Number(v % B58)] + out;
    v /= B58;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

export function base58Decode(text: string): Uint8Array {
  let v = value(text);
  const out: number[] = [];
  while (v > 0n) {
    out.unshift(Number(v & 0xffn));
    v >>= 8n;
  }
  for (const ch of text) {
    if (ch !== "1") break;
    out.unshift(0);
  }
  return Uint8Array.from(out);
}

const TAIL = B58 ** 40n;
const LOW = value(PREFIX) * TAIL;
const MAX = 1n << 256n;

/** A random 32-byte public key whose base58 form starts with "Demo" (44 characters). */
export function demoAddress(random: (n: number) => Uint8Array): string {
  const r = random(32);
  let tail = 0n;
  for (const b of r) tail = (tail << 8n) | BigInt(b);
  const v = LOW + (tail % TAIL);
  if (v >= MAX) throw new Error("demo address out of range");
  const bytes = new Uint8Array(32);
  let x = v;
  for (let i = 31; i >= 0; i--) {
    bytes[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  const text = base58(bytes);
  if (text.length !== 44 || !text.startsWith(PREFIX)) throw new Error("demo address shape");
  return text;
}

/** True for an address made by demoAddress. A real wallet address can start with "Demo" too, so this is a hint for
 *  display only: the server decides demo or live from the demo session cookie, never from the address. */
export function looksLikeDemoAddress(address: string): boolean {
  return address.length === 44 && address.startsWith(PREFIX) && /^[1-9A-HJ-NP-Za-km-z]+$/.test(address);
}
