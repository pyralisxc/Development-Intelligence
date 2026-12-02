import { promises as fs, createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function syncDirectory(directory) {
  // Node does not expose a directory handle suitable for flushing on Windows.
  if (process.platform === 'win32') return;
  const handle = await fs.open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}
async function privateDirectory(directory) {
  if (process.platform !== 'win32') { await fs.chmod(directory, 0o700); return; }
  const script = `$ErrorActionPreference='Stop'
$directory=[Environment]::GetEnvironmentVariable('DI_MIGRATION_BACKUP_DIR')
$user=[Security.Principal.WindowsIdentity]::GetCurrent().User
$system=[Security.Principal.SecurityIdentifier]::new([Security.Principal.WellKnownSidType]::LocalSystemSid,$null)
$acl=[Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($user)
$acl.SetAccessRuleProtection($true,$false)
$inherit=[Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
foreach($principal in @($user,$system)) {
  $rule=[Security.AccessControl.FileSystemAccessRule]::new($principal,[Security.AccessControl.FileSystemRights]::FullControl,$inherit,[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow)
  [void]$acl.AddAccessRule($rule)
}
[IO.Directory]::SetAccessControl($directory,$acl)`;
  const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    env: { ...process.env, DI_MIGRATION_BACKUP_DIR: directory }, windowsHide: true, encoding: 'utf8', timeout: 15_000,
  });
  if (result.status !== 0) throw new Error('Could not make the migration backup private');
}
async function verifiedCopy(source, destination, progress) {
  const stat = await fs.lstat(source);
  if (stat.isSymbolicLink()) throw new Error('Migration backup cannot include symbolic links');
  if (stat.isDirectory()) {
    await fs.mkdir(destination, { mode: 0o700 });
    const names = (await fs.readdir(source)).sort();
    for (const name of names) await verifiedCopy(path.join(source, name), path.join(destination, name), progress);
    const after = await fs.lstat(source);
    if (!after.isDirectory() || after.isSymbolicLink() || stat.mtimeMs !== after.mtimeMs || (stat.mode & 0o777) !== (after.mode & 0o777) || JSON.stringify((await fs.readdir(source)).sort()) !== JSON.stringify(names)) throw new Error('Local data changed while the migration backup was being made');
    progress.directories.push({ source, names, mtimeMs: after.mtimeMs, mode: after.mode & 0o777 });
    if (process.platform !== 'win32') await fs.chmod(destination, stat.mode & 0o777);
    await fs.utimes(destination, stat.atime, stat.mtime);
    await syncDirectory(destination);
    return;
  }
  if (!stat.isFile()) throw new Error('Migration backup contains an unsupported file');
  await fs.copyFile(source, destination, fs.constants.COPYFILE_EXCL);
  // Keep a writable handle until data and preserved metadata have been flushed,
  // even when the original file is read-only.
  await fs.chmod(destination, 0o600);
  const handle = await fs.open(destination, 'r+');
  let sourceHash, after;
  try {
    let destinationHash;
    [sourceHash, destinationHash, after] = await Promise.all([digest(source), digest(destination), fs.lstat(source)]);
    if (!after.isFile() || after.isSymbolicLink() || sourceHash !== destinationHash || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || (stat.mode & 0o777) !== (after.mode & 0o777)) throw new Error('Local data changed while the migration backup was being made');
    await fs.utimes(destination, stat.atime, stat.mtime);
    await fs.chmod(destination, stat.mode & 0o777);
    await handle.sync();
  } finally { await handle.close(); }
  progress.records.push({ source, hash: sourceHash, size: after.size, mtimeMs: after.mtimeMs, mode: after.mode & 0o777 });
  progress.bytes += after.size;
  await progress.report({ files: progress.records.length, bytes: progress.bytes });
}

/** Copy and verify local data without modifying the original data. The caller
 * must stop legacy processes and prevent new ones before calling. */
