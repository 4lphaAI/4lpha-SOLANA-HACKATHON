// Repository guards: cheap checks that keep the seams and the hard rules from eroding.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function files(dir: string, exts: readonly string[]): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (exts.some((e) => name.endsWith(e))) out.push(p);
    }
  };
  if (existsSync(join(ROOT, dir))) walk(join(ROOT, dir));
  return out;
}

const rel = (p: string) => relative(ROOT, p).split(sep).join('/');
const SRC = files('src', ['.ts']);

describe('repository guards', () => {
  it('only src/venue/phoenix/ imports the Rise SDK', () => {
    const offenders = SRC.filter((f) => /from '@ellipsis-labs\/rise'/.test(readFileSync(f, 'utf8')) && !rel(f).startsWith('src/venue/phoenix/'));
    assert.deepEqual(offenders.map(rel), []);
  });

  it('no em dash (U+2014) in code, tests, scripts, specs or the API contract', () => {
    const targets = [
      ...SRC,
      ...files('test', ['.ts']),
      ...files('scripts', ['.mjs', '.ts']),
      ...files('docs/specs', ['.md']),
      join(ROOT, 'docs', 'API.md'),
      join(ROOT, '.agents', 'HANDOFF.md'),
      join(ROOT, 'FINDINGS.md'),
    ];
    const dash = String.fromCharCode(0x2014);
    const offenders = targets.filter((f) => existsSync(f) && readFileSync(f, 'utf8').includes(dash));
    assert.deepEqual(offenders.map(rel), []);
  });

  it('no `any` type in src', () => {
    const anyRe = /(:\s*any\b)|(<any>)|(\bas\s+any\b)|(any\[\])/;
    const offenders = SRC.filter((f) => anyRe.test(readFileSync(f, 'utf8')));
    assert.deepEqual(offenders.map(rel), []);
  });

  it('nothing in src submits to Phoenix or sets a builder fee override', () => {
    const banned = /sendRegisterIxs|fee_bps_override|feeBpsOverride|sendAndConfirm|placeIsolatedMarketOrder\(/;
    const offenders = SRC.filter((f) => banned.test(readFileSync(f, 'utf8')));
    assert.deepEqual(offenders.map(rel), []);
  });

  // Loosened on 2026-12-04 (docs/specs/executor.md): sending is allowed in exactly one file.
  it('only src/chain/sender.ts sends a transaction', () => {
    const offenders = SRC.filter((f) => /sendTransaction|sendRawTransaction/.test(readFileSync(f, 'utf8')) && rel(f) !== 'src/chain/sender.ts');
    assert.deepEqual(offenders.map(rel), []);
  });

  it('only src/signer/privy/ imports Privy or signs with a key', () => {
    const offenders = SRC.filter((f) => {
      const text = readFileSync(f, 'utf8');
      const signing = new RegExp([
        '\\bsignBytes\\b', '\\bsignTransaction\\(', '\\bpartiallySignTransaction\\b', '\\bsignTransactionMessageWithSigners\\b',
        '\\bcreateKeyPairFromBytes\\b', '\\bcreateKeyPairFromPrivateKeyBytes\\b', '\\bcreateKeyPairSignerFromBytes\\b',
        '\\bcreateSignerFromKeyPair\\b', '\\bsubtle\\.sign\\b', '\\brawSign\\b', 'wallets\\(\\)\\.transfer\\(', '\\.swaps\\(\\)',
      ].join('|'));
      return (/from '@privy-io\/node'/.test(text) || signing.test(text)) &&
        !rel(f).startsWith('src/signer/privy/');
    });
    assert.deepEqual(offenders.map(rel), []);
  });

  it('nothing in src exports a wallet key, signs a message or asks Privy to send', () => {
    const offenders = SRC.filter((f) => /exportPrivateKey|signMessage|signAndSendTransaction|wallets\(\)\.export\(/.test(readFileSync(f, 'utf8')));
    assert.deepEqual(offenders.map(rel), []);
  });

  it('only the entry point reads the process environment', () => {
    const offenders = SRC.filter((f) => /process\.env/.test(readFileSync(f, 'utf8')) && rel(f) !== 'src/main.ts');
    assert.deepEqual(offenders.map(rel), []);
  });

  it('no source file reads .env files directly', () => {
    const offenders = SRC.filter((f) => /['"`][^'"`]*\.env(\.[a-z]+)?['"`]/.test(readFileSync(f, 'utf8')));
    assert.deepEqual(offenders.map(rel), []);
  });

  it('dependencies are pinned exactly', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, Record<string, string>>;
    for (const section of ['dependencies', 'devDependencies']) {
      for (const [name, version] of Object.entries(pkg[section] ?? {})) assert.match(version, /^\d+\.\d+\.\d+$/, `${name}@${version}`);
    }
  });
});
