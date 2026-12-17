# Hassas dosyalara yalnizca gerekli Windows hesaplarinin erismesini saglar.

param(
  [Parameter(Mandatory = $true)]
  [string]$Path
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
  throw "Korunacak dosya bulunamadi."
}

$fullControl = [Security.AccessControl.FileSystemRights]::FullControl
$allow = [Security.AccessControl.AccessControlType]::Allow
$identities = @(
  [Security.Principal.WindowsIdentity]::GetCurrent().User,
  [Security.Principal.SecurityIdentifier]::new("S-1-5-18"),
  [Security.Principal.SecurityIdentifier]::new("S-1-5-32-544")
)
$acl = [Security.AccessControl.FileSecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
foreach ($identity in $identities) {
  $rule = [Security.AccessControl.FileSystemAccessRule]::new(
    $identity,
    $fullControl,
    $allow
  )
  [void]$acl.AddAccessRule($rule)
}
Set-Acl -LiteralPath $Path -AclObject $acl

$verified = Get-Acl -LiteralPath $Path
if (-not $verified.AreAccessRulesProtected -or $verified.Access.Count -ne 3) {
  throw "Hassas dosya ACL dogrulamasi basarisiz."
}
