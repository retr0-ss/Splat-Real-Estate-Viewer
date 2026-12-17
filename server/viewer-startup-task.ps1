# Viewer baslatma gorevini Windows Task Scheduler uzerinde kurar ve yonetir.

param(
  [ValidateSet("install", "remove", "status", "run", "stop")]
  [string]$Command = "status"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$taskName = "SplatViewerNode"
$watchdogTaskName = "SplatViewerWatchdog"
$startupScript = Join-Path $PSScriptRoot "viewer-startup.ps1"
$watchdogScript = Join-Path $PSScriptRoot "viewer-watchdog.ps1"
$backgroundLauncher = Join-Path $PSScriptRoot "background-task-launcher.vbs"
$analyticsSecretScript = Join-Path $PSScriptRoot "analytics-secret.ps1"
$rootDir = Split-Path $PSScriptRoot -Parent
$supervisorRecordPath = Join-Path $rootDir "storage\runtime\viewer-supervisor.json"
$healthUrl = "http://127.0.0.1:4173/api/health"
$port = 4173
$recoveryIntervalMinutes = 1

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
    $result.alive = (
      $process.ProcessName -in @("powershell", "pwsh") -and
      $process.StartTime.ToFileTimeUtc() -eq [long]$record.startTimeFileTimeUtc
    )
  } catch {
    $result.alive = $false
  }

  return [pscustomobject]$result
}

function Get-TaskDetails {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Name
  )

  $task = Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
  if (-not $task) {
    return [pscustomobject]@{
      installed = $false
      taskName = $Name
      enabled = $false
      state = ""
      lastRunTime = ""
      lastTaskResult = $null
    }
  }

  $info = Get-ScheduledTaskInfo -TaskName $Name
  return [pscustomobject]@{
    installed = $true
    taskName = $Name
    enabled = [bool]$task.Settings.Enabled
    state = $task.State.ToString()
    lastRunTime = if ($info.LastRunTime.Year -gt 2000) { $info.LastRunTime.ToString("o") } else { "" }
    lastTaskResult = $info.LastTaskResult
  }
}

function Get-TaskSummary {
  $mainTask = Get-TaskDetails -Name $taskName
  $watchdogTask = Get-TaskDetails -Name $watchdogTaskName
  $supervisor = Get-SupervisorStatus
  return [pscustomobject]@{
    installed = $mainTask.installed
    taskName = $taskName
    enabled = $mainTask.enabled
    state = $mainTask.state
    lastRunTime = $mainTask.lastRunTime
    lastTaskResult = $mainTask.lastTaskResult
    watchdogTaskName = $watchdogTaskName
    watchdogInstalled = $watchdogTask.installed
    watchdogEnabled = $watchdogTask.enabled
    watchdogState = $watchdogTask.state
    watchdogLastRunTime = $watchdogTask.lastRunTime
    watchdogLastTaskResult = $watchdogTask.lastTaskResult
    recoveryIntervalMinutes = $recoveryIntervalMinutes
    supervisorAlive = $supervisor.alive
    supervisorProcessId = $supervisor.processId
    health = Get-ViewerHealth
    listenerProcessId = Get-ListenerProcessId
  }
}

function Stop-ViewerSupervisor {
  $supervisor = Get-SupervisorStatus
  if ($supervisor.alive) {
    Stop-Process -Id $supervisor.processId -Force
  }
  Remove-Item -LiteralPath $supervisorRecordPath -Force -ErrorAction SilentlyContinue
}

function Stop-ViewerListener {
  $listenerProcessId = Get-ListenerProcessId
  if ($listenerProcessId -le 0) {
    return
  }

  $health = Get-ViewerHealth
  $process = Get-Process -Id $listenerProcessId -ErrorAction Stop
  if (
    -not $health.ok -or
    $health.dataBackend -ne "postgres" -or
    $process.ProcessName -ne "node"
  ) {
    throw "4173 portundaki surec viewer Node olarak dogrulanamadi; PID $listenerProcessId."
  }

  $process.Kill()
  if (-not $process.WaitForExit(5000)) {
    throw "Viewer Node zamaninda durmadi; PID $listenerProcessId."
  }
}

function Wait-ForViewer {
  param(
    [int]$TimeoutSeconds = 30
  )

  $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
  do {
    $health = Get-ViewerHealth
    $supervisor = Get-SupervisorStatus
    if ($health.ok -and $health.dataBackend -eq "postgres" -and $supervisor.alive) {
      return
    }
    Start-Sleep -Milliseconds 500
  } while ([DateTime]::UtcNow -lt $deadline)

  throw "Viewer PostgreSQL modunda supervisor ile zamaninda baslamadi."
}

