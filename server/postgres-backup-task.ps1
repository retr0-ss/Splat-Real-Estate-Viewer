# PostgreSQL yedekleme komutunu Windows zamanlanmis gorevi olarak kurar ve denetler.

param(
  [ValidateSet("install", "remove", "status", "run")]
  [string]$Command = "status",

  [ValidatePattern("^([01]\d|2[0-3]):[0-5]\d$")]
  [string]$DailyAt = "03:00"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$taskName = "SplatViewerPostgresBackup"
$maintenanceScript = Join-Path $PSScriptRoot "postgres-maintenance.ps1"
$backgroundLauncher = Join-Path $PSScriptRoot "background-task-launcher.vbs"

function Get-TaskSummary {
  $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  if (-not $task) {
    return [pscustomobject]@{
      installed = $false
      taskName = $taskName
    }
  }

  $info = Get-ScheduledTaskInfo -TaskName $taskName
  return [pscustomobject]@{
    installed = $true
    taskName = $taskName
    state = [string]$task.State
    lastRunTime = $info.LastRunTime
    lastTaskResult = $info.LastTaskResult
    nextRunTime = $info.NextRunTime
  }
}

try {
  switch ($Command) {
    "install" {
      if (-not (Test-Path -LiteralPath $maintenanceScript)) {
        throw "PostgreSQL bakim scripti bulunamadi."
      }
      if (-not (Test-Path -LiteralPath $backgroundLauncher)) {
        throw "Konsolsuz Windows gorev baslaticisi bulunamadi."
      }

      $time = [DateTime]::ParseExact($DailyAt, "HH:mm", [Globalization.CultureInfo]::InvariantCulture)
      $wscript = Join-Path $env:WINDIR "System32\wscript.exe"
      if (-not (Test-Path -LiteralPath $wscript -PathType Leaf)) {
        throw "wscript.exe bulunamadi."
      }
      $arguments = "//B //Nologo `"$backgroundLauncher`" backup"
      $action = New-ScheduledTaskAction -Execute $wscript -Argument $arguments
      $trigger = New-ScheduledTaskTrigger -Daily -At $time
      $settings = New-ScheduledTaskSettingsSet `
        -StartWhenAvailable `
        -ExecutionTimeLimit (New-TimeSpan -Hours 2) `
        -MultipleInstances IgnoreNew
      $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
      $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

      Register-ScheduledTask `
        -TaskName $taskName `
        -Action $action `
        -Trigger $trigger `
        -Settings $settings `
        -Principal $principal `
        -Description "Splat Viewer PostgreSQL gunluk yedegi" `
        -Force | Out-Null

      Get-TaskSummary | ConvertTo-Json -Depth 4
    }
    "remove" {
      Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
      Get-TaskSummary | ConvertTo-Json -Depth 4
    }
    "run" {
      Start-ScheduledTask -TaskName $taskName
      Start-Sleep -Seconds 2
      Get-TaskSummary | ConvertTo-Json -Depth 4
    }
    "status" {
      Get-TaskSummary | ConvertTo-Json -Depth 4
    }
  }
} catch {
  Write-Error $_.Exception.Message
  exit 1
}
