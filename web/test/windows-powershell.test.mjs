import { describe, it, expect, vi } from 'vitest';
import { findPowerShell } from '../lib/windows-powershell.mjs';

const env = { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', Path: 'C:\\bin' };
const legacy = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const runtime = 'C:\\Program Files\\WindowsApps\\OpenAI.CodexPrimaryRuntime.test';
describe('Windows launcher shell discovery', () => {
  it('uses an installed PowerShell 7 even when CMD cannot resolve pwsh.exe', async () => {
    const exe = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
    const query = vi.fn();
    expect(await findPowerShell(env, (path) => path === exe, query)).toBe(exe);
    expect(query).not.toHaveBeenCalled();
  });
  it('discovers the installed Codex runtime from a normal Explorer PATH', async () => {
    const exe = runtime + '\\dependencies\\native\\powershell\\pwsh.exe';
    const query = vi.fn(async () => ({ stdout: runtime + '\r\n' }));
    expect(await findPowerShell(env, (path) => [legacy, exe].includes(path), query)).toBe(exe);
    expect(query.mock.calls[0][0]).toBe(legacy);
  });
  it('uses built-in Windows PowerShell as a fallback and reports a missing shell clearly', async () => {
    const unavailable = async () => {
      throw Error('no AppX');
    };
    expect(await findPowerShell(env, (path) => path === legacy, unavailable)).toBe(legacy);
    await expect(findPowerShell(env, () => false, unavailable)).rejects.toThrow('Install PowerShell 7');
  });
});
