import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { REDACTED, scrub } from "@/lib/scrub";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = "1" + s;
  }
  return s;
}

// A throwaway keypair generated for the test: never a real wallet.
function testKeypair(): Uint8Array {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return Uint8Array.from([...seed, ...pub]);
}

describe("scrub", () => {
  it("removes a 12-word BIP39 mnemonic and keeps the rest", () => {
    const r = scrub("my words are abandon ability able about above absent absorb abstract absurd abuse access accident, thanks!");
    expect(r.found).toContain("mnemonic");
    expect(r.text).toContain(REDACTED);
    expect(r.text).not.toContain("abandon");
    expect(r.text).toContain("thanks!");
  });

  it("keeps ordinary English that happens to use BIP39 words", () => {
    const t = "I want to deposit about 100 USDC and keep a small buffer";
    expect(scrub(t).text).toBe(t);
  });

  it("removes a base58 Solana secret key", () => {
    const r = scrub(`key ${b58(testKeypair())} please`);
    expect(r.found).toContain("secret_key");
    expect(r.text).toBe(`key ${REDACTED} please`);
  });

  it("removes a JSON byte-array keypair", () => {
    const r = scrub(`[${[...testKeypair()].join(",")}]`);
    expect(r.text).toBe(REDACTED);
  });

  it("keeps a 64-byte signature that is not a keypair", () => {
    const sig = b58(Uint8Array.from({ length: 64 }, (_, i) => (i * 37 + 11) % 256));
    expect(scrub(`tx ${sig}`).text).toBe(`tx ${sig}`);
  });

  it("keeps a 32-byte address", () => {
    const addr = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
    expect(scrub(`my wallet is ${addr}`).text).toBe(`my wallet is ${addr}`);
  });

  it("removes API-key-shaped strings", () => {
    const fake = "bk_" + "x".repeat(24);
    const r = scrub(`use ${fake} and sk-${"a".repeat(30)}`);
    expect(r.text).toBe(`use ${REDACTED} and ${REDACTED}`);
  });
});

const PHRASE = ["abandon", "ability", "able", "about", "above", "absent", "absorb", "abstract", "absurd", "abuse", "access", "accident"];

describe("scrub: phrases pasted with numbers, commas or new lines", () => {
  it("numbered with dots: 1. abandon 2. ability ...", () => {
    const r = scrub(`here: ${PHRASE.map((w, i) => `${i + 1}. ${w}`).join(" ")} ok`);
    expect(r.found).toContain("mnemonic");
    for (const w of PHRASE) expect(r.text).not.toContain(w);
    expect(r.text).toContain("ok");
  });

  it("numbered with parentheses, one per line", () => {
    const r = scrub(PHRASE.map((w, i) => `${i + 1}) ${w}`).join("\n"));
    expect(r.found).toContain("mnemonic");
    expect(r.text).not.toMatch(/abandon|accident/);
  });

  it("comma-joined without spaces", () => {
    const r = scrub(PHRASE.join(","));
    expect(r.text).toBe(REDACTED);
  });

  it("24 words, mixed case, separated by new lines and bullets", () => {
    const words = [...PHRASE, ...PHRASE].map((w, i) => (i % 3 ? w : w.toUpperCase()));
    const r = scrub(words.map((w) => `- ${w}`).join("\n"));
    expect(r.found).toContain("mnemonic");
    expect(r.text).not.toMatch(/abandon/i);
  });

  it("keeps normal English: 11 wordlist words in a row, or long sentences broken by other words", () => {
    const eleven = PHRASE.slice(0, 11).join(", ");
    expect(scrub(eleven).text).toBe(eleven);
    const t = "Can you explain the funding rate, the buffer and what happens if the price moves above my stop? I also want to know about fees.";
    expect(scrub(t).text).toBe(t);
  });

  it("an apostrophe does not join two words into a run", () => {
    // "don't" splits as "don" + "t"; "t" is not a wordlist word, so this never forms a run anyway.
    const t = "I don't want a bad deal";
    expect(scrub(t).text).toBe(t);
  });
});

describe("browser scrub (scrub-client, WebCrypto)", () => {
  it("removes a phrase and a base58 keypair, keeps a signature and an address", async () => {
    const { scrubClient } = await import("@/lib/copilot/scrub-client");
    const kp = b58(testKeypair());
    const sig = b58(Uint8Array.from({ length: 64 }, (_, i) => (i * 37 + 11) % 256));
    const addr = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
    const r = await scrubClient(`${PHRASE.join(" ")} | key ${kp} | tx ${sig} | wallet ${addr}`);
    expect(r.found).toEqual(expect.arrayContaining(["mnemonic", "secret_key"]));
    expect(r.text).not.toContain(kp);
    expect(r.text).toContain(sig);
    expect(r.text).toContain(addr);
  });

  it("returns nothing found for normal text", async () => {
    const { scrubClient } = await import("@/lib/copilot/scrub-client");
    const r = await scrubClient("How does Neutral Carry work on SOL?");
    expect(r).toEqual({ text: "How does Neutral Carry work on SOL?", found: [] });
  });

  it("scrubStored removes phrases from text already saved in the browser", async () => {
    const { scrubStored } = await import("@/lib/copilot/scrub-core");
    expect(scrubStored(`my words ${PHRASE.join(" ")}`)).toBe(`my words ${REDACTED}`);
  });

  it("the client scrub module has no Node-only imports", async () => {
    const { readFile } = await import("node:fs/promises");
    for (const f of ["lib/copilot/scrub-client.ts", "lib/copilot/scrub-core.ts"]) {
      const src = await readFile(f, "utf8");
      expect(src).not.toMatch(/from\s+["']node:|from\s+["'](?:crypto|fs|path)["']|Buffer\./);
    }
  });
});
