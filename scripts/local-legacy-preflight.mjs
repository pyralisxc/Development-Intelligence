import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** Find legacy Node processes before and after an installation-directory move.
 * A legacy runtime does not participate in the new launcher's lease, and on
 * both supported platforms its directory can move while that runtime is live.
 * This observation is not a lock: a future cutover must first prevent new
 * legacy launches and repeat the check after moving the old installation.
 * Do not log process command lines: they may contain unrelated private data. */
export async function assertLegacyProcessesStopped(installations) {
  if (!Array.isArray(installations) || !installations.length || installations.some(value => typeof value !== 'string' || !path.isAbsolute(value))) throw new Error('Legacy installation paths are invalid');
  const roots = new Set();
  for (const value of installations) {
    roots.add(path.resolve(value));
    try { roots.add(await fs.realpath(value)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const normalized = [...roots].map(value => value.replaceAll('\\', '/').replace(/\/+$/u, '').toLowerCase());
  let found = false;
  if (process.platform === 'win32') {
    // Query and filter inside PowerShell so unrelated command lines do not
    // leave the child process or appear in a diagnostic log.
    const script = `$ErrorActionPreference = 'Stop'
$scanRoots = ConvertFrom-Json ([Environment]::GetEnvironmentVariable('DI_LEGACY_SCAN_ROOTS'))
$self = [int][Environment]::GetEnvironmentVariable('DI_LEGACY_SCAN_SELF')
$found = $false
$unknown = $false
foreach ($item in @(Get-CimInstance Win32_Process -Filter "Name='node.exe'")) {
  if ($item.ProcessId -eq $self) { continue }
  if ($null -eq $item.ExecutablePath -or $null -eq $item.CommandLine) { $unknown = $true }
  $haystack = (([string]$item.ExecutablePath) + ' ' + ([string]$item.CommandLine)).Replace('\\','/').ToLowerInvariant()
  foreach ($root in $scanRoots) { if ($haystack.Contains([string]$root)) { $found = $true; break } }
}
if ($found) { [Console]::Out.Write('running') } elseif ($unknown) { [Console]::Out.Write('unknown') } else { [Console]::Out.Write('stopped') }`;
    const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
        env: { ...process.env, DI_LEGACY_SCAN_ROOTS: JSON.stringify(normalized), DI_LEGACY_SCAN_SELF: String(process.pid) }, encoding: 'utf8', windowsHide: true, timeout: 15_000,
      });
      if (result.status !== 0 || !['running', 'stopped', 'unknown'].includes(result.stdout)) throw new Error('Could not verify whether the old DI installation is stopped');
      if (result.stdout === 'unknown' && attempt < 2) continue;
      if (result.stdout === 'unknown') throw new Error('Could not verify whether the old DI installation is stopped');
      found = result.stdout === 'running';
      break;
    }
  } else if (process.platform === 'linux') {
    let entries;
    try { entries = await fs.readdir('/proc'); } catch { throw new Error('Could not verify whether the old DI installation is stopped'); }
    for (const entry of entries) {
      if (!/^\d+$/u.test(entry) || Number(entry) === process.pid) continue;
      const base = `/proc/${entry}`;
      try {
        const status = await fs.readFile(`${base}/status`, 'utf8');
        const owner = /^Uid:\s+(\d+)/mu.exec(status);
        const name = /^Name:\s+(.*)$/mu.exec(status)?.[1] ?? '';
        if (!owner) throw new Error('missing owner');
        const command = await fs.readFile(`${base}/cmdline`, 'utf8');
        let executable = '';
        try { executable = await fs.readlink(`${base}/exe`); }
        catch (error) {
          if (error.code !== 'ENOENT' && error.code !== 'ESRCH' && !(error.code === 'EACCES' && name !== 'node')) throw error;
        }
        const executableName = path.basename(executable.replace(/ \(deleted\)$/u, ''));
        if (!['node', 'nodejs'].includes(name) && !['node', 'nodejs'].includes(executableName)) continue;
        const haystack = `${executable} ${command.replaceAll('\0', ' ')}`.replaceAll('\\', '/').toLowerCase();
        if (normalized.some(root => haystack.includes(root))) { found = true; break; }
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ESRCH') continue;
        throw new Error('Could not verify whether the old DI installation is stopped');
      }
    }
  } else throw new Error('Legacy migration is supported on Windows and Linux only');
  if (found) throw new Error('Close the old DI Workbench and pause its computer connection before migrating');
}
