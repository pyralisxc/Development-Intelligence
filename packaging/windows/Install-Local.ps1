param(
  [string]$RepoPath,
  [string]$Project,
  [string]$InstallDir,
  [string]$DataDir,
  [string]$ScratchDir,
  [string]$DesktopDir,
  [int]$Retain = 0,
  [int]$CacheSize = -1,
  [int]$GraphWorkerHeapMB = 0,
  [int]$ScipHeapMB = 0,
  [int]$Port = 0,
  [switch]$SkipInitialBuild,
  [switch]$Versioned,
  [switch]$MigrationPreflight,
  [switch]$Migrate,
  [switch]$RecoverMigration,
  [switch]$ConfirmQuiescent,
  [switch]$NoRegistration,
  [switch]$NonInteractive
)
$ErrorActionPreference = 'Stop'
$bundle = if (Test-Path (Join-Path $PSScriptRoot 'scripts\install-local.mjs')) { $PSScriptRoot } else { Split-Path -Parent (Split-Path -Parent $PSScriptRoot) }
$node = Join-Path $bundle 'runtime\node.exe'
$installer = Join-Path $bundle 'scripts\install-local.mjs'
if (@($MigrationPreflight, $Migrate, $RecoverMigration | Where-Object { $_ }).Count -gt 1) { throw 'Choose one migration operation.' }
if ($Migrate -and -not $ConfirmQuiescent) {
  if ($NonInteractive) { throw 'Close DI on every computer using this data directory, then provide -ConfirmQuiescent.' }
  Write-Host 'Close DI on every computer using this data directory. Migration cannot check other computers.'
  if ((Read-Host 'Type MIGRATE to confirm') -cne 'MIGRATE') { throw 'Migration was cancelled; nothing was changed.' }
  $ConfirmQuiescent = $true
}
if (-not $NonInteractive -and -not $MigrationPreflight -and -not $Migrate -and -not $RecoverMigration) {
  if (-not $InstallDir) { $InstallDir = Read-Host 'Install directory (Enter uses Local AppData)' }
  if (-not $DataDir) { $DataDir = Read-Host 'Graph data directory (Enter uses Local AppData)' }
  if (-not $ScratchDir) { $ScratchDir = Read-Host 'Scratch directory (Enter uses the graph data directory)' }
  if (-not $Retain) { $value = Read-Host 'Graph generations to retain (Enter keeps the default)'; if ($value) { $Retain = [int]$value } }
  if ($CacheSize -lt 0) { $value = Read-Host 'Graphs to cache in memory, 0 disables cache (Enter keeps the default)'; if ($value) { $CacheSize = [int]$value } }
  if (-not $Port) { $value = Read-Host 'Workbench port (Enter keeps the default)'; if ($value) { $Port = [int]$value } }
}
$arguments = @($installer)
if ($Versioned -or $MigrationPreflight -or $Migrate) { $arguments += '--versioned' }
if ($MigrationPreflight) { $arguments += '--migration-preflight' }
if ($Migrate) { $arguments += @('--migrate', '--confirm-quiescent') }
if ($RecoverMigration) { $arguments += '--recover-migration' }
if ($NoRegistration) { $arguments += '--no-registration' }
if ($RepoPath) { $arguments += @('--repo-path', $RepoPath) }
if ($Retain) { $arguments += @('--retain', "$Retain") }
if ($GraphWorkerHeapMB) { $arguments += @('--graph-worker-heap-mb', "$GraphWorkerHeapMB") }
if ($ScipHeapMB) { $arguments += @('--scip-heap-mb', "$ScipHeapMB") }
if ($CacheSize -ge 0) { $arguments += @('--cache-size', "$CacheSize") }
if ($Port) { $arguments += @('--port', "$Port") }
if ($Project) { $arguments += @('--project', $Project) }
if ($InstallDir) { $arguments += @('--install-dir', $InstallDir) }
if ($DataDir) { $arguments += @('--data-dir', $DataDir) }
if ($ScratchDir) { $arguments += @('--scratch-dir', $ScratchDir) }
if ($DesktopDir) { $arguments += @('--desktop-dir', $DesktopDir) }
$previousPreference = $ErrorActionPreference
try { $ErrorActionPreference = 'Continue'; $result = & $node @arguments; $exitCode = $LASTEXITCODE }
finally { $ErrorActionPreference = $previousPreference }
if ($exitCode -ne 0) { throw "Local installation failed (exit $exitCode)." }
$result | ForEach-Object { Write-Host $_ }
if ($MigrationPreflight -or $RecoverMigration) { return }
$installed = ($result -join "`n") | ConvertFrom-Json
if ($Migrate) { Write-Host 'Migration completed. The previous installation and a private data backup have been retained.'; return }
if ($RepoPath -and -not $SkipInitialBuild) {
  Write-Host 'Building the current local files. This may take time for a large repository.'
  & $installed.launcher build
  if ($LASTEXITCODE -ne 0) { throw "Initial graph build failed (exit $LASTEXITCODE). The installation remains available; run the reported launcher with build to retry." }
}
Write-Host 'Open Development Intelligence Local from the Start menu, or run the reported di-local.cmd launcher.'