try {
  switch ($Command) {
    "install" {
      foreach ($requiredScript in @($startupScript, $watchdogScript, $backgroundLauncher, $analyticsSecretScript)) {
        if (-not (Test-Path -LiteralPath $requiredScript)) {
          throw "Gerekli baslatma scripti bulunamadi: $requiredScript"
        }
      }

      $powershell = Join-Path $PSHOME "powershell.exe"
      $null = & $powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $analyticsSecretScript ensure
      if ($LASTEXITCODE -ne 0) {
        throw "Kalici analytics secret hazirlanamadi."
      }

      $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
      $wscript = Join-Path $env:WINDIR "System32\wscript.exe"
      if (-not (Test-Path -LiteralPath $wscript -PathType Leaf)) {
        throw "Konsolsuz Windows gorev baslaticisi bulunamadi."
      }
      $mainArguments = "//B //Nologo `"$backgroundLauncher`" viewer"
      $watchdogArguments = "//B //Nologo `"$backgroundLauncher`" watchdog"
      $mainAction = New-ScheduledTaskAction -Execute $wscript -Argument $mainArguments
      $watchdogAction = New-ScheduledTaskAction -Execute $wscript -Argument $watchdogArguments
      $mainTrigger = New-ScheduledTaskTrigger -AtLogOn -User $user
      $watchdogLogonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $user
      $watchdogRecoveryTrigger = New-ScheduledTaskTrigger `
        -Once `
        -At (Get-Date).AddMinutes($recoveryIntervalMinutes) `
        -RepetitionInterval (New-TimeSpan -Minutes $recoveryIntervalMinutes)
      $mainSettings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -StartWhenAvailable `
        -RestartCount 5 `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -MultipleInstances IgnoreNew
      $watchdogSettings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -StartWhenAvailable `
        -ExecutionTimeLimit (New-TimeSpan -Minutes 2) `
        -MultipleInstances IgnoreNew
      $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

      Register-ScheduledTask `
        -TaskName $taskName `
        -Action $mainAction `
        -Trigger $mainTrigger `
        -Settings $mainSettings `
        -Principal $principal `
        -Description "Splat Viewer Node sunucusunu PostgreSQL ve kalici analytics secret ile calistirir" `
        -Force | Out-Null

      Register-ScheduledTask `
        -TaskName $watchdogTaskName `
        -Action $watchdogAction `
        -Trigger @($watchdogLogonTrigger, $watchdogRecoveryTrigger) `
        -Settings $watchdogSettings `
        -Principal $principal `
        -Description "Splat Viewer supervisor heartbeat'ini her dakika denetler ve gerekirse yeniden baslatir" `
        -Force | Out-Null

      Get-TaskSummary | ConvertTo-Json -Depth 5
    }
    "remove" {
      Stop-ScheduledTask -TaskName $watchdogTaskName -ErrorAction SilentlyContinue
      Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
      Unregister-ScheduledTask -TaskName $watchdogTaskName -Confirm:$false -ErrorAction SilentlyContinue
      Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
      Start-Sleep -Seconds 1
      Stop-ViewerSupervisor
      Stop-ViewerListener
      Get-TaskSummary | ConvertTo-Json -Depth 5
    }
    "run" {
      Enable-ScheduledTask -TaskName $taskName | Out-Null
      Enable-ScheduledTask -TaskName $watchdogTaskName | Out-Null
      $powershell = Join-Path $PSHOME "powershell.exe"
      & $powershell -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File $watchdogScript
      if ($LASTEXITCODE -ne 0) {
        throw "Viewer watchdog baslangic denetimi basarisiz oldu."
      }
      Wait-ForViewer
      Get-TaskSummary | ConvertTo-Json -Depth 5
    }
    "stop" {
      Stop-ScheduledTask -TaskName $watchdogTaskName -ErrorAction SilentlyContinue
      Disable-ScheduledTask -TaskName $watchdogTaskName -ErrorAction Stop | Out-Null
      Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
      Disable-ScheduledTask -TaskName $taskName -ErrorAction Stop | Out-Null
      Start-Sleep -Seconds 1
      Stop-ViewerSupervisor
      Stop-ViewerListener
      Get-TaskSummary | ConvertTo-Json -Depth 5
    }
    "status" {
      Get-TaskSummary | ConvertTo-Json -Depth 5
    }
  }
} catch {
  Write-Error $_.Exception.Message
  exit 1
}
