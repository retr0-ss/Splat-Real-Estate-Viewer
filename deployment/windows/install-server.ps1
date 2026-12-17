# Windows sunucuda uygulama, PostgreSQL, Caddy, gorevler ve izinleri kurar.

param(
  [ValidateSet("preflight", "install", "status", "remove-tasks")]
  [string]$Command = "preflight",

  [string]$InstallRoot = "C:\SplatViewer",

  [string]$Domain = "",

  [string]$AcmeEmail = "",

  [string]$MigrationKeyPath = "",

  [ValidateRange(1024, 65535)]
  [int]$Port = 4173,

  [string]$PostgresAdminUser = "postgres"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.Security

$bundleRoot = $PSScriptRoot
$manifestPath = Join-Path $bundleRoot "migration-manifest.json"
$configRoot = Join-Path $env:ProgramData "SplatViewer"
$configPath = Join-Path $configRoot "production-config.json"
$taskNames = @(
  "SplatViewerNode",
  "SplatViewerCaddy",
  "SplatViewerPostgresBackup"
)

function Assert-Administrator {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = [Security.Principal.WindowsPrincipal]::new($identity)
  if (-not $principal.IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator
  )) {
    throw "Bu komut yonetici olarak acilmis PowerShell gerektirir."
  }
}

