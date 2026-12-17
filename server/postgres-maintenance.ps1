# PostgreSQL yedek alma, listeleme ve izole restore testi islemlerini yurutur.

param(
  [ValidateSet("backup", "restore-check", "list")]
  [string]$Command = "backup",

  [ValidatePattern("^[a-zA-Z0-9-]*$")]
  [string]$BackupId = "",

  [ValidateRange(1, 365)]
  [int]$MaxBackups = 12
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.Security

$rootDir = Split-Path $PSScriptRoot -Parent
$storageDir = Join-Path $rootDir "storage"
$backupDir = Join-Path $storageDir "postgres-backups"
$appRecordPath = Join-Path $storageDir "postgres-app.dpapi.json"
$adminRecordPath = Join-Path $storageDir "postgres-admin.dpapi.json"

function Read-SecretRecord {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Path
  )

  if (-not (Test-Path -LiteralPath $Path)) {
    throw "PostgreSQL kimlik kaydi bulunamadi: $Path"
  }

  $record = Get-Content -Raw -LiteralPath $Path | ConvertFrom-Json
  if (-not $record.protectedSecret) {
    throw "PostgreSQL kimlik kaydi gecersiz: $Path"
  }

  $protectedBytes = [Convert]::FromBase64String([string]$record.protectedSecret)
  $plainBytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
    $protectedBytes,
    $null,
    [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  )

  try {
    return [pscustomobject]@{
      Record = $record
      Secret = [System.Text.Encoding]::UTF8.GetString($plainBytes)
    }
  } finally {
    if ($plainBytes) {
      [Array]::Clear($plainBytes, 0, $plainBytes.Length)
    }
  }
}

function Resolve-PostgresTool {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Name
  )

  if ($env:POSTGRES_BIN) {
    $configured = Join-Path $env:POSTGRES_BIN "$Name.exe"
    if (Test-Path -LiteralPath $configured) {
      return $configured
    }
  }

  $fromPath = Get-Command "$Name.exe" -ErrorAction SilentlyContinue
  if ($fromPath) {
    return $fromPath.Source
  }

  $installRoot = Join-Path $env:ProgramFiles "PostgreSQL"
  if (Test-Path -LiteralPath $installRoot) {
    $candidates = Get-ChildItem -LiteralPath $installRoot -Directory |
      Sort-Object { try { [version]$_.Name } catch { [version]"0.0" } } -Descending
    foreach ($candidate in $candidates) {
      $tool = Join-Path $candidate.FullName "bin\$Name.exe"
      if (Test-Path -LiteralPath $tool) {
        return $tool
      }
    }
  }

  throw "PostgreSQL araci bulunamadi: $Name.exe"
}

function Invoke-PostgresTool {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Executable,

    [Parameter(Mandatory = $true)]
    [string[]]$Arguments,

    [AllowEmptyString()]
    [string]$Password = "",

    [Parameter(Mandatory = $true)]
    [string]$Label
  )

  $hadPassword = Test-Path Env:PGPASSWORD
  $previousPassword = $env:PGPASSWORD
  try {
    if ($Password) {
      $env:PGPASSWORD = $Password
    } else {
      Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
    }

    $output = @(& $Executable @Arguments 2>&1)
    $exitCode = $LASTEXITCODE
  } finally {
    if ($hadPassword) {
      $env:PGPASSWORD = $previousPassword
    } else {
      Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
    }
  }

  if ($exitCode -ne 0) {
    $detail = ($output | ForEach-Object { [string]$_ } | Select-Object -First 8) -join " "
    throw "$Label basarisiz oldu (kod $exitCode). $detail"
  }

  return ($output | ForEach-Object { [string]$_ }) -join "`n"
}

function Get-ConnectionArguments {
  param(
    [Parameter(Mandatory = $true)]
    [object]$Record,

    [Parameter(Mandatory = $true)]
    [string]$Role
  )

  return @(
    "--host=$([string]$Record.host)",
    "--port=$([string]$Record.port)",
    "--username=$Role",
    "--no-password"
  )
}

function Assert-AppRecord {
  param(
    [Parameter(Mandatory = $true)]
    [object]$Record
  )

  foreach ($field in @("host", "port", "database", "role")) {
    if (-not $Record.$field) {
      throw "PostgreSQL uygulama kaydinda '$field' eksik."
    }
  }
}

