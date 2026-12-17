# Production Deployment

## Required External State

- A Linux server with systemd 245 or newer, a fixed public IPv4 address, and IPv6 only when it is configured end to end.
- Node.js matching the `package.json` engine requirement.
- Caddy installed from its official distribution package and running through the official `caddy.service`.
- A domain or subdomain whose A/AAAA records point to that server.
- Public TCP ports 80 and 443 routed to Caddy.
- PostgreSQL credentials supplied by a secret manager, not committed files.

## Build A Release

Create a clean, immutable release directory:

```text
npm run production:release
```

The command writes a timestamped directory under `release-output/`. It includes only application
sources, deployment files, package metadata and the local viewer runtime. It excludes customer
data, analytics, logs, backups, uploaded splats/logos, DPAPI records, `node_modules`, local tools
and real environment files.

Every included file is recorded in `release-manifest.json` with its size and SHA-256 digest.
Verify the directory before transfer and again on the server before installing dependencies:

```text
npm run production:release:verify -- --release release-output/<release-id>
node deployment/release-builder.mjs verify --release <server-release-directory> --manifest-sha256 <trusted-build-output-hash>
```

Verification fails on a changed, missing or unlisted file. Preserve the build command's manifest
SHA-256 through a trusted channel and require the same value on the server. Run `npm ci --omit=dev`
only after the copied release passes this check.

## Build A First-Install Handoff

Package the verified release together with the minimal first-install operator tools:

```text
npm run production:handoff -- --release release-output/<release-id> --release-manifest-sha256 <trusted-release-manifest-hash>
```

The command writes one directory and one `.tar.gz` archive under `handoff-output/`. Preserve the
archive SHA-256, handoff manifest SHA-256 and nested release manifest SHA-256 from its JSON output
through a trusted channel. The archive contains no customer data, uploads, logs, database content
or real environment/secret files. Transfer secrets separately through a secret channel.

On a fresh server, verify the archive hash before extraction:

```text
printf '%s  %s\n' '<trusted-archive-sha256>' '<handoff-id>.tar.gz' | sha256sum --check -
mkdir -p /root/splat-viewer-handoff
tar --no-same-owner --no-same-permissions -xzf <handoff-id>.tar.gz -C /root/splat-viewer-handoff
node /root/splat-viewer-handoff/<handoff-id>/operator/deployment/handoff-builder.mjs verify \
  --bundle /root/splat-viewer-handoff/<handoff-id> \
  --manifest-sha256 <trusted-handoff-manifest-sha256> \
  --release-manifest-sha256 <trusted-release-manifest-sha256>
```

Use the verified `operator` tree as `/root/splat-viewer-operator` and the nested release as
`/opt/splat-viewer/releases/<release-id>`. Do not mix files from another archive or modify either
tree before verification.

## Filesystem Layout

Keep immutable releases and mutable customer data separate:

```text
/opt/splat-viewer/releases/<release-id>
/opt/splat-viewer/current -> /opt/splat-viewer/releases/<release-id>

/var/lib/splat-viewer/data
/var/lib/splat-viewer/storage
/var/lib/splat-viewer/downloads/logos
/var/lib/splat-viewer/downloads/splats
```

Inside every release, link `data`, `storage`, `downloads/logos` and `downloads/splats` to the
matching paths under `/var/lib/splat-viewer`. Keep `downloads/viewer` inside the release because
it is immutable application code. The `splat-viewer` service account owns the mutable paths;
release source files remain owned by root and are not writable by the service.

Never delete the previous release during activation. Change `current` atomically only after the
new release passes manifest verification, dependency installation, preflight and database checks.

## Automated Linux Host Bootstrap

Install the distribution's official Caddy package and the required Node.js runtime first. Keep the
real environment files outside the operator tool and release trees, owned by `root:root` with mode
`0600`. The Caddy source file must contain exactly `SPLAT_DOMAIN`, `ACME_EMAIL` and
`CADDY_ACCESS_LOG`; all three values must exactly match `production.env`, and the log path must be
an absolute direct child of `/var/log/caddy`.

Preview the complete operation without changing the host:

```text
sudo /usr/bin/node deployment/linux-host-bootstrap.mjs plan \
  --production-env /root/splat-viewer-bootstrap/production.env \
  --caddy-env /root/splat-viewer-bootstrap/caddy.env
```

Apply only after reviewing the plan:

```text
sudo /usr/bin/node deployment/linux-host-bootstrap.mjs apply \
  --production-env /root/splat-viewer-bootstrap/production.env \
  --caddy-env /root/splat-viewer-bootstrap/caddy.env
```

The bootstrap only accepts a host without `current`. It creates or verifies the nologin
`splat-viewer` account, secures application/config/state/log directories, installs trusted
Caddy/systemd templates atomically, reloads systemd metadata and enables Caddy/viewer without
starting either service. Existing secret destinations are accepted only when their content
matches; different secrets are never overwritten. Apply finishes by running the prepared
readiness gate.

## Read-Only Linux Host Gate

Run the host gate from the separately verified operator tool directory after the service/config
files are installed, but before the first activation:

```text
sudo /usr/bin/node deployment/linux-host-readiness.mjs --phase prepared
```

The prepared phase checks Linux root, required binaries, Node/systemd/Caddy versions, system
accounts, file ownership and modes, exact unit/drop-in/Caddyfile hashes, official Caddy service,
private 4173/5432 listeners, production preflight and read-only Caddy adaptation. It does not
reload services or change files.

After activation, run the live phase from `current`:

```text
sudo /usr/bin/node /opt/splat-viewer/current/deployment/linux-host-readiness.mjs --phase live
```

The live phase additionally runs `systemd-analyze verify` after `current` exists and requires a
safe release symlink, active Caddy/viewer services, public listeners on 80/443 and
PostgreSQL-backed local readiness.

## Automated Release Activation

Upload the untouched release directory as `/opt/splat-viewer/releases/<release-id>` and keep the
manifest SHA-256 from the build output in a separate trusted channel. For the first installation,
run the manager and `release-builder.mjs` from a separately verified operator tool directory:

```text
sudo /usr/bin/node /root/splat-viewer-operator/deployment/linux-release-manager.mjs activate \
  --release /opt/splat-viewer/releases/<release-id> \
  --manifest-sha256 <trusted-build-output-hash>
```

For later activations, invoke the manager from the currently trusted release:

```text
sudo /usr/bin/node /opt/splat-viewer/current/deployment/linux-release-manager.mjs activate \
  --release /opt/splat-viewer/releases/<release-id> \
  --manifest-sha256 <trusted-build-output-hash>
```

The manager requires Linux root privileges. It verifies the clean inventory, installs exact
lockfile dependencies with lifecycle scripts disabled, creates the four approved mutable links,
runs production preflight, locks release ownership and modes, then changes `current` atomically.
It restarts `splat-viewer` and requires PostgreSQL-backed `/api/ready`. On failure it restores the
previous symlink and checks readiness again; on a failed first installation it removes `current`
and stops the service.

After the first activation and public DNS readiness, start the public proxy and run the live gate:

```text
systemctl restart caddy
sudo /usr/bin/node /opt/splat-viewer/current/deployment/linux-host-readiness.mjs --phase live
```

## Node Runtime

Run the Node application behind Caddy with these values:

```text
NODE_ENV=production
HOST=127.0.0.1
PORT=4173
PUBLIC_ORIGIN=https://viewer.example.com
TRUST_PROXY=loopback
DATA_BACKEND=postgres
DATABASE_URL=<secret-manager-value>
DATABASE_SSL=require
ANALYTICS_HASH_SECRET=<secret-manager-random-value>
ANALYTICS_CLEAN_RETENTION_DAYS=730
ANALYTICS_SUSPICIOUS_RETENTION_DAYS=90
ANALYTICS_AUDIT_RETENTION_DAYS=180
SPLAT_DOMAIN=viewer.example.com
ACME_EMAIL=admin@example.com
CADDY_ACCESS_LOG=/var/log/caddy/splat-access.log
```

`PUBLIC_ORIGIN` must be the exact browser origin and must use HTTPS. Node remains bound
to loopback; only Caddy listens on the public network. `TRUST_PROXY=loopback` means
forwarded protocol, host and client IP headers are accepted only from a proxy connected
from the same machine.

For a PostgreSQL server on the same machine, `DATABASE_SSL=disable` is acceptable when
the database only listens on loopback. For a remote managed database, use verified TLS.
Never use `DATABASE_SSL=no-verify` in production.

