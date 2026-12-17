# Windows acilisinda viewer servisini log ve durum dosyalariyla arka planda baslatir.

param(
  [ValidateSet("start", "status")]
  [string]$Command = "start"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.Security

$rootDir = Split-Path $PSScriptRoot -Parent
$appRecordPath = Join-Path $rootDir "storage\postgres-app.dpapi.json"
$analyticsRecordPath = Join-Path $rootDir "storage\analytics-hash.dpapi.json"
$analyticsDpapiEntropy = [System.Text.Encoding]::UTF8.GetBytes("splat-viewer:analytics-hmac-sha256:v1")
$serverScript = Join-Path $PSScriptRoot "server.mjs"
$logDir = Join-Path $rootDir "storage\logs"
$runtimeDir = Join-Path $rootDir "storage\runtime"
$supervisorRecordPath = Join-Path $runtimeDir "viewer-supervisor.json"
$activityLog = Join-Path $logDir "viewer-startup.log"
$outputLog = Join-Path $logDir "viewer.out.log"
$errorLog = Join-Path $logDir "viewer.err.log"
$healthUrl = "http://127.0.0.1:4173/api/health"
$maxLogBytes = 5MB

function Rotate-Log {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Path
  )

  if (-not (Test-Path -LiteralPath $Path)) {
    return
  }

  $file = Get-Item -LiteralPath $Path
  if ($file.Length -lt $maxLogBytes) {
    return
  }

  $previous = "$Path.1"
  Remove-Item -LiteralPath $previous -Force -ErrorAction SilentlyContinue
  Move-Item -LiteralPath $Path -Destination $previous
}

function Write-Activity {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Message
  )

  $line = "$([DateTime]::UtcNow.ToString("o")) $Message$([Environment]::NewLine)"
  [System.IO.File]::AppendAllText($activityLog, $line, [System.Text.UTF8Encoding]::new($false))
}

function Get-ViewerHealth {
  try {
    $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 3
    return [pscustomobject]@{
      ok = [bool]$health.ok
      dataBackend = [string]$health.dataBackend
    }
  } catch {
    return [pscustomobject]@{
      ok = $false
      dataBackend = ""
    }
  }
}

function Write-SupervisorRecord {
  $currentProcess = Get-Process -Id $PID -ErrorAction Stop
  $record = [ordered]@{
    version = 1
    processId = $PID
    startTimeFileTimeUtc = $currentProcess.StartTime.ToFileTimeUtc()
    createdAt = [DateTime]::UtcNow.ToString("o")
  }
  $temporaryPath = "$supervisorRecordPath.$PID.tmp"
  $json = $record | ConvertTo-Json

  New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
  try {
    [System.IO.File]::WriteAllText($temporaryPath, $json, [System.Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath $temporaryPath -Destination $supervisorRecordPath -Force
  } finally {
    Remove-Item -LiteralPath $temporaryPath -Force -ErrorAction SilentlyContinue
  }
}

function Remove-SupervisorRecord {
  if (-not (Test-Path -LiteralPath $supervisorRecordPath)) {
    return
  }

  try {
    $record = Get-Content -Raw -LiteralPath $supervisorRecordPath | ConvertFrom-Json
    if ([int]$record.processId -eq $PID) {
      Remove-Item -LiteralPath $supervisorRecordPath -Force
    }
  } catch {
    Write-Activity "Supervisor kaydi temizlenemedi: $($_.Exception.Message)"
  }
}

function Read-DpapiSecretRecord {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Path,

    [byte[]]$OptionalEntropy = $null
  )

  $record = Get-Content -Raw -LiteralPath $Path | ConvertFrom-Json
  if (-not $record.protectedSecret) {
    throw "DPAPI secret kaydi gecersiz: $Path"
  }
  $protectedBytes = [Convert]::FromBase64String([string]$record.protectedSecret)
  try {
    $plainBytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
      $protectedBytes,
      $OptionalEntropy,
      [System.Security.Cryptography.DataProtectionScope]::CurrentUser
    )
    return [pscustomobject]@{
      Record = $record
      PlainBytes = $plainBytes
    }
  } finally {
    if ($protectedBytes) {
      [Array]::Clear($protectedBytes, 0, $protectedBytes.Length)
    }
  }
}

function Get-SecretFingerprint {
  param(
    [Parameter(Mandatory = $true)]
    [byte[]]$SecretBytes
  )

  $hasher = [System.Security.Cryptography.SHA256]::Create()
  $hashBytes = $null
  try {
    $hashBytes = $hasher.ComputeHash($SecretBytes)
    return ([BitConverter]::ToString($hashBytes).Replace("-", "").ToLowerInvariant()).Substring(0, 16)
  } finally {
    $hasher.Dispose()
    if ($hashBytes) {
      [Array]::Clear($hashBytes, 0, $hashBytes.Length)
    }
  }
}

New-Item -ItemType Directory -Path $logDir -Force | Out-Null