function Protect-BackupDirectory {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Path
  )

  $fullControl = [System.Security.AccessControl.FileSystemRights]::FullControl
  $identities = @(
    [System.Security.Principal.WindowsIdentity]::GetCurrent().User,
    [System.Security.Principal.SecurityIdentifier]::new("S-1-5-18"),
    [System.Security.Principal.SecurityIdentifier]::new("S-1-5-32-544")
  )
  $requiredSids = @($identities | ForEach-Object { $_.Value })
  $currentAcl = Get-Acl -LiteralPath $Path
  $currentRules = @($currentAcl.Access)
  $alreadyProtected = $currentAcl.AreAccessRulesProtected -and $currentRules.Count -eq $requiredSids.Count

  foreach ($rule in $currentRules) {
    try {
      $ruleSid = $rule.IdentityReference.Translate(
        [System.Security.Principal.SecurityIdentifier]
      ).Value
    } catch {
      $alreadyProtected = $false
      break
    }

    $hasFullControl = (
      ([int]$rule.FileSystemRights -band [int]$fullControl) -eq [int]$fullControl
    )
    if (
      $rule.IsInherited -or
      $rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow -or
      -not $hasFullControl -or
      $requiredSids -notcontains $ruleSid
    ) {
      $alreadyProtected = $false
      break
    }
  }

  if ($alreadyProtected) {
    return
  }

  $acl = New-Object System.Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true, $false)
  $inheritance = [System.Security.AccessControl.InheritanceFlags]"ContainerInherit, ObjectInherit"
  $propagation = [System.Security.AccessControl.PropagationFlags]::None
  $access = [System.Security.AccessControl.AccessControlType]::Allow

  foreach ($identity in $identities) {
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
      $identity,
      $fullControl,
      $inheritance,
      $propagation,
      $access
    )
    [void]$acl.AddAccessRule($rule)
  }

  Set-Acl -LiteralPath $Path -AclObject $acl
}
function Get-ValidatedBackup {
  param(
    [string]$Id = ""
  )

  if (-not (Test-Path -LiteralPath $backupDir)) {
    throw "PostgreSQL yedegi bulunamadi."
  }

  if ($Id) {
    $manifestPath = Join-Path $backupDir "$Id.json"
    if (-not (Test-Path -LiteralPath $manifestPath)) {
      throw "PostgreSQL yedegi bulunamadi: $Id"
    }
  } else {
    $manifestPath = Get-ChildItem -LiteralPath $backupDir -Filter "*.json" -File |
      Sort-Object LastWriteTimeUtc -Descending |
      Select-Object -First 1 -ExpandProperty FullName
    if (-not $manifestPath) {
      throw "PostgreSQL yedegi bulunamadi."
    }
  }

  $manifest = Get-Content -Raw -LiteralPath $manifestPath | ConvertFrom-Json
  if (
    [int]$manifest.schemaVersion -ne 1 -or
    [string]$manifest.id -notmatch "^[a-zA-Z0-9-]{1,100}$" -or
    [string]$manifest.dumpFile -ne "$([string]$manifest.id).dump"
  ) {
    throw "PostgreSQL yedek manifesti gecersiz."
  }

  $dumpPath = Join-Path $backupDir ([string]$manifest.dumpFile)
  if (-not (Test-Path -LiteralPath $dumpPath)) {
    throw "PostgreSQL yedek arsivi eksik."
  }

  $dumpInfo = Get-Item -LiteralPath $dumpPath
  $hash = (Get-FileHash -LiteralPath $dumpPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($dumpInfo.Length -ne [long]$manifest.sizeBytes -or $hash -ne [string]$manifest.sha256) {
    throw "PostgreSQL yedegi SHA-256 butunluk kontrolunden gecemedi."
  }

  $pgRestore = Resolve-PostgresTool "pg_restore"
  $listing = Invoke-PostgresTool $pgRestore @("--list", $dumpPath) "" "Yedek arsivi listeleme"
  if ($listing -notmatch "SCHEMA.+splat_app" -or $listing -notmatch "TABLE.+splat_app") {
    throw "PostgreSQL yedegi beklenen splat_app semasini icermiyor."
  }

  return [pscustomobject]@{
    Manifest = $manifest
    ManifestPath = $manifestPath
    DumpPath = $dumpPath
    ObjectCount = @($listing -split "`r?`n" | Where-Object { $_ -and -not $_.StartsWith(";") }).Count
  }
}

function Remove-ExpiredBackups {
  param(
    [int]$Keep
  )

  $manifests = @()
  foreach ($file in (Get-ChildItem -LiteralPath $backupDir -Filter "*.json" -File)) {
    try {
      $manifest = Get-Content -Raw -LiteralPath $file.FullName | ConvertFrom-Json
      if ([string]$manifest.id -match "^[a-zA-Z0-9-]{1,100}$") {
        $manifests += [pscustomobject]@{
          Id = [string]$manifest.id
          CreatedAt = [datetimeoffset]::Parse([string]$manifest.createdAt)
          ManifestPath = $file.FullName
          DumpPath = Join-Path $backupDir "$([string]$manifest.id).dump"
        }
      }
    } catch {
      Write-Warning "Gecersiz yedek manifesti saklandi: $($file.Name)"
    }
  }

  foreach ($expired in $manifests | Sort-Object CreatedAt -Descending | Select-Object -Skip $Keep) {
    Remove-Item -LiteralPath $expired.ManifestPath -Force
    Remove-Item -LiteralPath $expired.DumpPath -Force -ErrorAction SilentlyContinue
  }
}

function New-PostgresBackup {
  $app = Read-SecretRecord $appRecordPath
  Assert-AppRecord $app.Record
  New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
  Protect-BackupDirectory $backupDir

  $createdAt = [DateTime]::UtcNow
  $id = "$($createdAt.ToString("yyyyMMddTHHmmssfffZ"))-postgres-$([guid]::NewGuid().ToString("N").Substring(0, 6))"
  $dumpPath = Join-Path $backupDir "$id.dump"
  $manifestPath = Join-Path $backupDir "$id.json"
  $temporaryDump = "$dumpPath.tmp"
  $temporaryManifest = "$manifestPath.tmp"
  $pgDump = Resolve-PostgresTool "pg_dump"
  $pgRestore = Resolve-PostgresTool "pg_restore"

  try {
    $arguments = @(
      "--format=custom",
      "--compress=6",
      "--no-owner",
      "--no-acl",
      "--schema=splat_app",
      "--file=$temporaryDump"
    ) + (Get-ConnectionArguments $app.Record ([string]$app.Record.role)) + @([string]$app.Record.database)

    $null = Invoke-PostgresTool $pgDump $arguments $app.Secret "PostgreSQL yedekleme"
    $dumpInfo = Get-Item -LiteralPath $temporaryDump
    if ($dumpInfo.Length -lt 1024) {
      throw "PostgreSQL yedek arsivi beklenenden kucuk."
    }

    $listing = Invoke-PostgresTool $pgRestore @("--list", $temporaryDump) "" "Yedek arsivi dogrulama"
    if ($listing -notmatch "SCHEMA.+splat_app" -or $listing -notmatch "TABLE.+splat_app") {
      throw "PostgreSQL yedegi beklenen splat_app semasini icermiyor."
    }

    $version = Invoke-PostgresTool $pgDump @("--version") "" "pg_dump surum sorgusu"
    $manifest = [ordered]@{
      schemaVersion = 1
      id = $id
      createdAt = $createdAt.ToString("o")
      database = [string]$app.Record.database
      format = "postgres-custom"
      dumpFile = "$id.dump"
      pgDumpVersion = $version.Trim()
      sizeBytes = $dumpInfo.Length
      sha256 = (Get-FileHash -LiteralPath $temporaryDump -Algorithm SHA256).Hash.ToLowerInvariant()
      objectCount = @($listing -split "`r?`n" | Where-Object { $_ -and -not $_.StartsWith(";") }).Count
    }

    [System.IO.File]::WriteAllText(
      $temporaryManifest,
      (($manifest | ConvertTo-Json -Depth 4) + [Environment]::NewLine),
      [System.Text.UTF8Encoding]::new($false)
    )
    Move-Item -LiteralPath $temporaryDump -Destination $dumpPath
    Move-Item -LiteralPath $temporaryManifest -Destination $manifestPath
    Remove-ExpiredBackups $MaxBackups

    return [pscustomobject]@{
      ok = $true
      command = "backup"
      id = $id
      createdAt = $manifest.createdAt
      sizeBytes = $manifest.sizeBytes
      sha256 = $manifest.sha256
      objectCount = $manifest.objectCount
      retained = @(Get-ChildItem -LiteralPath $backupDir -Filter "*.json" -File).Count
    }
  } catch {
    Remove-Item -LiteralPath $temporaryDump -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $temporaryManifest -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $dumpPath) {
      Remove-Item -LiteralPath $dumpPath -Force -ErrorAction SilentlyContinue
    }
    throw
  } finally {
    $app.Secret = $null
    $app = $null
  }
}

