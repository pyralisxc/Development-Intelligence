import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { assertNoRunningEngines, readReleaseState, releaseDirectory, withReleaseLease } from './local-release-state.mjs';

const [requestedRoot, rawPid] = process.argv.slice(2), pid = Number(rawPid);
if (!requestedRoot || !Number.isSafeInteger(pid) || pid < 1 || pid === process.pid) throw new Error('Invalid uninstall handoff');
const root = await fs.realpath(requestedRoot);
const comparable = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const dangerousRoot = [path.parse(root).root, os.homedir(), os.tmpdir()].some(value => comparable(value) === comparable(root));
async function waitForHome() {
  for (let attempt = 0; attempt < 300; attempt++) {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') return; throw error; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('The launcher did not close. Reopen it and try again.');
}
const within = (parent, child) => { const relative = path.relative(parent, child); return !relative || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)); };
async function protectedPath(value, label) {
  if (!value) return;
  let actual;
  try { actual = await fs.realpath(value); }
  catch (error) { if (error.code === 'ENOENT') actual = path.resolve(value); else throw error; }
  if (within(root, actual)) throw new Error(`${label} is inside the installation directory. Move it before removing DI.`);
}
const ps = value => `'${String(value).replace(/'/g, "''")}'`;
async function removeRegistrations(settings) {
  if (process.platform === 'win32') {
    const shortcut = path.join(settings.desktopDir, 'Development Intelligence Local.lnk');
    const runtime = path.join(root, 'runtime', 'node.exe');
    const argumentsValue = `"${path.join(root, 'local-bootstrap.mjs')}" home`;
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const command = `"${path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')}" -NoProfile -ExecutionPolicy Bypass -File "${path.join(root, 'protocol-link.ps1')}" "%1"`;
    const script = `$ErrorActionPreference='Stop';$s=${ps(shortcut)};if(Test-Path -LiteralPath $s){$x=(New-Object -ComObject WScript.Shell).CreateShortcut($s);if($x.TargetPath -ieq ${ps(runtime)} -and $x.Arguments -eq ${ps(argumentsValue)}){Remove-Item -LiteralPath $s -Force}};$p='HKCU:\\Software\\Classes\\devint';$c=Join-Path $p 'shell\\open\\command';if(Test-Path -LiteralPath $c){$v=(Get-Item -LiteralPath $c).GetValue('');if($v -ieq ${ps(command)}){Remove-Item -LiteralPath $p -Recurse -Force}}`;
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, encoding: 'utf8' });
    if (result.status !== 0) throw new Error('Could not remove the local DI shortcut or link handler.');
  } else {
    const desktop = path.join(settings.desktopDir, 'development-intelligence-local.desktop');
    const protocol = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'applications', 'development-intelligence-link.desktop');
    const quote = value => `"${value.replace(/%/g, '%%').replace(/[\\"`$]/g, '\\$&')}"`;
    const desktopExec = `Exec=${quote(path.join(root, 'runtime', 'node'))} ${quote(path.join(root, 'local-bootstrap.mjs'))} home`;
    const protocolExec = `Exec=${quote(path.join(root, 'protocol-link.sh'))} %u`;
    let removedProtocol = false;
    for (const [file, expected] of [[desktop, desktopExec], [protocol, protocolExec]]) {
      try { const content = await fs.readFile(file, 'utf8'); if (content.split(/\r?\n/u).includes(expected)) { await fs.rm(file, { force: true }); if (file === protocol) removedProtocol = true; } }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (removedProtocol) {
      const config = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
      const data = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
      for (const file of [path.join(config, 'mimeapps.list'), path.join(data, 'applications', 'mimeapps.list')]) {
        try {
          const stat = await fs.lstat(file);
          if (!stat.isFile()) throw new Error('The desktop association file needs manual attention.');
          const original = await fs.readFile(file, 'utf8'), lines = original.split('\n');
          let group = '', changed = false;
          const result = lines.flatMap(line => {
            const clean = line.replace(/\r$/u, ''), section = /^\[([^\]]+)\]$/u.exec(clean);
            if (section) group = section[1];
            if (!['Default Applications', 'Added Associations', 'Removed Associations'].includes(group) || !clean.startsWith('x-scheme-handler/devint=')) return [line];
            const entries = clean.slice(clean.indexOf('=') + 1).split(';').filter(Boolean);
            if (!entries.includes('development-intelligence-link.desktop')) return [line];
            changed = true;
            const remaining = entries.filter(value => value !== 'development-intelligence-link.desktop');
            return remaining.length ? [`x-scheme-handler/devint=${remaining.join(';')};${line.endsWith('\r') ? '\r' : ''}`] : [];
          });
          if (changed) {
            const tmp = `${file}.di-${process.pid}.tmp`;
            try { await fs.writeFile(tmp, result.join('\n'), { flag: 'wx', mode: stat.mode & 0o777 }); await fs.rename(tmp, file); }
            finally { await fs.rm(tmp, { force: true }); }
          }
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
  }
}
async function cleanTemporaryAfterExit() {
  const temporary = await fs.realpath(path.dirname(process.execPath)), expectedParent = await fs.realpath(os.tmpdir());
  if (path.dirname(temporary).toLowerCase() !== expectedParent.toLowerCase() || !path.basename(temporary).startsWith('di-uninstall-')) return;
  if (process.platform !== 'win32') { await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); return; }
  const script = `$id=${process.pid};$target=${ps(temporary)};$parent=${ps(expectedParent)};Wait-Process -Id $id -Timeout 30 -ErrorAction SilentlyContinue;$resolved=(Resolve-Path -LiteralPath $target -ErrorAction SilentlyContinue).Path;if($resolved -and ([IO.Path]::GetDirectoryName($resolved) -ieq $parent) -and ([IO.Path]::GetFileName($resolved) -like 'di-uninstall-*')){Remove-Item -LiteralPath $resolved -Recurse -Force}`;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {}); child.unref();
}
try {
  await waitForHome();
  await withReleaseLease(root, async () => {
    if (dangerousRoot) throw new Error('The installation directory is not safe to remove');
    for (let attempt = 0; ; attempt++) {
      try { await assertNoRunningEngines(root); break; }
      catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith('Close the local Workbench') || attempt >= 20) throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    const state = await readReleaseState(root);
    await releaseDirectory(root, state.current);
    for (const file of ['local-bootstrap.mjs', 'local-process-guard.mjs', process.platform === 'win32' ? 'runtime/node.exe' : 'runtime/node']) await fs.access(path.join(root, file));
    const settings = JSON.parse(await fs.readFile(path.join(root, 'local-settings.json'), 'utf8'));
    if (await fs.realpath(settings.installDir) !== root || !settings.desktopDir) throw new Error('The installation settings do not match this directory.');
    for (const [value, label] of [[settings.dataDir, 'Graph data'], [settings.scratchDir, 'Scratch data'], [settings.repoPath, 'Project source'], [settings.backupDir, 'Backup data']]) await protectedPath(value, label);
    await removeRegistrations(settings);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });
} catch (error) {
  const known = error instanceof Error && /^(Close the local Workbench|The launcher did not close|Graph data|Scratch data|Project source|Backup data|The installation settings|The installation directory|Could not remove)/u.test(error.message);
  await fs.writeFile(path.join(root, 'release-operation.json'), JSON.stringify({ operation: 'uninstall', state: 'failed', message: known ? error.message : 'The installation could not be removed. Close DI and try again.' }) + '\n', { mode: 0o600 }).catch(() => {});
} finally { await cleanTemporaryAfterExit().catch(() => {}); }
