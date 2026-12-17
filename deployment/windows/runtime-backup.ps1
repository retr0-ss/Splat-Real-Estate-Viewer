# Windows production veritabani yedek ve restore-check islemlerini zamanlanabilir kilifla calistirir.

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot "runtime-common.ps1")

$config = Get-SplatProductionConfig
$root = [string]$config.installRoot
$storage = Join-Path $root "shared\storage"
$backupDir = Join-Path $storage "postgres-backups"
$activityLog = Join-Path $storage "logs\windows-backup-runtime.log"
$recordPath = Join-Path $storage "postgres-app.dpapi.json"
$record = Get-Content -Raw -LiteralPath $recordPath | ConvertFrom-Json
$password = $null
$temporaryPath = ""

try {
  $password = Read-SplatMachineSecret -Path $recordPath
  $env:PGPASSWORD = $password
  New-Item -ItemType Directory -Path $backupDir -Force | Out-Null

  $createdAt = [DateTimeOffset]::UtcNow
  $id = "$($createdAt.ToString("yyyyMMddTHHmmssfffZ"))-postgres-win"
  $dumpPath = Join-Path $backupDir "$id.dump"
  $temporaryPath = "$dumpPath.tmp"
  $pgDump = Join-Path ([string]$config.postgresBin) "pg_dump.exe"
  $pgRestore = Join-Path ([string]$config.postgresBin) "pg_restore.exe"
  $arguments = @(
    "--format=custom",
    "--compress=6",
    "--no-owner",
    "--no-acl",
    "--schema=splat_app",
    "--file=$temporaryPath",
    "--host=$([string]$record.host)",
    "--port=$([string]$record.port)",
    "--username=$([string]$record.role)",
    "--no-password",
    [string]$record.database
  )

  & $pgDump @arguments 2>> $activityLog
  if ($LASTEXITCODE -ne 0) {
    throw "pg_dump basarisiz oldu: $LASTEXITCODE"
  }
  $listing = @(& $pgRestore --list $temporaryPath 2>&1)
  if (
    $LASTEXITCODE -ne 0 -or
    ($listing -join "`n") -notmatch "SCHEMA.+splat_app"
  ) {
    throw "Olusturulan PostgreSQL yedegi dogrulanamadi."
  }

  Move-Item -LiteralPath $temporaryPath -Destination $dumpPath -Force
  $dump = Get-Item -LiteralPath $dumpPath
  [ordered]@{
    schemaVersion = 1
    id = $id
    createdAt = $createdAt.ToString("o")
    database = [string]$record.database
    format = "postgres-custom"
    dumpFile = "$id.dump"
    sizeBytes = $dump.Length
    sha256 = (
      Get-FileHash -LiteralPath $dumpPath -Algorithm SHA256
    ).Hash.ToLowerInvariant()
  } | ConvertTo-Json | Set-Content `
    -LiteralPath (Join-Path $backupDir "$id.json") `
    -Encoding UTF8

  $manifests = Get-ChildItem -LiteralPath $backupDir -Filter "*.json" -File |
    Sort-Object LastWriteTimeUtc -Descending
  foreach ($expired in $manifests | Select-Object -Skip 30) {
    $expiredId = [IO.Path]::GetFileNameWithoutExtension($expired.Name)
    Remove-Item -LiteralPath $expired.FullName -Force
    Remove-Item `
      -LiteralPath (Join-Path $backupDir "$expiredId.dump") `
      -Force `
      -ErrorAction SilentlyContinue
  }

  Write-SplatRuntimeLog `
    -Path $activityLog `
    -Message "PostgreSQL yedegi tamamlandi: $id"
} catch {
  if ($temporaryPath) {
    Remove-Item -LiteralPath $temporaryPath -Force -ErrorAction SilentlyContinue
  }
  Write-SplatRuntimeLog `
    -Path $activityLog `
    -Message "PostgreSQL yedek hatasi: $($_.Exception.Message)"
  throw
} finally {
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
  $password = $null
}
