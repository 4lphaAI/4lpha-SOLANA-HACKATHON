import { expect, it } from 'vitest';
import { mkdtemp, writeFile, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { consoleLine, followLocalLogs } from '../lib/local-console.mjs';

it('keeps the console following both services until stopped and removes sensitive request fields', async () => {
  const dir = await mkdtemp(join(tmpdir(), '4lpha-console-'));
  const stop = new AbortController(),
    lines = [];
  let ready;
  const started = new Promise((resolve) => {
    ready = resolve;
  });
  let watcher;
  try {
    await writeFile(join(dir, 'plane.log'), '{"level":"info","event":"plane_listening","password":"secret"}\n');
    watcher = followLocalLogs(dir, stop.signal, (line) => {
      lines.push(line);
      if (line.startsWith('Live web')) ready();
      if (line.includes('POST /api/manual/check 200')) stop.abort();
    });
    await started;
    await appendFile(join(dir, 'web.log'), 'POST /api/manual/check?key=private 200 in 42ms\n');
    const timeout = setTimeout(() => stop.abort(), 3500);
    try {
      await watcher;
    } finally {
      clearTimeout(timeout);
    }
    expect(lines.join('\n')).toContain('[plane] info plane_listening');
    expect(lines.join('\n')).toContain('[web] POST /api/manual/check 200');
    expect(lines.join('\n')).not.toMatch(/private|secret/);
    expect(consoleLine('Backend https://host/path?api-key=private')).toBe('Backend [URL]');
  } finally {
    stop.abort();
    await watcher;
    await rm(dir, { recursive: true, force: true });
  }
});
