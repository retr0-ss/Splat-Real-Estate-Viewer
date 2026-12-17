# Node viewer surecini production ortamiyla baslatir ve cikis durumunu loglar.

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot "runtime-common.ps1")

$config = Get-SplatProductionConfig
$root = [string]$config.installRoot
$current = Join-Path $root "current"
$storage = Join-Path $root "shared\storage"
$logs = Join-Path $storage "logs"
$activityLog = Join-Path $logs "windows-viewer-runtime.log"
$appRecordPath = Join-Path $storage "postgres-app.dpapi.json"
$analyticsRecordPath = Join-Path $storage "analytics-hash.dpapi.json"
$analyticsEntropy = [System.Text.Encoding]::UTF8.GetBytes(
  "splat-viewer:analytics-hmac-sha256:v1"
)
$delaySeconds = 5

while ($true) {
  $databasePassword = $null
  $analyticsSecret = $null
  try {
    $appRecord = Get-Content -Raw -LiteralPath $appRecordPath |
      ConvertFrom-Json
    $databasePassword = Read-SplatMachineSecret -Path $appRecordPath
    $analyticsSecret = Read-SplatMachineSecret `
      -Path $analyticsRecordPath `
      -Entropy $analyticsEntropy
    $encodedPassword = [Uri]::EscapeDataString($databasePassword)

    $env:NODE_ENV = "production"
    $env:HOST = "127.0.0.1"
    $env:PORT = [string]$config.port
    $env:PUBLIC_ORIGIN = [string]$config.publicOrigin
    $env:TRUST_PROXY = "loopback"
    $env:DATA_BACKEND = "postgres"
    $env:DATABASE_URL = (
      "postgresql://$([string]$appRecord.role):$encodedPassword@" +
      "$([string]$appRecord.host):$([string]$appRecord.port)/" +
      "$([string]$appRecord.database)"
    )
    $env:DATABASE_SSL = "disable"
    $env:ANALYTICS_HASH_SECRET = $analyticsSecret
    $env:ANALYTICS_CLEAN_RETENTION_DAYS = "730"
    $env:ANALYTICS_SUSPICIOUS_RETENTION_DAYS = "90"
    $env:ANALYTICS_AUDIT_RETENTION_DAYS = "180"

    Write-SplatRuntimeLog -Path $activityLog -Message "Viewer baslatiliyor."
    Push-Location $current
    try {
      & ([string]$config.nodePath) "server\server.mjs" `
        1>> (Join-Path $logs "viewer.out.log") `
        2>> (Join-Path $logs "viewer.err.log")
      $exitCode = $LASTEXITCODE
    } finally {
      Pop-Location
    }
    Write-SplatRuntimeLog `
      -Path $activityLog `
      -Message "Viewer kapandi. Kod: $exitCode"
  } catch {
    Write-SplatRuntimeLog `
      -Path $activityLog `
      -Message "Viewer hatasi: $($_.Exception.Message)"
  } finally {
    foreach ($name in @(
      "NODE_ENV",
      "HOST",
      "PORT",
      "PUBLIC_ORIGIN",
      "TRUST_PROXY",
      "DATA_BACKEND",
      "DATABASE_URL",
      "DATABASE_SSL",
      "ANALYTICS_HASH_SECRET",
      "ANALYTICS_CLEAN_RETENTION_DAYS",
      "ANALYTICS_SUSPICIOUS_RETENTION_DAYS",
      "ANALYTICS_AUDIT_RETENTION_DAYS"
    )) {
      Remove-Item "Env:$name" -ErrorAction SilentlyContinue
    }
    $databasePassword = $null
    $analyticsSecret = $null
  }

  Start-Sleep -Seconds $delaySeconds
  $delaySeconds = [Math]::Min($delaySeconds * 2, 60)
}
