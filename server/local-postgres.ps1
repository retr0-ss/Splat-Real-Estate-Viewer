# Yerel PostgreSQL gelistirme servisinin baslatma, durdurma ve durum islemlerini yonetir.

param(
  [ValidateSet("start", "status", "verify", "mirror")]
  [string]$Command = "start"
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Security

$rootDir = Split-Path $PSScriptRoot -Parent
$recordPath = Join-Path $rootDir "storage\postgres-app.dpapi.json"
$analyticsRecordPath = Join-Path $rootDir "storage\analytics-hash.dpapi.json"
$analyticsDpapiEntropy = [System.Text.Encoding]::UTF8.GetBytes("splat-viewer:analytics-hmac-sha256:v1")
if (-not (Test-Path $recordPath)) {
  throw "PostgreSQL uygulama kimlik kaydi bulunamadi: $recordPath"
}

$record = Get-Content -Raw $recordPath | ConvertFrom-Json
$protectedBytes = [Convert]::FromBase64String($record.protectedSecret)
$plainBytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
  $protectedBytes,
  $null,
  [System.Security.Cryptography.DataProtectionScope]::CurrentUser
)
$password = [System.Text.Encoding]::UTF8.GetString($plainBytes)
$encodedPassword = [System.Uri]::EscapeDataString($password)
$env:DATABASE_URL = "postgresql://$($record.role):$encodedPassword@$($record.host):$($record.port)/$($record.database)"
$env:DATABASE_SSL = "disable"

$analyticsPlainBytes = $null
$analyticsSecret = $null
try {
  if ($Command -eq "start") {
    if (-not (Test-Path -LiteralPath $analyticsRecordPath -PathType Leaf)) {
      throw "Kalici analytics secret bulunamadi. Once `npm run analytics:secret:ensure` calistir."
    }
    $analyticsRecord = Get-Content -Raw -LiteralPath $analyticsRecordPath | ConvertFrom-Json
    if (
      [int]$analyticsRecord.version -ne 1 -or
      [string]$analyticsRecord.provider -ne "windows-dpapi-current-user" -or
      [string]$analyticsRecord.purpose -ne "analytics-hmac-sha256" -or
      [string]$analyticsRecord.payloadEncoding -ne "random-bytes" -or
      -not $analyticsRecord.protectedSecret
    ) {
      throw "Analytics secret kaydi gecersiz."
    }
    $analyticsProtectedBytes = [Convert]::FromBase64String([string]$analyticsRecord.protectedSecret)
    try {
      $analyticsPlainBytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
        $analyticsProtectedBytes,
        $analyticsDpapiEntropy,
        [System.Security.Cryptography.DataProtectionScope]::CurrentUser
      )
    } finally {
      if ($analyticsProtectedBytes) {
        [Array]::Clear($analyticsProtectedBytes, 0, $analyticsProtectedBytes.Length)
      }
    }
    if ($analyticsPlainBytes.Length -lt 32) {
      throw "Analytics secret en az 32 rastgele bayt olmali."
    }
    $analyticsSecret = [Convert]::ToBase64String($analyticsPlainBytes)
    $env:ANALYTICS_HASH_SECRET = $analyticsSecret
  }

  switch ($Command) {
    "start" {
      $env:DATA_BACKEND = "postgres"
      & node (Join-Path $PSScriptRoot "server.mjs")
    }
    "status" {
      & node (Join-Path $PSScriptRoot "database-cli.mjs") status
    }
    "verify" {
      & node (Join-Path $PSScriptRoot "database-cli.mjs") verify
    }
    "mirror" {
      & node (Join-Path $PSScriptRoot "database-cli.mjs") mirror
    }
  }

  if ($LASTEXITCODE -ne 0) {
    throw "PostgreSQL yerel komutu basarisiz oldu: $Command"
  }
} finally {
  Remove-Item Env:ANALYTICS_HASH_SECRET -ErrorAction SilentlyContinue
  Remove-Item Env:DATA_BACKEND -ErrorAction SilentlyContinue
  Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue
  Remove-Item Env:DATABASE_SSL -ErrorAction SilentlyContinue
  $password = $null
  $encodedPassword = $null
  $analyticsSecret = $null
  if ($plainBytes) {
    [Array]::Clear($plainBytes, 0, $plainBytes.Length)
  }
  if ($analyticsPlainBytes) {
    [Array]::Clear($analyticsPlainBytes, 0, $analyticsPlainBytes.Length)
  }
  $plainBytes = $null
  $analyticsPlainBytes = $null
}
