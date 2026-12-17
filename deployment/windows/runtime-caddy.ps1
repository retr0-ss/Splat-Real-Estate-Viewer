# Caddy reverse proxy surecini production ortam dosyasiyla arka planda calistirir.

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot "runtime-common.ps1")

$config = Get-SplatProductionConfig
$logs = Join-Path ([string]$config.installRoot) "shared\storage\logs"
$activityLog = Join-Path $logs "windows-caddy-runtime.log"
$caddyLog = Join-Path $logs "caddy-runtime.log"
$delaySeconds = 5

$env:SPLAT_DOMAIN = [string]$config.domain
$env:ACME_EMAIL = [string]$config.acmeEmail
$env:CADDY_ACCESS_LOG = Join-Path $logs "caddy-access.log"
$env:XDG_DATA_HOME = [string]$config.caddyDataRoot
$env:XDG_CONFIG_HOME = [string]$config.caddyDataRoot

while ($true) {
  try {
    Write-SplatRuntimeLog -Path $activityLog -Message "Caddy baslatiliyor."
    & ([string]$config.caddyPath) run `
      --config ([string]$config.caddyfilePath) `
      --adapter caddyfile `
      1>> $caddyLog `
      2>> $caddyLog
    $exitCode = $LASTEXITCODE
    Write-SplatRuntimeLog `
      -Path $activityLog `
      -Message "Caddy kapandi. Kod: $exitCode"
  } catch {
    Write-SplatRuntimeLog `
      -Path $activityLog `
      -Message "Caddy hatasi: $($_.Exception.Message)"
  }

  Start-Sleep -Seconds $delaySeconds
  $delaySeconds = [Math]::Min($delaySeconds * 2, 60)
}