export async function createMigrationBackup(dataDirectory, report = async () => {}) {
  if (typeof report !== 'function') throw new Error('Migration backup progress handler is invalid');
  const root = await fs.realpath(dataDirectory), parent = path.join(root, '.di-migration-backups');
  if (root === path.parse(root).root) throw new Error('Choose a DI data directory rather than a filesystem root');
  try { await fs.mkdir(parent, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const parentStat = await fs.lstat(parent);
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) throw new Error('The migration backup location is not a safe directory');
  const canonicalParent = await fs.realpath(parent);
  const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
  if (normalize(canonicalParent) !== normalize(parent)) throw new Error('The migration backup location is not a safe directory');
  await syncDirectory(root);
  const staging = await fs.mkdtemp(path.join(canonicalParent, '.pending-'));
  let completed = false;
  try {
    await privateDirectory(staging);
    const rootStat = await fs.lstat(root);
    const names = (await fs.readdir(root)).filter(name => name !== '.di-migration-backups').sort(), progress = { records: [], directories: [], bytes: 0, report };
    for (const name of names) await verifiedCopy(path.join(root, name), path.join(staging, name), progress);
    const rootAfter = await fs.lstat(root);
    if (!rootAfter.isDirectory() || rootAfter.isSymbolicLink() || rootStat.mtimeMs !== rootAfter.mtimeMs || (rootStat.mode & 0o777) !== (rootAfter.mode & 0o777) || JSON.stringify((await fs.readdir(root)).filter(name => name !== '.di-migration-backups').sort()) !== JSON.stringify(names)) throw new Error('Local data changed while the migration backup was being made');
    for (const record of progress.records) {
      const stat = await fs.lstat(record.source);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== record.size || stat.mtimeMs !== record.mtimeMs || (stat.mode & 0o777) !== record.mode || await digest(record.source) !== record.hash) throw new Error('Local data changed while the migration backup was being made');
    }
    for (const record of progress.directories) {
      const stat = await fs.lstat(record.source);
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mtimeMs !== record.mtimeMs || (stat.mode & 0o777) !== record.mode || JSON.stringify((await fs.readdir(record.source)).sort()) !== JSON.stringify(record.names)) throw new Error('Local data changed while the migration backup was being made');
    }
    const rootFinal = await fs.lstat(root);
    if (!rootFinal.isDirectory() || rootFinal.isSymbolicLink() || rootStat.mtimeMs !== rootFinal.mtimeMs || (rootStat.mode & 0o777) !== (rootFinal.mode & 0o777) || JSON.stringify((await fs.readdir(root)).filter(name => name !== '.di-migration-backups').sort()) !== JSON.stringify(names)) throw new Error('Local data changed while the migration backup was being made');
    const destination = path.join(canonicalParent, `backup-${randomUUID()}`);
    await syncDirectory(staging);
    await fs.rename(staging, destination);
    await syncDirectory(canonicalParent);
    completed = true;
    return destination;
  } finally {
    if (!completed) {
      // Only the freshly-created incomplete backup may be removed.
      const actual = await fs.realpath(staging).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (actual && normalize(path.dirname(actual)) === normalize(canonicalParent) && path.basename(actual).startsWith('.pending-')) {
        await fs.rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  }
}

/** Recheck a completed private backup against the still-quiescent data. */
export async function verifyMigrationBackup(dataDirectory, backupDirectory) {
  const root = await fs.realpath(dataDirectory), backup = await fs.realpath(backupDirectory);
  const expectedParent = path.join(root, '.di-migration-backups');
  const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
  if (normalize(path.dirname(backup)) !== normalize(expectedParent) || !/^backup-[0-9a-f-]{36}$/u.test(path.basename(backup))) throw new Error('The migration backup location is invalid');
  const compare = async (source, copy, top = false) => {
    const [original, saved] = await Promise.all([fs.lstat(source), fs.lstat(copy)]);
    if (original.isSymbolicLink() || saved.isSymbolicLink()) throw new Error('Migration backup cannot include symbolic links');
    if (original.isDirectory() && saved.isDirectory()) {
      if (!top && process.platform !== 'win32' && (original.mode & 0o777) !== (saved.mode & 0o777)) throw new Error('Local data changed after the migration backup was made');
      const sourceNames = (await fs.readdir(source)).filter(name => !top || name !== '.di-migration-backups').sort();
      const copyNames = (await fs.readdir(copy)).sort();
      if (JSON.stringify(sourceNames) !== JSON.stringify(copyNames)) throw new Error('Local data changed after the migration backup was made');
      for (const name of sourceNames) await compare(path.join(source, name), path.join(copy, name));
      const after = await fs.lstat(source);
      if (!after.isDirectory() || after.isSymbolicLink() || after.mtimeMs !== original.mtimeMs || (after.mode & 0o777) !== (original.mode & 0o777) || JSON.stringify((await fs.readdir(source)).filter(name => !top || name !== '.di-migration-backups').sort()) !== JSON.stringify(sourceNames)) throw new Error('Local data changed after the migration backup was made');
      return;
    }
    if (!original.isFile() || !saved.isFile() || original.size !== saved.size || (process.platform !== 'win32' && (original.mode & 0o777) !== (saved.mode & 0o777))) throw new Error('Local data changed after the migration backup was made');
    const [sourceHash, savedHash, after] = await Promise.all([digest(source), digest(copy), fs.lstat(source)]);
    if (!after.isFile() || after.isSymbolicLink() || original.size !== after.size || original.mtimeMs !== after.mtimeMs || (original.mode & 0o777) !== (after.mode & 0o777) || sourceHash !== savedHash) throw new Error('Local data changed after the migration backup was made');
  };
  await compare(root, backup, true);
}
