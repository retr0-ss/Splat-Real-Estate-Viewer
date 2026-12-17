// Bu test scripti, production deployment akisinin basari ve hata kosullarini otomatik olarak dogrular.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildRelease,
  collectReleaseFiles,
  createReleaseId,
  verifyRelease
} from "../deployment/release-builder.mjs";
import {
  formatSmokeSummary,
  runProductionSmoke
} from "../deployment/production-smoke.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporaryDir = await mkdtemp(path.join(os.tmpdir(), "splat-production-deployment-"));

try {
  await checkReleaseBuilder();
  await checkServiceTemplates();
  await checkProductionSmoke();
  console.log("Production deployment checks passed: release isolation, SHA-256 manifest, systemd/Caddy and HTTPS smoke.");
} finally {
  await rm(temporaryDir, { recursive: true, force: true });
}

async function checkReleaseBuilder() {
  const outputDir = path.join(temporaryDir, "releases");
  const releaseId = "test-release-20260729";
  const result = await buildRelease({
    rootDir,
    outputDir,
    releaseId,
    now: new Date("2026-07-29T14:00:00.000Z")
  });
  assert.equal(result.releaseId, releaseId);
  assert.ok(result.fileCount > 20);
  assert.ok(result.totalBytes > 1000);
  assert.match(result.manifestSha256, /^[a-f0-9]{64}$/);
  assert.equal(
    createReleaseId("0.1.0", new Date("2026-07-29T14:00:00.000Z")),
    "v0.1.0-20260729T140000Z"
  );

  const verified = await verifyRelease({
    releaseDir: result.releaseDir,
    expectedManifestSha256: result.manifestSha256
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.releaseId, releaseId);
  assert.equal(verified.manifestSha256, result.manifestSha256);
  await assert.rejects(
    verifyRelease({
      releaseDir: result.releaseDir,
      expectedManifestSha256: "0".repeat(64)
    }),
    /manifest SHA-256/
  );

  const manifest = JSON.parse(
    await readFile(path.join(result.releaseDir, "release-manifest.json"), "utf8")
  );
  const paths = manifest.files.map((file) => file.path);
  for (const required of [
    "app/index.html",
    "app/src/main.js",
    "deployment/Caddyfile",
    "deployment/handoff-builder.mjs",
    "deployment/production-preflight.mjs",
    "deployment/production-smoke.mjs",
    "deployment/release-builder.mjs",
    "deployment/linux-release-manager.mjs",
    "deployment/linux-host-bootstrap.mjs",
    "deployment/linux-host-readiness.mjs",
    "deployment/systemd/caddy-splat.conf",
    "deployment/systemd/splat-viewer.service",
    "downloads/supersplat-viewer/bootstrap.js",
    "downloads/supersplat-viewer/index.css",
    "downloads/supersplat-viewer/index.html",
    "downloads/supersplat-viewer/index.js",
    "downloads/supersplat-viewer/LICENSE",
    "package-lock.json",
    "package.json",
    "server/background-task-launcher.vbs",
    "server/server.mjs"
  ]) {
    assert.ok(paths.includes(required), `Release dosyasi eksik: ${required}`);
  }
  for (const excludedPrefix of [
    "data/",
    "deployment-backups/",
    "downloads/logos/",
    "downloads/splats/",
    "node_modules/",
    "output/",
    "storage/",
    "tools/"
  ]) {
    assert.equal(
      paths.some((filePath) => filePath.startsWith(excludedPrefix)),
      false,
      `Mutable veya yerel yol release'e girdi: ${excludedPrefix}`
    );
  }
  assert.equal(paths.includes("CHECKPOINT.md"), false);
  assert.equal(paths.some((filePath) => /(?:^|\/)(?:production|caddy)\.env$/i.test(filePath)), false);
  assert.equal(paths.some((filePath) => /\.dpapi\.json$/i.test(filePath)), false);
  assert.deepEqual([...paths].sort((left, right) => left.localeCompare(right, "en")), paths);
  assert.deepEqual(manifest.mutablePaths, [
    "data",
    "storage",
    "downloads/logos",
    "downloads/splats"
  ]);

  const collected = await collectReleaseFiles(rootDir);
  assert.deepEqual(collected, paths);
  await assert.rejects(
    buildRelease({ rootDir, outputDir, releaseId }),
    /Release hedefi zaten var/
  );

  const tamperedFile = path.join(result.releaseDir, "app", "src", "api.js");
  const original = await readFile(tamperedFile);
  original[Math.min(16, original.length - 1)] ^= 1;
  await writeFile(tamperedFile, original);
  await assert.rejects(
    verifyRelease({ releaseDir: result.releaseDir }),
    /SHA-256 eslesmiyor/
  );

  const second = await buildRelease({
    rootDir,
    outputDir,
    releaseId: "test-release-unlisted"
  });
  await writeFile(path.join(second.releaseDir, "unlisted.txt"), "unexpected", "utf8");
  await assert.rejects(
    verifyRelease({ releaseDir: second.releaseDir }),
    /dosya envanteri eslesmiyor/
  );
}

async function checkServiceTemplates() {
  const service = await readFile(
    path.join(rootDir, "deployment", "systemd", "splat-viewer.service"),
    "utf8"
  );
  for (const required of [
    "User=splat-viewer",
    "Group=splat-viewer",
    "EnvironmentFile=/etc/splat-viewer/production.env",
    "ExecStartPre=/usr/bin/node /opt/splat-viewer/current/deployment/production-preflight.mjs --caddyfile /etc/splat-viewer/Caddyfile",
    "ExecStart=/usr/bin/node /opt/splat-viewer/current/server/server.mjs",
    "Restart=on-failure",
    "KillSignal=SIGTERM",
    "NoNewPrivileges=true",
    "ProtectSystem=strict",
    "ReadWritePaths=/var/lib/splat-viewer",
    "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6"
  ]) {
    assert.match(service, new RegExp(escapeRegExp(required)));
  }
  assert.doesNotMatch(service, /DATABASE_URL\s*=/);
  assert.doesNotMatch(service, /ANALYTICS_HASH_SECRET\s*=/);

  const caddyOverride = await readFile(
    path.join(rootDir, "deployment", "systemd", "caddy-splat.conf"),
    "utf8"
  );
  assert.match(caddyOverride, /EnvironmentFile=\/etc\/splat-viewer\/caddy\.env/);
  assert.match(caddyOverride, /ExecStart=\r?\nExecStart=\/usr\/bin\/caddy run/);
  assert.match(caddyOverride, /ExecReload=\r?\nExecReload=\/usr\/bin\/caddy reload/);
  assert.match(caddyOverride, /--config \/etc\/splat-viewer\/Caddyfile/);
  assert.doesNotMatch(caddyOverride, /DATABASE_URL|ANALYTICS_HASH_SECRET/);
}

async function checkProductionSmoke() {
  const origin = "https://viewer.splat-demo.test";
  const result = await runProductionSmoke({
    origin,
    fetchImpl: createFakeFetch()
  });
  assert.equal(result.ok, true);
  assert.equal(result.origin, origin);
  assert.deepEqual(result.results.map((item) => item.status), [308, 200, 200, 200, 200]);
  assert.match(formatSmokeSummary(result), /Production HTTPS smoke basarili/);

  await assert.rejects(
    runProductionSmoke({
      origin: "http://viewer.splat-demo.test",
      fetchImpl: createFakeFetch()
    }),
    /yalnizca https/
  );
  await assert.rejects(
    runProductionSmoke({
      origin,
      fetchImpl: createFakeFetch({ hsts: "max-age=10" })
    }),
    /HSTS/
  );
  await assert.rejects(
    runProductionSmoke({
      origin,
      fetchImpl: createFakeFetch({ readinessBackend: "file" })
    }),
    /trafik icin hazir degil/
  );
  await assert.rejects(
    runProductionSmoke({
      origin,
      fetchImpl: createFakeFetch({ serverHeader: "Caddy" })
    }),
    /Server header/
  );
}

function createFakeFetch({
  hsts = "max-age=31536000; includeSubDomains",
  readinessBackend = "postgres",
  serverHeader = ""
} = {}) {
  return async (input) => {
    const url = new URL(input);
    if (url.protocol === "http:") {
      return new Response(null, {
        status: 308,
        headers: {
          location: `https://${url.hostname}${url.pathname}`
        }
      });
    }

    const headers = new Headers({
      "strict-transport-security": hsts,
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin"
    });
    if (serverHeader) headers.set("server", serverHeader);

    if (url.pathname === "/api/health") {
      headers.set("content-type", "application/json");
      return new Response(JSON.stringify({ ok: true, dataBackend: "postgres" }), {
        status: 200,
        headers
      });
    }
    if (url.pathname === "/api/ready") {
      headers.set("content-type", "application/json");
      return new Response(JSON.stringify({ ok: true, dataBackend: readinessBackend }), {
        status: 200,
        headers
      });
    }
    if (url.pathname === "/admin") {
      headers.set("content-type", "text/html; charset=utf-8");
      return new Response("<!doctype html><title>Admin</title>", { status: 200, headers });
    }
    if (url.pathname === "/favicon.ico") {
      headers.set("content-type", "image/x-icon");
      return new Response("icon", { status: 200, headers });
    }
    return new Response("not found", { status: 404, headers });
  };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
