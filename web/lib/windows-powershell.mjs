import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/** CMD started from Explorer may have a different PATH from the development shell. */
export async function findPowerShell(env = process.env, exists = existsSync, query = exec) {
  const programs = env.ProgramW6432 || env.ProgramFiles;
  const locations = [
    programs && win32.join(programs, 'PowerShell', '7'),
    env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, 'Programs', 'PowerShell', '7'),
    ...(env.PATH || env.Path || '').split(';').map((dir) => dir.trim().replace(/^"(.*)"$/, '$1')),
  ];
  for (const dir of locations) {
    if (!dir || !win32.isAbsolute(dir)) continue;
    const exe = win32.join(dir, 'pwsh.exe');
    if (exists(exe)) return exe;
  }

  const legacy = win32.join(
    env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  if (exists(legacy)) {
    let installs = [];
    try {
      const args = [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' | Sort-Object Version -Descending | Select-Object -ExpandProperty InstallLocation",
      ];
      installs = (await query(legacy, args, { windowsHide: true, timeout: 10000 })).stdout.trim().split(/\r?\n/);
    } catch {
      /* AppX discovery is optional on Windows Server. */
    }
    for (const dir of installs) {
      if (!win32.isAbsolute(dir)) continue;
      const bundled = win32.join(dir, 'dependencies', 'native', 'powershell', 'pwsh.exe');
      if (exists(bundled)) return bundled;
    }
    return legacy;
  }
  throw new Error('Install PowerShell 7, then reopen Start 4lpha.cmd.');
}
