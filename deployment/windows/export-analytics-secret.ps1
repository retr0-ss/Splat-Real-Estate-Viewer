# DPAPI ile korunan analiz secretini yetkili kurulum sureci icin disari aktarir.

param(
  [Parameter(Mandatory = $true)]
  [string]$RecordPath
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.Security

$entropy = [System.Text.Encoding]::UTF8.GetBytes(
  "splat-viewer:analytics-hmac-sha256:v1"
)
$protectedBytes = $null
$plainBytes = $null

try {
  if (-not (Test-Path -LiteralPath $RecordPath -PathType Leaf)) {
    throw "Analytics secret kaydi bulunamadi."
  }

  $record = Get-Content -Raw -LiteralPath $RecordPath | ConvertFrom-Json
  if (
    [int]$record.version -ne 1 -or
    [string]$record.provider -ne "windows-dpapi-current-user" -or
    [string]$record.purpose -ne "analytics-hmac-sha256" -or
    -not $record.protectedSecret
  ) {
    throw "Analytics secret kaydi tasinabilir formatta degil."
  }

  $protectedBytes = [Convert]::FromBase64String(
    [string]$record.protectedSecret
  )
  $plainBytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
    $protectedBytes,
    $entropy,
    [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  )
  if ($plainBytes.Length -lt 32) {
    throw "Analytics secret en az 32 bayt olmali."
  }

  [pscustomobject]@{
    schemaVersion = 1
    secretBase64 = [Convert]::ToBase64String($plainBytes)
    fingerprint = (
      [BitConverter]::ToString(
        [System.Security.Cryptography.SHA256]::Create().ComputeHash($plainBytes)
      ).Replace("-", "").ToLowerInvariant().Substring(0, 16)
    )
  } | ConvertTo-Json -Compress
} finally {
  if ($protectedBytes) {
    [Array]::Clear($protectedBytes, 0, $protectedBytes.Length)
  }
  if ($plainBytes) {
    [Array]::Clear($plainBytes, 0, $plainBytes.Length)
  }
}
