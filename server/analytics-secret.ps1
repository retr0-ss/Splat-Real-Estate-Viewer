# Windows DPAPI ile analiz hash secretini olusturur, korur ve durumunu denetler.

param(
  [ValidateSet("ensure", "status")]
  [string]$Command = "status",

  [string]$RecordPath = ""
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.Security

$rootDir = Split-Path $PSScriptRoot -Parent
if (-not $RecordPath) {
  $RecordPath = Join-Path $rootDir "storage\analytics-hash.dpapi.json"
}
$RecordPath = [System.IO.Path]::GetFullPath($RecordPath)
$recordDir = Split-Path $RecordPath -Parent
$dpapiEntropy = [System.Text.Encoding]::UTF8.GetBytes("splat-viewer:analytics-hmac-sha256:v1")

function Get-AllowedSecurityIdentifiers {
  return @(
    [System.Security.Principal.WindowsIdentity]::GetCurrent().User,
    [System.Security.Principal.SecurityIdentifier]::new("S-1-5-18"),
    [System.Security.Principal.SecurityIdentifier]::new("S-1-5-32-544")
  )
}

function Test-RestrictedFileAcl {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Path
  )

  $acl = Get-Acl -LiteralPath $Path
  if (-not $acl.AreAccessRulesProtected) {
    return $false
  }

  $allowed = [System.Collections.Generic.HashSet[string]]::new(
    [System.StringComparer]::OrdinalIgnoreCase
  )
  foreach ($identity in Get-AllowedSecurityIdentifiers) {
    [void]$allowed.Add($identity.Value)
  }

  $rules = $acl.GetAccessRules(
    $true,
    $true,
    [System.Security.Principal.SecurityIdentifier]
  )
  foreach ($rule in $rules) {
    if (
      $rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow -and
      -not $allowed.Contains($rule.IdentityReference.Value)
    ) {
      return $false
    }
  }
  return $true
}

function Protect-SecretFile {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Path
  )

  $acl = New-Object System.Security.AccessControl.FileSecurity
  $acl.SetAccessRuleProtection($true, $false)
  $fullControl = [System.Security.AccessControl.FileSystemRights]::FullControl
  $allow = [System.Security.AccessControl.AccessControlType]::Allow
  foreach ($identity in Get-AllowedSecurityIdentifiers) {
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
      $identity,
      $fullControl,
      $allow
    )
    [void]$acl.AddAccessRule($rule)
  }

  Set-Acl -LiteralPath $Path -AclObject $acl
  if (-not (Test-RestrictedFileAcl $Path)) {
    throw "Analytics secret dosya izinleri guvenli hale getirilemedi."
  }
}

function Read-SecretSummary {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Path
  )

  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    return [pscustomobject]@{
      exists = $false
      valid = $false
      recordPath = $Path
    }
  }

  $record = Get-Content -Raw -LiteralPath $Path | ConvertFrom-Json
  if (
    [int]$record.version -ne 1 -or
    [string]$record.provider -ne "windows-dpapi-current-user" -or
    [string]$record.purpose -ne "analytics-hmac-sha256" -or
    [string]$record.payloadEncoding -ne "random-bytes" -or
    -not $record.protectedSecret
  ) {
    throw "Analytics secret kaydi gecersiz."
  }

  $protectedBytes = [Convert]::FromBase64String([string]$record.protectedSecret)
  $plainBytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
    $protectedBytes,
    $dpapiEntropy,
    [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  )

  try {
    if ($plainBytes.Length -lt 32) {
      throw "Analytics secret en az 32 rastgele bayt olmali."
    }
    $hasher = [System.Security.Cryptography.SHA256]::Create()
    $hashBytes = $null
    try {
      $hashBytes = $hasher.ComputeHash($plainBytes)
      $fingerprint = ([BitConverter]::ToString($hashBytes).Replace("-", "").ToLowerInvariant()).Substring(0, 16)
    } finally {
      $hasher.Dispose()
      if ($hashBytes) {
        [Array]::Clear($hashBytes, 0, $hashBytes.Length)
      }
    }

    return [pscustomobject]@{
      exists = $true
      valid = $true
      version = [int]$record.version
      provider = [string]$record.provider
      purpose = [string]$record.purpose
      createdAt = [string]$record.createdAt
      entropyBytes = $plainBytes.Length
      fingerprint = $fingerprint
      aclProtected = Test-RestrictedFileAcl $Path
      recordPath = $Path
    }
  } finally {
    if ($plainBytes) {
      [Array]::Clear($plainBytes, 0, $plainBytes.Length)
    }
    if ($protectedBytes) {
      [Array]::Clear($protectedBytes, 0, $protectedBytes.Length)
    }
  }
}

function New-SecretRecord {
  New-Item -ItemType Directory -Path $recordDir -Force | Out-Null
  $temporaryPath = Join-Path $recordDir (
    ".analytics-hash.$PID.$([guid]::NewGuid().ToString("N")).tmp"
  )
  $randomBytes = New-Object byte[] 48
  $protectedBytes = $null
  $random = [System.Security.Cryptography.RandomNumberGenerator]::Create()

  try {
    $random.GetBytes($randomBytes)
    $protectedBytes = [System.Security.Cryptography.ProtectedData]::Protect(
      $randomBytes,
      $dpapiEntropy,
      [System.Security.Cryptography.DataProtectionScope]::CurrentUser
    )
    $record = [ordered]@{
      version = 1
      provider = "windows-dpapi-current-user"
      purpose = "analytics-hmac-sha256"
      payloadEncoding = "random-bytes"
      createdAt = [DateTime]::UtcNow.ToString("o")
      protectedSecret = [Convert]::ToBase64String($protectedBytes)
    }
    [System.IO.File]::WriteAllText(
      $temporaryPath,
      (($record | ConvertTo-Json -Depth 3) + [Environment]::NewLine),
      [System.Text.UTF8Encoding]::new($false)
    )
    Protect-SecretFile $temporaryPath
    try {
      Move-Item -LiteralPath $temporaryPath -Destination $RecordPath
    } catch {
      if (-not (Test-Path -LiteralPath $RecordPath -PathType Leaf)) {
        throw
      }
    }
  } finally {
    $random.Dispose()
    if ($randomBytes) {
      [Array]::Clear($randomBytes, 0, $randomBytes.Length)
    }
    if ($protectedBytes) {
      [Array]::Clear($protectedBytes, 0, $protectedBytes.Length)
    }
    if (Test-Path -LiteralPath $temporaryPath) {
      Remove-Item -LiteralPath $temporaryPath -Force
    }
  }
}

try {
  switch ($Command) {
    "ensure" {
      if (-not (Test-Path -LiteralPath $RecordPath -PathType Leaf)) {
        New-SecretRecord
      }
      $summary = Read-SecretSummary $RecordPath
      if (-not $summary.aclProtected) {
        Protect-SecretFile $RecordPath
        $summary = Read-SecretSummary $RecordPath
      }
      $summary | ConvertTo-Json -Depth 3
    }
    "status" {
      Read-SecretSummary $RecordPath | ConvertTo-Json -Depth 3
    }
  }
} catch {
  Write-Error $_.Exception.Message
  exit 1
}