if ($Command -eq "status") {
  Get-ViewerHealth | ConvertTo-Json -Depth 3
  exit 0
}

if (-not (Test-Path -LiteralPath $appRecordPath)) {
  throw "PostgreSQL uygulama kimlik kaydi bulunamadi."
}
if (-not (Test-Path -LiteralPath $analyticsRecordPath)) {
  throw "Kalici analytics secret bulunamadi. Once `npm run analytics:secret:ensure` calistir."
}
if (-not (Test-Path -LiteralPath $serverScript)) {
  throw "Viewer sunucu scripti bulunamadi."
}

$health = Get-ViewerHealth
if ($health.ok -and $health.dataBackend -eq "postgres") {
  Write-Activity "Viewer zaten PostgreSQL modunda calisiyor."
  exit 0
}

Rotate-Log $activityLog
Rotate-Log $outputLog
Rotate-Log $errorLog
Write-Activity "Viewer PostgreSQL modunda baslatiliyor."

$databaseSecret = $null
$databasePlainBytes = $null
$analyticsRecord = $null
$analyticsPlainBytes = $null
$databasePassword = $null
$encodedPassword = $null
$analyticsSecret = $null
$analyticsFingerprint = $null
$supervisorRecordWritten = $false
try {
  $databaseSecret = Read-DpapiSecretRecord $appRecordPath
  $databaseRecord = $databaseSecret.Record
  $databasePlainBytes = [byte[]]$databaseSecret.PlainBytes
  foreach ($field in @("host", "port", "database", "role")) {
    if (-not $databaseRecord.$field) {
      throw "PostgreSQL uygulama kaydinda '$field' eksik."
    }
  }

  $analyticsRecord = Read-DpapiSecretRecord $analyticsRecordPath $analyticsDpapiEntropy
  if (
    [int]$analyticsRecord.Record.version -ne 1 -or
    [string]$analyticsRecord.Record.provider -ne "windows-dpapi-current-user" -or
    [string]$analyticsRecord.Record.purpose -ne "analytics-hmac-sha256" -or
    [string]$analyticsRecord.Record.payloadEncoding -ne "random-bytes"
  ) {
    throw "Analytics secret kaydi gecersiz."
  }
  $analyticsPlainBytes = [byte[]]$analyticsRecord.PlainBytes
  if ($analyticsPlainBytes.Length -lt 32) {
    throw "Analytics secret en az 32 rastgele bayt olmali."
  }

  $databasePassword = [System.Text.Encoding]::UTF8.GetString($databasePlainBytes)
  $encodedPassword = [System.Uri]::EscapeDataString($databasePassword)
  $analyticsSecret = [Convert]::ToBase64String($analyticsPlainBytes)
  $analyticsFingerprint = Get-SecretFingerprint $analyticsPlainBytes
  $env:DATABASE_URL = "postgresql://$($databaseRecord.role):$encodedPassword@$($databaseRecord.host):$($databaseRecord.port)/$($databaseRecord.database)"
  $env:DATABASE_SSL = "disable"
  $env:DATA_BACKEND = "postgres"
  $env:ANALYTICS_HASH_SECRET = $analyticsSecret

  Write-SupervisorRecord
  $supervisorRecordWritten = $true
  Write-Activity "Kalici DPAPI analytics secret yuklendi. Fingerprint: $analyticsFingerprint"
  $restartDelaySeconds = 5
  while ($true) {
    $startedAt = [DateTime]::UtcNow
    & node $serverScript 1>> $outputLog 2>> $errorLog
    $exitCode = $LASTEXITCODE
    $runSeconds = ([DateTime]::UtcNow - $startedAt).TotalSeconds
    if ($runSeconds -ge 60) {
      $restartDelaySeconds = 5
    }

    Write-Activity "Viewer sureci kapandi. Kod: $exitCode. $restartDelaySeconds saniye sonra yeniden denenecek."
    Start-Sleep -Seconds $restartDelaySeconds
    $restartDelaySeconds = [Math]::Min($restartDelaySeconds * 2, 60)
  }
} finally {
  if ($supervisorRecordWritten) {
    Remove-SupervisorRecord
  }
  Remove-Item Env:ANALYTICS_HASH_SECRET -ErrorAction SilentlyContinue
  Remove-Item Env:DATA_BACKEND -ErrorAction SilentlyContinue
  Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue
  Remove-Item Env:DATABASE_SSL -ErrorAction SilentlyContinue
  $databasePassword = $null
  $encodedPassword = $null
  $analyticsSecret = $null
  $analyticsFingerprint = $null
  if ($databasePlainBytes) {
    [Array]::Clear($databasePlainBytes, 0, $databasePlainBytes.Length)
  }
  if ($analyticsPlainBytes) {
    [Array]::Clear($analyticsPlainBytes, 0, $analyticsPlainBytes.Length)
  }
  $databasePlainBytes = $null
  $analyticsPlainBytes = $null
  $databaseSecret = $null
  $analyticsRecord = $null
}