function Resolve-Inside {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Base,

    [Parameter(Mandatory = $true)]
    [string]$Relative
  )

  if (
    -not $Relative -or
    [IO.Path]::IsPathRooted($Relative) -or
    $Relative.Contains([char]0)
  ) {
    throw "Gecersiz paket yolu."
  }
  $segments = $Relative.Replace("\", "/").Split("/")
  if ($segments | Where-Object { -not $_ -or $_ -in @(".", "..") }) {
    throw "Gecersiz paket yolu: $Relative"
  }

  $basePath = [IO.Path]::GetFullPath($Base).TrimEnd("\") + "\"
  $target = [IO.Path]::GetFullPath(
    (Join-Path $Base ($Relative.Replace("/", "\")))
  )
  if (-not $target.StartsWith(
    $basePath,
    [StringComparison]::OrdinalIgnoreCase
  )) {
    throw "Paket yolu kok dizinin disina cikiyor: $Relative"
  }
  return $target
}

function Get-VerifiedBundle {
  if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    throw "Migration manifesti bulunamadi."
  }
  $manifest = Get-Content -Raw -LiteralPath $manifestPath |
    ConvertFrom-Json
  if (
    [int]$manifest.schemaVersion -ne 1 -or
    [string]$manifest.migrationId -notmatch "^[a-zA-Z0-9][a-zA-Z0-9._-]+$" -or
    -not $manifest.release.releaseId -or
    -not $manifest.database.dumpFile
  ) {
    throw "Migration manifest semasi gecersiz."
  }

  $expected = @{}
  foreach ($file in @($manifest.files)) {
    $relative = [string]$file.path
    if ($expected.ContainsKey($relative)) {
      throw "Migration manifestinde tekrarli yol var: $relative"
    }
    $target = Resolve-Inside -Base $bundleRoot -Relative $relative
    if (-not (Test-Path -LiteralPath $target -PathType Leaf)) {
      throw "Migration dosyasi eksik: $relative"
    }
    $item = Get-Item -LiteralPath $target
    $hash = (
      Get-FileHash -LiteralPath $target -Algorithm SHA256
    ).Hash.ToLowerInvariant()
    if (
      $item.Length -ne [long]$file.sizeBytes -or
      $hash -ne [string]$file.sha256
    ) {
      throw "Migration dosya butunlugu bozuk: $relative"
    }
    $expected[$relative] = $true
  }

  $actual = @(
    Get-ChildItem -LiteralPath $bundleRoot -Recurse -File |
      ForEach-Object {
        ($_.FullName.Substring($bundleRoot.Length).TrimStart("\")).Replace("\", "/")
      } |
      Where-Object { $_ -ne "migration-manifest.json" }
  )
  $unexpected = @($actual | Where-Object { -not $expected.ContainsKey($_) })
  if ($unexpected.Count) {
    throw "Manifest disi paket dosyasi var: $($unexpected[0])"
  }
  if ($actual.Count -ne $expected.Count) {
    throw "Migration paket dosya sayisi eslesmiyor."
  }
  return $manifest
}

function Resolve-NodeTools {
  $node = Get-Command node.exe -ErrorAction SilentlyContinue
  $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
  if (-not $node -or -not $npm) {
    throw "Node.js 20 LTS bulunamadi."
  }
  $versionText = (& $node.Source --version).Trim().TrimStart("v")
  $version = [version]$versionText
  if ($version.Major -lt 20) {
    throw "Node.js 20 veya daha yeni bir LTS surumu gerekli."
  }
  return [pscustomobject]@{
    NodePath = $node.Source
    NpmPath = $npm.Source
    Version = $versionText
  }
}

function Resolve-PostgresTools {
  $root = Join-Path $env:ProgramFiles "PostgreSQL"
  if (-not (Test-Path -LiteralPath $root -PathType Container)) {
    throw "PostgreSQL 17 veya daha yeni surum bulunamadi."
  }
  $versions = Get-ChildItem -LiteralPath $root -Directory |
    Where-Object { $_.Name -match "^\d+$" } |
    Sort-Object { [int]$_.Name } -Descending
  foreach ($version in $versions) {
    $bin = Join-Path $version.FullName "bin"
    $required = @("psql.exe", "createdb.exe", "dropdb.exe", "pg_restore.exe")
    if (
      [int]$version.Name -ge 17 -and
      -not ($required | Where-Object {
        -not (Test-Path -LiteralPath (Join-Path $bin $_) -PathType Leaf)
      })
    ) {
      return [pscustomobject]@{
        BinPath = $bin
        Version = [int]$version.Name
      }
    }
  }
  throw "Eksiksiz PostgreSQL 17 veya daha yeni arac seti bulunamadi."
}

function Test-InstallInputs {
  if (
    $Domain -notmatch "^(?=.{4,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$"
  ) {
    throw "Gecerli bir alan adi gerekli. Ornek: viewer.example.com"
  }
  if ($AcmeEmail -notmatch "^[^@\s]+@[^@\s]+\.[^@\s]+$") {
    throw "HTTPS sertifikasi icin gecerli bir e-posta gerekli."
  }
  if (-not $MigrationKeyPath) {
    throw "MigrationKeyPath zorunludur."
  }
  if (-not (Test-Path -LiteralPath $MigrationKeyPath -PathType Leaf)) {
    throw "Migration transfer anahtari bulunamadi."
  }
  if (-not [IO.Path]::IsPathRooted($InstallRoot)) {
    throw "InstallRoot mutlak Windows yolu olmali."
  }
}

function Set-RestrictedDirectory {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Path
  )

  New-Item -ItemType Directory -Path $Path -Force | Out-Null
  & icacls.exe $Path `
    "/inheritance:r" `
    "/grant:r" `
    "*S-1-5-18:(OI)(CI)F" `
    "*S-1-5-32-544:(OI)(CI)F" `
    "/T" `
    "/C" | Out-Null
  if ($LASTEXITCODE -ne 0) {
    throw "Dizin izinleri guvenli hale getirilemedi: $Path"
  }
}

function Write-MachineSecretRecord {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Path,

    [Parameter(Mandatory = $true)]
    [string]$Secret,

    [Parameter(Mandatory = $true)]
    [hashtable]$Metadata,

    [byte[]]$Entropy = $null
  )

  $plainBytes = [Text.Encoding]::UTF8.GetBytes($Secret)
  $protectedBytes = $null
  try {
    $protectedBytes = [Security.Cryptography.ProtectedData]::Protect(
      $plainBytes,
      $Entropy,
      [Security.Cryptography.DataProtectionScope]::LocalMachine
    )
    $record = [ordered]@{
      version = 1
      provider = "windows-dpapi-local-machine"
    }
    foreach ($entry in $Metadata.GetEnumerator()) {
      $record[$entry.Key] = $entry.Value
    }
    $record.protectedSecret = [Convert]::ToBase64String($protectedBytes)
    $record | ConvertTo-Json | Set-Content -LiteralPath $Path -Encoding UTF8
  } finally {
    if ($plainBytes) {
      [Array]::Clear($plainBytes, 0, $plainBytes.Length)
    }
    if ($protectedBytes) {
      [Array]::Clear($protectedBytes, 0, $protectedBytes.Length)
    }
  }
}

function Get-AnalyticsSecret {
  param(
    [Parameter(Mandatory = $true)]
    [object]$Manifest,

    [Parameter(Mandatory = $true)]
    [string]$NodePath
  )

  $envelope = Resolve-Inside `
    -Base $bundleRoot `
    -Relative ([string]$Manifest.analytics.envelopeFile)
  $helper = Resolve-Inside `
    -Base $bundleRoot `
    -Relative ([string]$Manifest.analytics.decryptHelper)
  $output = & $NodePath $helper decrypt `
    --envelope $envelope `
    --key $MigrationKeyPath
  if ($LASTEXITCODE -ne 0) {
    throw "Analytics transfer anahtari cozumlenemedi."
  }
  $result = $output | ConvertFrom-Json
  if (
    [string]$result.migrationId -ne [string]$Manifest.migrationId -or
    [string]$result.fingerprint -ne [string]$Manifest.analytics.fingerprint
  ) {
    throw "Analytics transfer kaydi migration paketiyle eslesmiyor."
  }
  $secret = [string]$result.secretBase64
  if ([Text.Encoding]::UTF8.GetByteCount($secret) -lt 32) {
    throw "Analytics secret beklenenden kisa."
  }
  return $secret
}

function Copy-ApplicationFiles {
  param(
    [Parameter(Mandatory = $true)]
    [object]$Manifest,

    [Parameter(Mandatory = $true)]
    [object]$NodeTools
  )

  $releaseId = [string]$Manifest.release.releaseId
  $source = Resolve-Inside `
    -Base $bundleRoot `
    -Relative ([string]$Manifest.release.path)
  $releases = Join-Path $InstallRoot "releases"
  $destination = Join-Path $releases $releaseId
  if (Test-Path -LiteralPath $destination) {
    throw "Release hedefte zaten var: $releaseId"
  }

  New-Item -ItemType Directory -Path $releases -Force | Out-Null
  Copy-Item -LiteralPath $source -Destination $destination -Recurse
  Push-Location $destination
  try {
    & $NodeTools.NpmPath ci --omit=dev --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) {
      throw "npm production bagimlilik kurulumu basarisiz."
    }
  } finally {
    Pop-Location
  }

  $shared = Join-Path $InstallRoot "shared"
  New-Item -ItemType Directory -Path $shared -Force | Out-Null
  $mutableSource = Join-Path $bundleRoot "mutable"
  if (Test-Path -LiteralPath $mutableSource -PathType Container) {
    Copy-Item -Path (Join-Path $mutableSource "*") `
      -Destination $shared `
      -Recurse `
      -Force
  }
  foreach ($path in @(
    "data",
    "downloads\logos",
    "downloads\splats",
    "storage",
    "storage\logs",
    "storage\postgres-backups"
  )) {
    New-Item `
      -ItemType Directory `
      -Path (Join-Path $shared $path) `
      -Force | Out-Null
  }

  foreach ($link in @(
    @{ Path = "data"; Target = "data" },
    @{ Path = "storage"; Target = "storage" },
    @{ Path = "downloads\logos"; Target = "downloads\logos" },
    @{ Path = "downloads\splats"; Target = "downloads\splats" }
  )) {
    $linkPath = Join-Path $destination $link.Path
    if (Test-Path -LiteralPath $linkPath) {
      Remove-Item -LiteralPath $linkPath -Recurse -Force
    }
    New-Item `
      -ItemType Junction `
      -Path $linkPath `
      -Target (Join-Path $shared $link.Target) | Out-Null
  }

  return [pscustomobject]@{
    ReleaseId = $releaseId
    ReleasePath = $destination
    SharedPath = $shared
  }
}

function Install-CaddyBinary {
  param(
    [Parameter(Mandatory = $true)]
    [object]$Manifest
  )

  $archive = Resolve-Inside `
    -Base $bundleRoot `
    -Relative ([string]$Manifest.caddy.archiveFile)
  $actualHash = (
    Get-FileHash -LiteralPath $archive -Algorithm SHA512
  ).Hash.ToLowerInvariant()
  if ($actualHash -ne [string]$Manifest.caddy.archiveSha512) {
    throw "Caddy resmi arsiv checksum degeri eslesmiyor."
  }

  $bin = Join-Path $InstallRoot "bin"
  $temporary = Join-Path $env:TEMP (
    "splat-caddy-" + [guid]::NewGuid().ToString("N")
  )
  try {
    New-Item -ItemType Directory -Path $temporary | Out-Null
    Expand-Archive -LiteralPath $archive -DestinationPath $temporary
    $executable = Join-Path $temporary "caddy.exe"
    if (-not (Test-Path -LiteralPath $executable -PathType Leaf)) {
      throw "Caddy arsivinde caddy.exe bulunamadi."
    }
    New-Item -ItemType Directory -Path $bin -Force | Out-Null
    Copy-Item -LiteralPath $executable -Destination $bin -Force
    return Join-Path $bin "caddy.exe"
  } finally {
    Remove-Item -LiteralPath $temporary -Recurse -Force -ErrorAction SilentlyContinue
  }
}

function Read-Password {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Prompt
  )

  $secure = Read-Host $Prompt -AsSecureString
  $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try {
    return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
  }
}

function Invoke-Postgres {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Executable,

    [Parameter(Mandatory = $true)]
    [string[]]$Arguments,

    [Parameter(Mandatory = $true)]
    [string]$Password,

    [string]$InputText = ""
  )

  $previous = $env:PGPASSWORD
  $hadPrevious = Test-Path Env:PGPASSWORD
  try {
    $env:PGPASSWORD = $Password
    if ($InputText) {
      $output = @($InputText | & $Executable @Arguments 2>&1)
    } else {
      $output = @(& $Executable @Arguments 2>&1)
    }
    if ($LASTEXITCODE -ne 0) {
      $detail = ($output | Select-Object -First 6) -join " "
      throw "PostgreSQL komutu basarisiz: $detail"
    }
    return ($output | ForEach-Object { [string]$_ }) -join "`n"
  } finally {
    if ($hadPrevious) {
      $env:PGPASSWORD = $previous
    } else {
      Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
    }
  }
}

function Install-MigrationDatabase {
  param(
    [Parameter(Mandatory = $true)]
    [object]$Manifest,

    [Parameter(Mandatory = $true)]
    [object]$PostgresTools,

    [Parameter(Mandatory = $true)]
    [string]$AdminPassword
  )

  $psql = Join-Path $PostgresTools.BinPath "psql.exe"
  $createdb = Join-Path $PostgresTools.BinPath "createdb.exe"
  $dropdb = Join-Path $PostgresTools.BinPath "dropdb.exe"
  $restore = Join-Path $PostgresTools.BinPath "pg_restore.exe"
  $database = "splat_viewer"
  $role = "splat_runtime"
  $hostName = "127.0.0.1"
  $databasePort = "5432"
  $randomPasswordBytes = New-Object byte[] 36
  $randomGenerator = [Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $randomGenerator.GetBytes($randomPasswordBytes)
    $appPassword = [Convert]::ToBase64String($randomPasswordBytes)
  } finally {
    $randomGenerator.Dispose()
    [Array]::Clear($randomPasswordBytes, 0, $randomPasswordBytes.Length)
  }
  $escapedPassword = $appPassword.Replace("'", "''")
  $created = $false

  $common = @(
    "--host=$hostName",
    "--port=$databasePort",
    "--username=$PostgresAdminUser",
    "--no-password"
  )
  $exists = Invoke-Postgres `
    -Executable $psql `
    -Arguments ($common + @(
      "--no-psqlrc",
      "--tuples-only",
      "--no-align",
      "--dbname=postgres",
      "--command=SELECT 1 FROM pg_database WHERE datname = '$database';"
    )) `
    -Password $AdminPassword
  if ($exists.Trim() -eq "1") {
    throw "Hedef PostgreSQL icinde '$database' zaten var; guvenlik icin ezilmedi."
  }

  $roleSql = @'
DO $splat$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'splat_runtime') THEN
    CREATE ROLE splat_runtime LOGIN;
  END IF;
END
$splat$;
ALTER ROLE splat_runtime WITH LOGIN PASSWORD '{0}';
'@ -f $escapedPassword

  try {
    $null = Invoke-Postgres `
      -Executable $psql `
      -Arguments ($common + @(
        "--no-psqlrc",
        "--set=ON_ERROR_STOP=1",
        "--dbname=postgres"
      )) `
      -Password $AdminPassword `
      -InputText $roleSql
    $null = Invoke-Postgres `
      -Executable $createdb `
      -Arguments ($common + @("--owner=$role", $database)) `
      -Password $AdminPassword
    $created = $true

    $dump = Resolve-Inside `
      -Base $bundleRoot `
      -Relative ([string]$Manifest.database.dumpFile)
    $restoreArgs = @(
      "--exit-on-error",
      "--no-owner",
      "--no-acl",
      "--host=$hostName",
      "--port=$databasePort",
      "--username=$role",
      "--no-password",
      "--dbname=$database",
      $dump
    )
    $null = Invoke-Postgres `
      -Executable $restore `
      -Arguments $restoreArgs `
      -Password $appPassword

    $countSql = @"
SELECT json_build_object(
  'viewers', (SELECT count(*) FROM splat_app.viewers),
  'visits', (SELECT count(*) FROM splat_app.viewer_visits),
  'events', (SELECT count(*) FROM splat_app.analytics_events)
)::text;
"@
    $counts = Invoke-Postgres `
      -Executable $psql `
      -Arguments @(
        "--host=$hostName",
        "--port=$databasePort",
        "--username=$role",
        "--no-password",
        "--no-psqlrc",
        "--tuples-only",
        "--no-align",
        "--set=ON_ERROR_STOP=1",
        "--dbname=$database"
      ) `
      -Password $appPassword `
      -InputText $countSql

    return [pscustomobject]@{
      Password = $appPassword
      Role = $role
      Database = $database
      Host = $hostName
      Port = [int]$databasePort
      Counts = ($counts.Trim() | ConvertFrom-Json)
    }
  } catch {
    if ($created) {
      try {
        $null = Invoke-Postgres `
          -Executable $dropdb `
          -Arguments ($common + @("--if-exists", "--force", $database)) `
          -Password $AdminPassword
      } catch {
        Write-Warning "Basarisiz migration veritabani otomatik silinemedi."
      }
    }
    throw
  }
}