`ANALYTICS_HASH_SECRET` keeps the daily HMAC scheme stable across application restarts;
store a unique value of at least 32 random bytes in the same secret manager as the database
credential. The PostgreSQL password must be at least 16 bytes. Placeholder values are rejected.
Retention values are integer day counts between 7 and 3650. Expired records are only removed
after an authenticated admin confirms the cleanup; the server creates a rollback backup first.

Use `deployment/production.env.example` as the inventory. Store the real file at
`/etc/splat-viewer/production.env`, owned by `root:root` with mode `0600`, then run:

```text
npm run production:preflight -- --env /etc/splat-viewer/production.env
```

The preflight validates HTTPS origin/proxy settings, PostgreSQL and TLS policy, secret strength,
retention bounds, domain alignment, Caddy readiness routing and required security/log settings.
It prints only non-secret connection metadata.

## systemd

Install `deployment/systemd/splat-viewer.service` as:

```text
/etc/systemd/system/splat-viewer.service
```

The service runs as the unprivileged `splat-viewer` account, loads the root-only production env,
runs the fail-closed preflight before every start, sends `SIGTERM` for controlled shutdown,
restarts on failure and can write only under `/var/lib/splat-viewer`. The hardening profile keeps
the application source and `/etc/splat-viewer` read-only.

Install the Caddy drop-in:

```text
/etc/systemd/system/caddy.service.d/splat-viewer.conf
```

Use `deployment/systemd/caddy-splat.conf` as its content. This keeps the official Caddy service
and only adds the dedicated environment/config paths. Put the Caddy-only values in
`/etc/splat-viewer/caddy.env` with `root:caddy` ownership and mode `0640`. Do not expose database
or analytics secrets to Caddy.

Detailed paths and commands are in `deployment/systemd/README.md`.

## Caddy

Install `deployment/Caddyfile` as `/etc/splat-viewer/Caddyfile`, readable by the `caddy` user. Create `/var/log/caddy` with `caddy:caddy` ownership before using the example access-log path.
Validate before reload:

```text
caddy validate --config /etc/splat-viewer/Caddyfile --adapter caddyfile --envfile /etc/splat-viewer/caddy.env
systemctl reload caddy
```

Caddy terminates HTTPS and proxies only to `127.0.0.1:4173`. Its active upstream check uses
`/api/ready`, so a Node process with an unavailable PostgreSQL backend does not receive viewer
traffic. Access logs rotate at 25 MiB, keep ten archives and expire after 30 days. Cookie and
authorization values remain redacted by Caddy defaults.

## DNS And HTTPS

1. Set the domain A record to the server IPv4 address.
2. Add AAAA only when the server and firewall support IPv6.
3. Open inbound TCP 80 and 443; do not expose 4173 or 5432 publicly.
4. Start Node; confirm `/api/health` and `/api/ready` return 200 with `dataBackend: postgres`.
5. Validate and reload Caddy; confirm the public HTTPS `/api/ready` endpoint.
6. Run the automated public smoke:

```text
npm run production:smoke -- --origin https://viewer.example.com
```

The smoke requires HTTP-to-HTTPS redirect, healthy PostgreSQL readiness, admin/favicon delivery,
at least one year of HSTS, `nosniff`, the expected referrer policy and no public `Server` header.
It does not require or print admin credentials.

7. Confirm admin login issues a `__Host-splat_admin_session` cookie with `Secure`.
8. Send `SIGTERM` through systemd and confirm the controlled shutdown completes.
9. Run a real splat upload and viewer navigation test through the domain.

The Caddyfile uses automatic HTTPS. Certificate issuance cannot complete until the domain resolves
to the server and ports 80/443 are externally reachable. `/api/health` is a liveness signal only;
load balancers and deployment checks must use `/api/ready`.

## Rollback

Use the previous release's separately retained manifest hash:

```text
sudo /usr/bin/node /opt/splat-viewer/current/deployment/linux-release-manager.mjs rollback \
  --release /opt/splat-viewer/releases/<previous-release-id> \
  --manifest-sha256 <trusted-previous-manifest-hash>
```

1. Stop new writes or announce a short maintenance window when a data/schema rollback is involved.
2. Run the rollback command; it verifies the installed application files and all mutable links.
3. Confirm `splat-viewer` and PostgreSQL-backed `/api/ready` are healthy.
4. Reload Caddy only when its config changed.
5. Run `production:smoke` against the public origin.
6. Restore PostgreSQL or application data only from a verified backup whose schema is compatible.

Application rollback and data rollback are separate operations. Never restore an older database
implicitly just because application code was rolled back.
