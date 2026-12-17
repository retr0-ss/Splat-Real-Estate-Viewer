# Viewer surecinin sagligini izler, kontrollu yeniden baslatma ve log rotasyonu yapar.

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$mainTaskName = "SplatViewerNode"
$rootDir = Split-Path $PSScriptRoot -Parent
$logDir = Join-Path $rootDir "storage\logs"
$supervisorRecordPath = Join-Path $rootDir "storage\runtime\viewer-supervisor.json"
$activityLog = Join-Path $logDir "viewer-watchdog.log"
$healthUrl = "http://127.0.0.1:4173/api/health"
$port = 4173
$maxLogBytes = 2MB

function Write-Activity {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Message
  )

  New-Item -ItemType Directory -Path $logDir -Force | Out-Null
  if ((Test-Path -LiteralPath $activityLog) -and (Get-Item -LiteralPath $activityLog).Length -ge $maxLogBytes) {
    $previous = "$activityLog.1"
    Remove-Item -LiteralPath $previous -Force -ErrorAction SilentlyContinue
    Move-Item -LiteralPath $activityLog -Destination $previous
  }
  $line = "$([DateTime]::UtcNow.ToString("o")) $Message$([Environment]::NewLine)"
  [System.IO.File]::AppendAllText($activityLog, $line, [System.Text.UTF8Encoding]::new($false))
}

function Get-ViewerHealth {
  try {
    $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 3
    return [bool]$health.ok -and [string]$health.dataBackend -eq "postgres"
  } catch {
    return $false
  }
}

function Get-ListenerProcessId {
  foreach ($line in @(& netstat.exe -ano -p tcp)) {
    if ([string]$line -match "^\s*TCP\s+127\.0\.0\.1:$port\s+\S+\s+LISTENING\s+(\d+)\s*$") {
      return [int]$Matches[1]
    }
  }
  return 0
}

function Get-SupervisorStatus {
  $result = [ordered]@{
    alive = $false
    processId = 0
  }
  if (-not (Test-Path -LiteralPath $supervisorRecordPath)) {
    return [pscustomobject]$result
  }

  try {
    $record = Get-Content -Raw -LiteralPath $supervisorRecordPath | ConvertFrom-Json
    if ([int]$record.version -ne 1 -or [int]$record.processId -le 0) {
      return [pscustomobject]$result
    }

    $result.processId = [int]$record.processId
    $process = Get-Process -Id $result.processId -ErrorAction Stop
    $expectedStartTime = [long]$record.startTimeFileTimeUtc
    $actualStartTime = $process.StartTime.ToFileTimeUtc()
    $result.alive = (
      $process.ProcessName -in @("powershell", "pwsh") -and
      $actualStartTime -eq $expectedStartTime
    )
  } catch {
    $result.alive = $false
  }

  return [pscustomobject]$result
}

function Stop-OrphanViewer {
  $listenerProcessId = Get-ListenerProcessId
  if ($listenerProcessId -le 0) {
    return 0
  }
  if (-not (Get-ViewerHealth)) {
    throw "4173 portundaki surec viewer saglik yanitiyla dogrulanamadi; PID $listenerProcessId."
  }

  $process = Get-Process -Id $listenerProcessId -ErrorAction Stop
  if ($process.ProcessName -ne "node") {
    throw "4173 portundaki surec Node olarak dogrulanamadi; PID $listenerProcessId."
  }

  $process.Kill()
  if (-not $process.WaitForExit(5000)) {
    throw "Sahipsiz viewer Node zamaninda durmadi; PID $listenerProcessId."
  }
  Write-Activity "Supervisor disinda kalan viewer Node durduruldu. PID: $listenerProcessId."
  return $listenerProcessId
}

try {
  $supervisor = Get-SupervisorStatus
  if ($supervisor.alive) {
    exit 0
  }

  Write-Activity "Supervisor kaydi gecersiz; kurtarma baslatiliyor."
  $orphanProcessId = Stop-OrphanViewer
  $null = & schtasks.exe /Run /TN $mainTaskName 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw "Ana viewer gorevi baslatilamadi. schtasks kodu: $LASTEXITCODE."
  }

  Write-Activity "Viewer supervisor yeniden baslatma istegi gonderildi. Eski viewer PID: $orphanProcessId."
  exit 0
} catch {
  Write-Activity "Watchdog hatasi: $($_.Exception.Message)"
  Write-Error $_.Exception.Message
  exit 1
}
