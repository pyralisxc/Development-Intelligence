import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, symlink, unlink, stat, rm, chmod } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createMigrationBackup, verifyMigrationBackup } from './local-migration-backup.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'di-migration-backup-'));
try {
  const data = path.join(root, 'data');
  await assert.rejects(createMigrationBackup(path.parse(root).root), /filesystem root/);
  await mkdir(path.join(data, 'source-graphs'), { recursive: true });
  await mkdir(path.join(data, 'account'));
  await writeFile(path.join(data, 'source-graphs', 'graph'), 'retained graph');
  await writeFile(path.join(data, 'account', 'link'), 'fixture credential', { mode: 0o600 });
  if (process.platform === 'win32') {
    const script = `$file=[Environment]::GetEnvironmentVariable('DI_CHECK_SOURCE'); $acl=[IO.File]::GetAccessControl($file); $everyone=[Security.Principal.SecurityIdentifier]::new([Security.Principal.WellKnownSidType]::WorldSid,$null); $rule=[Security.AccessControl.FileSystemAccessRule]::new($everyone,[Security.AccessControl.FileSystemRights]::Read,[Security.AccessControl.AccessControlType]::Allow); [void]$acl.AddAccessRule($rule); [IO.File]::SetAccessControl($file,$acl)`;
    const broadened = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { env: { ...process.env, DI_CHECK_SOURCE: path.join(data, 'account', 'link') }, encoding: 'utf8', windowsHide: true });
    assert.equal(broadened.status, 0, broadened.stderr);
  }
  const first = await createMigrationBackup(data);
  assert.equal(await readFile(path.join(first, 'source-graphs', 'graph'), 'utf8'), 'retained graph');
  assert.equal(await readFile(path.join(first, 'account', 'link'), 'utf8'), 'fixture credential');
  assert.equal(await readFile(path.join(data, 'account', 'link'), 'utf8'), 'fixture credential');
  await verifyMigrationBackup(data, first);
  await writeFile(path.join(data, 'source-graphs', 'graph'), 'changed graph');
  await assert.rejects(verifyMigrationBackup(data, first), /Local data changed/);
  await writeFile(path.join(data, 'source-graphs', 'graph'), 'retained graph');
  await verifyMigrationBackup(data, first);
  if (process.platform === 'win32') {
    const script = `$root=[Environment]::GetEnvironmentVariable('DI_CHECK_BACKUP'); $acl=[IO.Directory]::GetAccessControl($root); $childAcl=[IO.Directory]::GetAccessControl([IO.Path]::Combine($root,'account')); $fileAcl=[IO.File]::GetAccessControl([IO.Path]::Combine($root,'account','link')); $me=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $system='S-1-5-18'; $ids=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }); $childIds=@($childAcl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }); $fileIds=@($fileAcl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }); if (-not $acl.AreAccessRulesProtected -or @($ids + $childIds + $fileIds | Where-Object { $_ -ne $me -and $_ -ne $system }).Count -gt 0) { exit 1 }`;
    const checked = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { env: { ...process.env, DI_CHECK_BACKUP: first }, encoding: 'utf8', windowsHide: true });
    assert.equal(checked.status, 0, checked.stderr);
  } else assert.equal((await stat(first)).mode & 0o777, 0o700);
  const second = await createMigrationBackup(data);
  assert.notEqual(first, second);
  await assert.rejects(stat(path.join(second, '.di-migration-backups')), { code: 'ENOENT' });
  await assert.rejects(createMigrationBackup(data, async () => { throw new Error('cancelled'); }), /cancelled/);
  assert.equal(await readFile(path.join(data, 'account', 'link'), 'utf8'), 'fixture credential');
  await assert.rejects(createMigrationBackup(data, async progress => {
    if (progress.files === 2) await writeFile(path.join(data, 'source-graphs', 'graph'), 'changed while copying');
  }), /Local data changed/);
  await writeFile(path.join(data, 'source-graphs', 'graph'), 'retained graph');
  const lateFile = path.join(data, 'account', 'late-file');
  await assert.rejects(createMigrationBackup(data, async progress => {
    if (progress.files === 2) await writeFile(lateFile, 'late');
  }), /Local data changed/);
  await unlink(lateFile);
  const readOnly = path.join(data, 'z-read-only');
  await writeFile(readOnly, 'retain'); await chmod(readOnly, 0o444);
  try { await assert.rejects(createMigrationBackup(data, async progress => { if (progress.files === 3) throw new Error('cancelled'); }), /cancelled/); }
  finally { await chmod(readOnly, 0o600); }
  const outside = path.join(root, 'outside'); await mkdir(outside); await writeFile(path.join(outside, 'sentinel'), 'untouched');
  const link = path.join(data, 'unsafe-link');
  await symlink(outside, link, 'junction');
  try { await assert.rejects(createMigrationBackup(data), /symbolic links/); }
  finally { await unlink(link); }
  const otherData = path.join(root, 'other-data'); await mkdir(otherData);
  const linkedParent = path.join(otherData, '.di-migration-backups');
  await symlink(outside, linkedParent, 'junction');
  try { await assert.rejects(createMigrationBackup(otherData), /safe directory/); }
  finally { await unlink(linkedParent); }
  assert.equal(await readFile(path.join(outside, 'sentinel'), 'utf8'), 'untouched');
  const entries = await readdir(path.join(data, '.di-migration-backups'));
  assert.equal(entries.filter(name => name.startsWith('backup-')).length, 2);
  assert.equal(entries.some(name => name.startsWith('.pending-')), false);
  console.log('Migration backup is private, verified, excludes previous backups, and refuses links.');
} finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