function Test-PostgresRestore {
  param(
    [string]$Id = ""
  )

  $backup = Get-ValidatedBackup $Id
  $app = Read-SecretRecord $appRecordPath
  $admin = Read-SecretRecord $adminRecordPath
  Assert-AppRecord $app.Record

  $createdb = Resolve-PostgresTool "createdb"
  $dropdb = Resolve-PostgresTool "dropdb"
  $pgRestore = Resolve-PostgresTool "pg_restore"
  $psql = Resolve-PostgresTool "psql"
  $adminRole = "postgres"
  $temporaryDatabase = "splat_restore_check_$([DateTime]::UtcNow.ToString("yyyyMMddHHmmss"))_$([guid]::NewGuid().ToString("N").Substring(0, 6))"
  if (
    $temporaryDatabase -notmatch "^splat_restore_check_[a-z0-9_]+$" -or
    $temporaryDatabase -eq [string]$app.Record.database
  ) {
    throw "Guvenli geri yukleme veritabani adi olusturulamadi."
  }

  $created = $false
  $failure = $null
  try {
    $createArguments = (Get-ConnectionArguments $app.Record $adminRole) + @(
      "--owner=$([string]$app.Record.role)",
      $temporaryDatabase
    )
    $null = Invoke-PostgresTool $createdb $createArguments $admin.Secret "Gecici veritabani olusturma"
    $created = $true

    $restoreArguments = @(
      "--exit-on-error",
      "--no-owner",
      "--no-acl",
      "--dbname=$temporaryDatabase"
    ) + (Get-ConnectionArguments $app.Record ([string]$app.Record.role)) + @($backup.DumpPath)
    $null = Invoke-PostgresTool $pgRestore $restoreArguments $app.Secret "Gecici veritabanina geri yukleme"

    $query = @"
SELECT json_build_object(
  'schemaVersion', COALESCE((SELECT (value->>'version')::integer FROM splat_app.app_meta WHERE key = 'schema_version'), 0),
  'viewers', (SELECT count(*) FROM splat_app.viewers),
  'accessRows', (SELECT count(*) FROM splat_app.viewer_access),
  'sessions', (SELECT count(*) FROM splat_app.viewer_sessions),
  'visits', (SELECT count(*) FROM splat_app.viewer_visits),
  'events', (SELECT count(*) FROM splat_app.analytics_events),
  'migrationRuns', (SELECT count(*) FROM splat_app.migration_runs)
)::text;
"@
    $queryArguments = @(
      "--no-psqlrc",
      "--tuples-only",
      "--no-align",
      "--set=ON_ERROR_STOP=1",
      "--dbname=$temporaryDatabase",
      "--command=$query"
    ) + (Get-ConnectionArguments $app.Record ([string]$app.Record.role))
    $queryOutput = Invoke-PostgresTool $psql $queryArguments $app.Secret "Geri yukleme veri kontrolu"
    $counts = $queryOutput.Trim() | ConvertFrom-Json
    if ([int]$counts.schemaVersion -ne 1) {
      throw "Geri yuklenen veritabaninin sema surumu gecersiz."
    }

    $result = [pscustomobject]@{
      ok = $true
      command = "restore-check"
      backupId = [string]$backup.Manifest.id
      backupSha256 = [string]$backup.Manifest.sha256
      objectCount = $backup.ObjectCount
      counts = $counts
    }
  } catch {
    $failure = $_
  } finally {
    if ($created) {
      try {
        $dropArguments = (Get-ConnectionArguments $app.Record $adminRole) + @(
          "--if-exists",
          "--force",
          $temporaryDatabase
        )
        $null = Invoke-PostgresTool $dropdb $dropArguments $admin.Secret "Gecici veritabani temizleme"
      } catch {
        if (-not $failure) {
          $failure = $_
        } else {
          Write-Warning "Gecici veritabani temizlenemedi: $temporaryDatabase"
        }
      }
    }

    $app.Secret = $null
    $admin.Secret = $null
    $app = $null
    $admin = $null
  }

  if ($failure) {
    throw $failure
  }

  $result | Add-Member -NotePropertyName temporaryDatabaseRemoved -NotePropertyValue $true
  return $result
}

function Get-BackupList {
  if (-not (Test-Path -LiteralPath $backupDir)) {
    return @()
  }

  $items = @()
  foreach ($file in (Get-ChildItem -LiteralPath $backupDir -Filter "*.json" -File)) {
    try {
      $manifest = Get-Content -Raw -LiteralPath $file.FullName | ConvertFrom-Json
      $items += [pscustomobject]@{
        id = [string]$manifest.id
        createdAt = [string]$manifest.createdAt
        sizeBytes = [long]$manifest.sizeBytes
        sha256 = [string]$manifest.sha256
        objectCount = [int]$manifest.objectCount
      }
    } catch {
      Write-Warning "Gecersiz yedek manifesti listelenmedi: $($file.Name)"
    }
  }

  return @($items | Sort-Object createdAt -Descending)
}

try {
  $result = switch ($Command) {
    "backup" { New-PostgresBackup }
    "restore-check" { Test-PostgresRestore $BackupId }
    "list" {
      [pscustomobject]@{
        ok = $true
        command = "list"
        backups = @(Get-BackupList)
      }
    }
  }

  $result | ConvertTo-Json -Depth 8
} catch {
  Write-Error $_.Exception.Message
  exit 1
} finally {
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
}
