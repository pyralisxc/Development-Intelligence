param([string]$OutputDir = '.package-build/local-windows')
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$out = [IO.Path]::GetFullPath((Join-Path $root $OutputDir))
$bundle = Join-Path $out 'Development-Intelligence-Local'
if (Test-Path $bundle) { Remove-Item -Recurse -Force $bundle }
New-Item -ItemType Directory -Force $bundle, (Join-Path $bundle 'scripts'), (Join-Path $bundle 'runtime'), (Join-Path $bundle 'packaging\windows') | Out-Null
Push-Location $root
try {
  & npm run build
  if ($LASTEXITCODE -ne 0) { throw 'DI build failed.' }
  Copy-Item -Recurse (Join-Path $root 'dist') $bundle
  Copy-Item -Recurse (Join-Path $root 'node_modules') $bundle
  Copy-Item (Join-Path $root 'package.json'), (Join-Path $root 'package-lock.json') $bundle
  $revision = (& git rev-parse HEAD).Trim()
  if ($LASTEXITCODE -ne 0 -or $revision -notmatch '^[0-9a-f]{40}$') { throw 'Could not determine the package source revision.' }
  $track = if ($env:GITHUB_REF -eq 'refs/heads/preview') { 'preview' } elseif ($env:GITHUB_REF -eq 'refs/heads/main') { 'main' } else { 'development' }
  if (& git status --porcelain --untracked-files=normal) { $revision = $null; $track = 'development' }
  $version = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
  $sequence = if ($env:GITHUB_RUN_NUMBER -match '^[0-9]+$') { [long]$env:GITHUB_RUN_NUMBER } else { 0 }
  @{ version = $version; sourceRevision = $revision; track = $track; sequence = $sequence; minimumLauncher = 1; launcherVersion = 1; minimumBootstrap = 1; engineAPI = 1; launcherEngineMin = 1; launcherEngineMax = 1; platform = 'win32'; architecture = 'x64'; data = @{ readMin = 1; readMax = 1; write = 1 } } | ConvertTo-Json | Set-Content (Join-Path $bundle 'release.json') -Encoding utf8
  if (Test-Path (Join-Path $root 'packaging\release-trust.json')) { Copy-Item (Join-Path $root 'packaging\release-trust.json') $bundle }
  Copy-Item (Join-Path $root 'scripts\install-local.mjs'), (Join-Path $root 'scripts\local-legacy-preflight.mjs'), (Join-Path $root 'scripts\local-legacy-data-check.mjs'), (Join-Path $root 'scripts\local-migration-backup.mjs'), (Join-Path $root 'scripts\local-migration-swap.mjs'), (Join-Path $root 'scripts\local-migration.mjs'), (Join-Path $root 'scripts\local-launcher.mjs'), (Join-Path $root 'scripts\local-home.mjs'), (Join-Path $root 'scripts\local-bootstrap.mjs'), (Join-Path $root 'scripts\local-process-guard.mjs'), (Join-Path $root 'scripts\local-release-state.mjs'), (Join-Path $root 'scripts\local-release-verification.mjs'), (Join-Path $root 'scripts\local-release-download.mjs'), (Join-Path $root 'scripts\local-release-prepare.mjs'), (Join-Path $root 'scripts\local-release-apply.mjs'), (Join-Path $root 'scripts\local-release-probe.mjs'), (Join-Path $root 'scripts\local-release-task.mjs'), (Join-Path $root 'scripts\local-uninstall-helper.mjs'), (Join-Path $root 'scripts\run-oss-understanding.mjs'), (Join-Path $root 'scripts\node-test-events-reporter.mjs') (Join-Path $bundle 'scripts')
  Copy-Item (Get-Command node).Source (Join-Path $bundle 'runtime\node.exe')
  Copy-Item (Join-Path $PSScriptRoot 'Install-Local.ps1'), (Join-Path $PSScriptRoot 'Install-Local.cmd') $bundle
  $zip = Join-Path $out 'Development-Intelligence-Local-win-x64.zip'
  if (Test-Path $zip) { Remove-Item $zip }
  Compress-Archive -Path $bundle -DestinationPath $zip -CompressionLevel Optimal
  $setup = Join-Path $out 'Development-Intelligence-Local-Setup-UNSIGNED.exe'
  $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
  & $compiler /nologo /target:exe '/reference:System.IO.Compression.dll' "/resource:$zip,DI_LOCAL_PACKAGE" "/out:$setup" (Join-Path $PSScriptRoot 'LocalSetup.cs')
  if ($LASTEXITCODE -ne 0) { throw 'Local setup bootstrap compilation failed.' }
  Write-Host "Local Windows package: $zip"
  Write-Host "Unsigned local setup for testing: $setup"
} finally { Pop-Location }
