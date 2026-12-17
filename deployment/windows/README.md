# Windows production migration

This path is for the dedicated Windows x64 server migration. It does not replace the
local development startup tasks.

## Source machine

1. Create and restore-test a current PostgreSQL backup.
2. Build the immutable release and migration archive:

```powershell
npm run production:migration:windows -- `
  --backup-manifest "storage\postgres-backups\<backup-id>.json"
```

The command creates four items under `migration-output`:

- `<migration-id>.tar.gz`
- `<migration-id>.analytics-transfer-key.json`
- `<migration-id>.TRANSFER-CHECKSUMS.txt`
- the verified, unpacked bundle directory

The analytics transfer key is intentionally outside the archive. Transfer it through a
separate restricted channel where possible. Machine-bound PostgreSQL and analytics DPAPI
records never enter the archive.

## Target server prerequisites

- Fully patched Windows x64
- Node.js 20 LTS x64
- PostgreSQL 17 x64
- Static LAN address
- Public DNS record pointing to the public IP
- Router TCP 80/443 forwarding to the server

PostgreSQL should be installed and running before the application installer. Keep the
PostgreSQL `postgres` administrator password available; it is requested through a secure
PowerShell prompt and is not written to disk.

## Target server

Verify the archive SHA-256 against `TRANSFER-CHECKSUMS.txt`, extract it, and open an
elevated PowerShell in the extracted bundle.

```powershell
powershell -ExecutionPolicy Bypass -File .\INSTALL-SERVER.ps1 `
  -Command preflight

powershell -ExecutionPolicy Bypass -File .\INSTALL-SERVER.ps1 `
  -Command install `
  -Domain viewer.example.com `
  -AcmeEmail admin@example.com `
  -MigrationKeyPath C:\Transfer\<migration-id>.analytics-transfer-key.json

powershell -ExecutionPolicy Bypass -File .\INSTALL-SERVER.ps1 `
  -Command status
```

The installer restores PostgreSQL into a fresh `splat_viewer` database, generates a new
runtime database password, re-protects secrets with machine DPAPI, installs Caddy, opens
only TCP 80/443, and registers Node, Caddy, and daily backup tasks as `SYSTEM`. These tasks
start without an interactive Windows login.

Do not retire the source machine until DNS, HTTPS, admin login, all viewer URLs, Splat
loading, contact actions, analytics increments, upload, automatic restart, and restore
testing pass on the target.
