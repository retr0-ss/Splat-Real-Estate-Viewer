# Windows runtime scriptlerinin ortak yol, log ve ortam okuma yardimcilarini saglar.

Set-StrictMode -Version Latest
Add-Type -AssemblyName System.Security

function Get-SplatProductionConfig {
  param(
    [string]$Path = "$env:ProgramData\SplatViewer\production-config.json"
  )

  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    throw "Production config bulunamadi: $Path"
  }
  $config = Get-Content -Raw -LiteralPath $Path | ConvertFrom-Json
  if (
    [int]$config.schemaVersion -ne 1 -or
    -not $config.installRoot -or
    -not $config.nodePath -or
    -not $config.publicOrigin
  ) {
    throw "Production config gecersiz."
  }
  return $config
}

function Read-SplatMachineSecret {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Path,

    [byte[]]$Entropy = $null
  )

  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    throw "Secret kaydi bulunamadi: $Path"
  }
  $record = Get-Content -Raw -LiteralPath $Path | ConvertFrom-Json
  if (
    [int]$record.version -ne 1 -or
    [string]$record.provider -ne "windows-dpapi-local-machine" -or
    -not $record.protectedSecret
  ) {
    throw "Secret kaydi gecersiz: $Path"
  }

  $protectedBytes = [Convert]::FromBase64String(
    [string]$record.protectedSecret
  )
  $plainBytes = $null
  try {
    $plainBytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
      $protectedBytes,
      $Entropy,
      [System.Security.Cryptography.DataProtectionScope]::LocalMachine
    )
    return [System.Text.Encoding]::UTF8.GetString($plainBytes)
  } finally {
    if ($protectedBytes) {
      [Array]::Clear($protectedBytes, 0, $protectedBytes.Length)
    }
    if ($plainBytes) {
      [Array]::Clear($plainBytes, 0, $plainBytes.Length)
    }
  }
}

function Write-SplatRuntimeLog {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Path,

    [Parameter(Mandatory = $true)]
    [string]$Message
  )

  $directory = Split-Path -Parent $Path
  New-Item -ItemType Directory -Path $directory -Force | Out-Null
  $line = "$([DateTimeOffset]::UtcNow.ToString("o")) $Message"
  Add-Content -LiteralPath $Path -Value $line -Encoding UTF8
}