function Set-CurrentRelease {
  param(
    [Parameter(Mandatory = $true)]
    [string]$ReleasePath
  )

  $current = Join-Path $InstallRoot "current"
  if (Test-Path -LiteralPath $current) {
    Remove-Item -LiteralPath $current -Force
  }
  New-Item -ItemType Junction -Path $current -Target $ReleasePath | Out-Null
}

function Register-SplatTasks {
  $powershell = Join-Path $PSHOME "powershell.exe"
  $currentWindows = Join-Path $InstallRoot "current\deployment\windows"
  $principal = New-ScheduledTaskPrincipal `
    -UserId "SYSTEM" `
    -LogonType ServiceAccount `
    -RunLevel Highest

  foreach ($taskName in $taskNames) {
    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask `
      -TaskName $taskName `
      -Confirm:$false `
      -ErrorAction SilentlyContinue
  }

  $longSettings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -RestartCount 10 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew
  foreach ($definition in @(
    @{
      Name = "SplatViewerNode"
      Script = "runtime-viewer.ps1"
      Description = "Splat Viewer Node production runtime"
    },
    @{
      Name = "SplatViewerCaddy"
      Script = "runtime-caddy.ps1"
      Description = "Splat Viewer HTTPS reverse proxy"
    }
  )) {
    $action = New-ScheduledTaskAction `
      -Execute $powershell `
      -Argument (
        "-NoProfile -NonInteractive -WindowStyle Hidden " +
        "-ExecutionPolicy Bypass -File " +
        "`"$(Join-Path $currentWindows $definition.Script)`""
      )
    $trigger = New-ScheduledTaskTrigger -AtStartup
    Register-ScheduledTask `
      -TaskName $definition.Name `
      -Action $action `
      -Trigger $trigger `
      -Settings $longSettings `
      -Principal $principal `
      -Description $definition.Description `
      -Force | Out-Null
  }

  $backupAction = New-ScheduledTaskAction `
    -Execute $powershell `
    -Argument (
      "-NoProfile -NonInteractive -WindowStyle Hidden " +
      "-ExecutionPolicy Bypass -File " +
      "`"$(Join-Path $currentWindows "runtime-backup.ps1")`""
    )
  $backupTrigger = New-ScheduledTaskTrigger -Daily -At "03:00"
  $backupSettings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -ExecutionTimeLimit (New-TimeSpan -Hours 2) `
    -MultipleInstances IgnoreNew
  Register-ScheduledTask `
    -TaskName "SplatViewerPostgresBackup" `
    -Action $backupAction `
    -Trigger $backupTrigger `
    -Settings $backupSettings `
    -Principal $principal `
    -Description "Splat Viewer daily PostgreSQL backup" `
    -Force | Out-Null
}

function Set-SplatFirewallRules {
  foreach ($definition in @(
    @{ Name = "SplatViewer-HTTP"; Port = 80 },
    @{ Name = "SplatViewer-HTTPS"; Port = 443 }
  )) {
    Remove-NetFirewallRule `
      -DisplayName $definition.Name `
      -ErrorAction SilentlyContinue
    New-NetFirewallRule `
      -DisplayName $definition.Name `
      -Direction Inbound `
      -Action Allow `
      -Protocol TCP `
      -LocalPort $definition.Port `
      -Profile Any | Out-Null
  }
}

function Get-SplatStatus {
  $config = if (Test-Path -LiteralPath $configPath -PathType Leaf) {
    Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
  } else {
    $null
  }
  $tasks = foreach ($name in $taskNames) {
    $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if ($task) {
      $info = Get-ScheduledTaskInfo -TaskName $name
      [pscustomobject]@{
        name = $name
        state = [string]$task.State
        lastResult = $info.LastTaskResult
        lastRun = $info.LastRunTime
        nextRun = $info.NextRunTime
      }
    } else {
      [pscustomobject]@{
        name = $name
        state = "Missing"
        lastResult = $null
        lastRun = $null
        nextRun = $null
      }
    }
  }
  $health = try {
    Invoke-RestMethod `
      -Uri "http://127.0.0.1:$($config.port)/api/ready" `
      -TimeoutSec 5
  } catch {
    [pscustomobject]@{
      ok = $false
      error = $_.Exception.Message
    }
  }
  return [pscustomobject]@{
    installed = [bool]$config
    config = $config
    tasks = @($tasks)
    localReady = $health
  }
}

try {
  if ($Command -eq "status") {
    Get-SplatStatus | ConvertTo-Json -Depth 8
    exit 0
  }
  if ($Command -eq "remove-tasks") {
    Assert-Administrator
    foreach ($name in $taskNames) {
      Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
      Unregister-ScheduledTask `
        -TaskName $name `
        -Confirm:$false `
        -ErrorAction SilentlyContinue
    }
    Get-SplatStatus | ConvertTo-Json -Depth 8
    exit 0
  }

  $manifest = Get-VerifiedBundle
  $nodeTools = Resolve-NodeTools
  $postgresTools = Resolve-PostgresTools
  $preflight = [pscustomobject]@{
    ok = $true
    command = "preflight"
    migrationId = [string]$manifest.migrationId
    releaseId = [string]$manifest.release.releaseId
    nodeVersion = [string]$nodeTools.Version
    postgresVersion = [int]$postgresTools.Version
    files = @($manifest.files).Count
    bytes = [long]$manifest.totalBytes
  }
  if ($Command -eq "preflight") {
    $preflight | ConvertTo-Json -Depth 5
    exit 0
  }

  Assert-Administrator
  Test-InstallInputs
  $analyticsSecret = Get-AnalyticsSecret `
    -Manifest $manifest `
    -NodePath $nodeTools.NodePath
  $adminPassword = Read-Password `
    -Prompt "PostgreSQL 'postgres' yonetici parolasi"
  $databaseResult = $null

  try {
    New-Item -ItemType Directory -Path $InstallRoot -Force | Out-Null
    $application = Copy-ApplicationFiles `
      -Manifest $manifest `
      -NodeTools $nodeTools
    $caddyPath = Install-CaddyBinary -Manifest $manifest
    $databaseResult = Install-MigrationDatabase `
      -Manifest $manifest `
      -PostgresTools $postgresTools `
      -AdminPassword $adminPassword

    $storage = Join-Path $application.SharedPath "storage"
    Write-MachineSecretRecord `
      -Path (Join-Path $storage "postgres-app.dpapi.json") `
      -Secret $databaseResult.Password `
      -Metadata @{
        purpose = "postgres-runtime"
        host = $databaseResult.Host
        port = $databaseResult.Port
        database = $databaseResult.Database
        role = $databaseResult.Role
      }
    $analyticsEntropy = [Text.Encoding]::UTF8.GetBytes(
      "splat-viewer:analytics-hmac-sha256:v1"
    )
    Write-MachineSecretRecord `
      -Path (Join-Path $storage "analytics-hash.dpapi.json") `
      -Secret $analyticsSecret `
      -Entropy $analyticsEntropy `
      -Metadata @{
        purpose = "analytics-hmac-sha256"
        payloadEncoding = "random-bytes"
        fingerprint = [string]$manifest.analytics.fingerprint
      }

    Set-CurrentRelease -ReleasePath $application.ReleasePath
    Set-RestrictedDirectory -Path $configRoot
    $caddyfilePath = Join-Path $configRoot "Caddyfile"
    Copy-Item `
      -LiteralPath (Join-Path $application.ReleasePath "deployment\Caddyfile") `
      -Destination $caddyfilePath `
      -Force
    $config = [ordered]@{
      schemaVersion = 1
      installedAt = [DateTimeOffset]::UtcNow.ToString("o")
      migrationId = [string]$manifest.migrationId
      releaseId = $application.ReleaseId
      installRoot = [IO.Path]::GetFullPath($InstallRoot)
      nodePath = $nodeTools.NodePath
      postgresBin = $postgresTools.BinPath
      caddyPath = $caddyPath
      caddyfilePath = $caddyfilePath
      caddyDataRoot = Join-Path $configRoot "caddy"
      domain = $Domain.ToLowerInvariant()
      publicOrigin = "https://$($Domain.ToLowerInvariant())"
      acmeEmail = $AcmeEmail
      port = $Port
    }
    $config | ConvertTo-Json | Set-Content `
      -LiteralPath $configPath `
      -Encoding UTF8

    Set-RestrictedDirectory -Path $application.SharedPath
    Set-RestrictedDirectory -Path $configRoot
    Register-SplatTasks
    Set-SplatFirewallRules
    Start-ScheduledTask -TaskName "SplatViewerNode"
    Start-ScheduledTask -TaskName "SplatViewerCaddy"

    $deadline = [DateTime]::UtcNow.AddSeconds(45)
    do {
      Start-Sleep -Seconds 1
      try {
        $ready = Invoke-RestMethod `
          -Uri "http://127.0.0.1:$Port/api/ready" `
          -TimeoutSec 3
      } catch {
        $ready = $null
      }
    } while (
      (-not $ready -or -not $ready.ok) -and
      [DateTime]::UtcNow -lt $deadline
    )
    if (-not $ready -or -not $ready.ok) {
      throw "Viewer 45 saniye icinde hazir duruma gelmedi."
    }

    [pscustomobject]@{
      ok = $true
      command = "install"
      migrationId = [string]$manifest.migrationId
      releaseId = $application.ReleaseId
      databaseCounts = $databaseResult.Counts
      localReady = $ready
      publicOrigin = [string]$config.publicOrigin
      tasks = (Get-SplatStatus).tasks
    } | ConvertTo-Json -Depth 8
  } finally {
    $adminPassword = $null
    $analyticsSecret = $null
    if ($databaseResult) {
      $databaseResult.Password = $null
    }
  }
} catch {
  Write-Error $_.Exception.Message
  exit 1
}
