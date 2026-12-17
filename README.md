# Splat Real Estate Viewer

A web platform that turns 3D Gaussian splat scans of homes into shareable, token-protected virtual tours for real estate listings, with an admin panel and privacy-first visitor analytics.

Buyers open a tour from a link in the browser without creating an account. The agency manages listings, links and access rules from the admin panel and sees anonymous behaviour data such as which rooms visitors spend time in.

> Designed by İlker Çalışkan and developed with AI coding agents.

## Features

**3D viewer**
- PlayCanvas / SuperSplat based Gaussian splat rendering with an unbranded viewer shell
- Automatic PLY → SOG conversion on upload (queued, GPU with CPU fallback, falls back to the original PLY if conversion fails)
- Adaptive render resolution on low-end devices and WebGL pause in background tabs
- Step-by-step navigation points and room hotspots
- WebGL fallback scene when no splat is available

**Listings and sharing**
- Admin form that creates a listing from an uploaded `.ply` or `.sog` file
- Token-protected buyer links (`/v/{slug}?t={token}`), token regeneration and link on/off switch
- Visit limits and expiry dates per link
- Automatic WhatsApp or e-mail contact button

**Analytics (privacy-first)**
- Visit and session counting that does not double count repeated opens
- 3D spatial heatmap of where visitors actually look, aggregated in 0.75 m cells
- Dwell time per navigation point, visit funnel and listing comparison
- Bot and abnormal traffic scoring (rate limits, burst detection, known automation agents)
- No raw IPs or user agents stored: IPs are replaced by a keyed HMAC-SHA256 hash, devices by a coarse profile
- Date filters and anonymous CSV/JSON export (CSV formula injection safe)
- Prospective 3D viewer vs. standard listing experiment with minimum sample guards

**Security and operations**
- Admin login with salted scrypt hashes, HttpOnly SameSite=Strict session cookie, CSRF protection and login throttling
- CSP, nosniff and other security headers on every response
- File or PostgreSQL data backend, schema migrations and verification commands
- Atomic writes, checksummed automatic backups and verified restore
- Caddy reverse proxy with HTTPS, systemd units, Linux release/rollback tooling and Windows background tasks with a watchdog
- 17 automated test suites (`npm test`)

## Performance

Measured on a sample listing:

- Source scan reduced from 85.8 MB (PLY) to 7.0 MB (SOG), 91.8 % smaller
- On a throttled connection (20 Mbps, 80 ms latency, 4x CPU slowdown) viewer ready time dropped from 40.9 s to 6.8 s and JS heap from about 141 MB to 31 MB

## Tech stack

Node.js · PostgreSQL · PlayCanvas · SuperSplat viewer · `@playcanvas/splat-transform` · Caddy · systemd · PowerShell

## Getting started

Requirements: Node.js 18 or newer. PostgreSQL is optional; the default backend stores data in JSON/JSONL files.

```bash
npm ci
npm run admin:bootstrap
npm start
```

`admin:bootstrap` prints a generated admin password once. The viewer runs at `http://localhost:4173` and the admin panel at `http://localhost:4173/admin`.

`downloads/viewer/playcanvas.js` is the unmodified MIT-licensed PlayCanvas engine build (v2.20.6). If it is missing, copy it from the npm package:

```bash
npm pack playcanvas@2.20.6
tar -xzf playcanvas-2.20.6.tgz package/build/playcanvas.js
cp package/build/playcanvas.js downloads/viewer/playcanvas.js
```

Useful commands:

| Command | What it does |
| --- | --- |
| `npm test` | Runs all test suites |
| `npm run check` | Syntax-checks the server, client and tooling |
| `npm run admin:reset-password` | Generates a new admin password |
| `npm run db:migrate` / `db:verify` | Moves file data to PostgreSQL and verifies it |
| `npm run production:preflight` | Validates a production environment before start |
| `npm run production:release` | Builds an immutable release with a SHA-256 manifest |

## Project structure

```text
app/                 Viewer and admin front end
server/              HTTP server, API, analytics, auth, data store, backups
scripts/             Test suites and build scripts
deployment/          Caddy, systemd, Linux and Windows deployment tooling
data/viewers.json    Sample listings (demo data)
viewer-runtime/      Bootstrap for the unbranded SuperSplat viewer
downloads/viewer/    PlayCanvas engine and the splat viewer wrapper
docs/                Workflow notes and the original Turkish README
```

Runtime data (`storage/`), uploaded splats, secrets and release artifacts are kept out of the repository.

## Documentation

- [Production deployment](deployment/PRODUCTION.md)
- [PostgreSQL migration](server/POSTGRESQL.md)
- [Workflow](docs/WORKFLOW.md)
- [Detailed Turkish documentation](docs/README.tr.md)
