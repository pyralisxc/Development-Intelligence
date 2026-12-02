import assert from 'node:assert/strict';
import { createWriteStream } from 'node:fs';
import { access, copyFile, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import os from 'node:os';
import path from 'node:path';
import yazl from 'yazl';

if (process.platform !== 'win32') { console.log('Windows setup checks require Windows.'); process.exit(0); }
const tempParent = await realpath(os.tmpdir()), root = await mkdtemp(path.join(tempParent, 'di-setup-check-'));
const csc = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const source = path.resolve('packaging/windows/LocalSetup.cs'), packageRoot = 'Development-Intelligence-Local';
try {
  const scratch = path.join(root, 'scratch'); await mkdir(scratch);
  const sentinel = path.join(root, 'installed.txt');
  const script = `param([switch]$Versioned, [string]$InstallDir, [switch]$NonInteractive, [switch]$MigrationPreflight, [switch]$Migrate, [switch]$RecoverMigration)
$ErrorActionPreference='Stop'
if (-not $Versioned) { exit 19 }
[IO.File]::WriteAllText($env:DI_SETUP_TEST_SENTINEL, $(if ($MigrationPreflight) { 'preflight:' + $InstallDir } elseif ($Migrate) { 'migrate:' + $InstallDir } elseif ($RecoverMigration) { 'recover:' + $InstallDir } else { $InstallDir }))
if ($env:DI_SETUP_TEST_LEAVE -eq '1') { [IO.File]::WriteAllText((Join-Path $PSScriptRoot 'user-created.txt'), 'preserve') }
if ($env:DI_SETUP_TEST_FAIL -eq '1') { exit 17 }
`;
  async function zipFile(name, entries, replace) {
    const file = path.join(root, `${name}.zip`), zip = new yazl.ZipFile();
    for (const entry of entries) zip.addBuffer(Buffer.from(entry.text), entry.name, entry.mode ? { mode: entry.mode } : {});
    zip.end(); await pipeline(zip.outputStream, createWriteStream(file));
    if (replace) {
      let bytes = await readFile(file), from = Buffer.from(replace[0]), to = Buffer.from(replace[1]), offset = 0, count = 0;
      assert.equal(from.length, to.length);
      while ((offset = bytes.indexOf(from, offset)) >= 0) { to.copy(bytes, offset); offset += to.length; count++; }
      assert.equal(count, 2); await writeFile(file, bytes);
    }
    return file;
  }
  function compile(name, zip) {
    const exe = path.join(root, `${name}.exe`);
    const result = spawnSync(csc, ['/nologo', '/target:exe', '/reference:System.IO.Compression.dll', `/resource:${zip},DI_LOCAL_PACKAGE`, `/out:${exe}`, source], { encoding: 'utf8', windowsHide: true, timeout: 120_000 });
    assert.equal(result.status, 0, result.stdout + result.stderr); return exe;
  }
  function run(exe, extra = {}) {
    return spawnSync(exe, ['-NonInteractive', '-InstallDir', 'C:\\example folder\\'], { encoding: 'utf8', windowsHide: true, timeout: 120_000,
      env: { ...process.env, TEMP: scratch, TMP: scratch, DI_SETUP_TEST_SENTINEL: sentinel, ...extra } });
  }
  const deepPath = Array.from({ length: 12 }, (_, index) => `dependency-${String(index).padStart(2, '0')}`).join('/');
  const good = await zipFile('good', [
    { name: `${packageRoot}/Install-Local.ps1`, text: script },
    { name: `${packageRoot}/${deepPath}/module.js`, text: 'long paths work' },
  ]);
  const exe = compile('good', good), success = run(exe);
  assert.equal(success.status, 0, success.stderr); assert.equal(await readFile(sentinel, 'utf8'), 'C:\\example folder\\');
  assert.deepEqual(await readdir(scratch), []);
  await rm(sentinel);
  for (const [choice, expected] of [['2', 'preflight'], ['3', 'migrate'], ['4', 'recover']]) {
    const selected = spawnSync(exe, [], { input: `${choice}\nC:\\existing DI\n`, encoding: 'utf8', windowsHide: true, timeout: 120_000,
      env: { ...process.env, TEMP: scratch, TMP: scratch, DI_SETUP_TEST_SENTINEL: sentinel } });
    assert.equal(selected.status, 0, selected.stderr);
    assert.equal(await readFile(sentinel, 'utf8'), `${expected}:C:\\existing DI`);
    assert.deepEqual(await readdir(scratch), []); await rm(sentinel);
  }
  const cancelled = spawnSync(exe, [], { input: '5\n', encoding: 'utf8', windowsHide: true, timeout: 120_000,
    env: { ...process.env, TEMP: scratch, TMP: scratch, DI_SETUP_TEST_SENTINEL: sentinel } });
  assert.equal(cancelled.status, 0); await assert.rejects(access(sentinel), { code: 'ENOENT' });
  assert.deepEqual(await readdir(scratch), []);
  const failed = run(exe, { DI_SETUP_TEST_FAIL: '1' }); assert.equal(failed.status, 17); assert.deepEqual(await readdir(scratch), []);
  await rm(sentinel);
  const retained = run(exe, { DI_SETUP_TEST_LEAVE: '1' }); assert.equal(retained.status, 0, retained.stderr);
  const [remaining] = await readdir(scratch); assert.ok(remaining && remaining.startsWith('di-setup-'));
  assert.equal(await readFile(path.join(scratch, remaining, packageRoot, 'user-created.txt'), 'utf8'), 'preserve');
  await rm(sentinel);
  const unsafe = await zipFile('unsafe', [{ name: `${packageRoot}/Install-Local.ps1`, text: script }, { name: `${packageRoot}/aa/b`, text: 'unsafe' }], [`${packageRoot}/aa/b`, `${packageRoot}/../b`]);
  const rejected = run(compile('unsafe', unsafe)); assert.notEqual(rejected.status, 0); assert.match(rejected.stderr, /unsafe path/i); await assert.rejects(access(sentinel), { code: 'ENOENT' });
  const duplicate = await zipFile('duplicate', [{ name: `${packageRoot}/Install-Local.ps1`, text: script }, { name: `${packageRoot}/install-local.ps1`, text: script }]);
  const duplicateResult = run(compile('duplicate', duplicate)); assert.notEqual(duplicateResult.status, 0); assert.match(duplicateResult.stderr, /duplicate paths/i); await assert.rejects(access(sentinel), { code: 'ENOENT' });
  const link = await zipFile('link', [{ name: `${packageRoot}/Install-Local.ps1`, text: script }, { name: `${packageRoot}/link`, text: 'target', mode: 0o120777 }]);
  const linkResult = run(compile('link', link)); assert.notEqual(linkResult.status, 0); assert.match(linkResult.stderr, /unsupported entry/i); await assert.rejects(access(sentinel), { code: 'ENOENT' });
  if (process.argv[2] === '--real-package') {
    // Pull-request artifacts identify themselves as development builds. Use a
    // disposable copy with release-shaped metadata to exercise the versioned
    // path; never change or publish the original artifact.
    const archive = path.join(root, 'release-fixture.zip');
    await copyFile(path.resolve(process.argv[3]), archive);
    const fixture = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
$zip = [IO.Compression.ZipFile]::Open($env:DI_SETUP_FIXTURE_ARCHIVE, [IO.Compression.ZipArchiveMode]::Update)
try {
  $entry = $zip.GetEntry('Development-Intelligence-Local/release.json')
  if (-not $entry) { throw 'Package release metadata is missing.' }
  $stream = $entry.Open()
  try {
    $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::UTF8, $true, 1024, $true)
    try { $metadata = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
    $metadata.track = 'preview'; $metadata.sequence = 1; $metadata.sourceRevision = 'a' * 40
    $stream.SetLength(0); $stream.Position = 0
    $writer = [IO.StreamWriter]::new($stream, [Text.UTF8Encoding]::new($false), 1024, $true)
    try { $writer.Write(($metadata | ConvertTo-Json -Depth 10)); $writer.Flush() } finally { $writer.Dispose() }
  } finally { $stream.Dispose() }
} finally { $zip.Dispose() }
`], { encoding: 'utf8', windowsHide: true, timeout: 300_000, env: { ...process.env, DI_SETUP_FIXTURE_ARCHIVE: archive } });
    assert.equal(fixture.status, 0, fixture.stderr);
    const actual = compile('real-package', archive);
    const app = path.join(root, 'real-app'), data = path.join(root, 'real-data'), scratchDir = path.join(root, 'real-scratch');
    const installed = spawnSync(actual, ['-NonInteractive', '-NoRegistration', '-InstallDir', app, '-DataDir', data, '-ScratchDir', scratchDir], {
      encoding: 'utf8', windowsHide: true, timeout: 900_000, env: { ...process.env, TEMP: scratch, TMP: scratch },
    });
    assert.equal(installed.status, 0, installed.stderr);
    const state = JSON.parse(await readFile(path.join(app, 'release-state.json'), 'utf8'));
    const settings = JSON.parse(await readFile(path.join(app, 'local-settings.json'), 'utf8'));
    assert.ok(state.current); assert.equal(settings.dataDir, data); assert.equal(settings.scratchDir, scratchDir);
    console.log('The full package with disposable Preview metadata installed through the unsigned setup.');
    const legacy = path.join(root, 'legacy install'), legacyData = path.join(root, 'legacy-data');
    await mkdir(legacy); await mkdir(legacyData);
    await writeFile(path.join(legacy, 'local-settings.json'), JSON.stringify({ installDir: legacy, dataDir: legacyData, scratchDir: path.join(root, 'legacy-scratch') }));
    await writeFile(path.join(legacy, 'sentinel'), 'preserve');
    const inspected = spawnSync(actual, [], { input: `2\n${legacy}\n`, encoding: 'utf8', windowsHide: true, timeout: 900_000,
      env: { ...process.env, TEMP: scratch, TMP: scratch } });
    assert.equal(inspected.status, 0, inspected.stderr);
    assert.match(inspected.stdout, /"migrationAvailable"\s*:\s*true/);
    assert.match(inspected.stdout, /holds no lock/i);
    assert.equal(await readFile(path.join(legacy, 'sentinel'), 'utf8'), 'preserve');
    console.log('The real packaged setup inspected an existing installation without changing it.');
  }
  console.log('Windows setup preserves user-created files, propagates failures, and rejects unsafe archives.');
} finally {
  assert.equal((await realpath(path.dirname(root))).toLowerCase(), tempParent.toLowerCase());
  assert.ok(path.basename(root).startsWith('di-setup-check-'));
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
