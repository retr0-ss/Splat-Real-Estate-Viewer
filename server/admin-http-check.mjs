// Bu test scripti, admin http akisinin basari ve hata kosullarini otomatik olarak dogrular.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeAdminPasswordRecord } from "../server/adminAuth.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporaryDir = await mkdtemp(path.join(os.tmpdir(), "splat-admin-http-"));
const credentialsFile = path.join(temporaryDir, "admin-auth.json");
const password = "HTTP-Test-Admin-2026!";
const port = 4193;
const baseUrl = `http://127.0.0.1:${port}`;
let server;
let shutdownServer;

try {
  await writeAdminPasswordRecord(credentialsFile, password);
  process.env.PORT = String(port);
  process.env.HOST = "127.0.0.1";
  process.env.ADMIN_CREDENTIALS_FILE = credentialsFile;
  ({ server, shutdownServer } = await import(`../server/server.mjs?admin-http-check=${Date.now()}`));
  await waitForServer();

  const health = await fetchJson("/api/health");
  assert.equal(health.response.status, 200);
  assert.equal(health.payload.dataBackend, "file");
  const readiness = await fetchJson("/api/ready");
  assert.equal(readiness.response.status, 200);
  assert.equal(readiness.payload.ok, true);
  assert.equal(readiness.payload.dataBackend, "file");
  const statusBefore = await fetchJson("/api/admin/auth/status");
  assert.equal(statusBefore.response.status, 200);
  assert.equal(statusBefore.payload.authenticated, false);

  const anonymousSummary = await fetchJson("/api/admin/summary");
  assert.equal(anonymousSummary.response.status, 401);
  assert.equal(anonymousSummary.payload.code, "admin_auth_required");

  const crossOrigin = await fetchJson("/api/admin/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://example.invalid" },
    body: JSON.stringify({ password })
  });
  assert.equal(crossOrigin.response.status, 403);

  const wrongLogin = await login("Yanlis-HTTP-Sifresi!");
  assert.equal(wrongLogin.response.status, 401);

  const validLogin = await login(password);
  assert.equal(validLogin.response.status, 200);
  assert.equal(validLogin.payload.authenticated, true);
  assert.ok(validLogin.payload.csrfToken);
  const cookie = validLogin.response.headers.get("set-cookie")?.split(";", 1)[0];
  assert.match(cookie || "", /^splat_admin_session=/);

  const authenticatedStatus = await fetchJson("/api/admin/auth/status", {
    headers: { cookie }
  });
  assert.equal(authenticatedStatus.payload.authenticated, true);

  const authenticatedSummary = await fetchJson("/api/admin/summary", {
    headers: { cookie }
  });
  assert.equal(authenticatedSummary.response.status, 200);
  assert.equal(typeof authenticatedSummary.payload.totalVisits, "number");
  assert.equal(typeof authenticatedSummary.payload.retentionStatus.removableEvents, "number");
  assert.equal(typeof authenticatedSummary.payload.trafficStatus.blockedRequests, "number");

  const databaseStatus = await fetchJson("/api/admin/database/status", {
    headers: { cookie }
  });
  assert.equal(databaseStatus.response.status, 200);
  assert.equal(databaseStatus.payload.backend, "file");

  const missingCsrf = await fetchJson("/api/admin/backups", {
    method: "POST",
    headers: { cookie, origin: baseUrl }
  });
  assert.equal(missingCsrf.response.status, 403);
  assert.equal(missingCsrf.payload.code, "admin_csrf_invalid");

  const publicViewer = await fetch(`${baseUrl}/v/demo-2plus1`);
  assert.equal(publicViewer.status, 200);
  assert.match(await publicViewer.text(), /id="app"/);

  const logout = await fetchJson("/api/admin/auth/logout", {
    method: "POST",
    headers: {
      cookie,
      origin: baseUrl,
      "x-csrf-token": validLogin.payload.csrfToken
    }
  });
  assert.equal(logout.response.status, 200);

  const summaryAfterLogout = await fetchJson("/api/admin/summary", {
    headers: { cookie }
  });
  assert.equal(summaryAfterLogout.response.status, 401);

  console.log("Admin HTTP checks passed: liveness, readiness, login, data backend, session, CSRF, logout and public viewer.");
} finally {
  if (shutdownServer) await shutdownServer("admin-http-test");
  else if (server?.listening) {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
  await rm(temporaryDir, { recursive: true, force: true });
}

function login(candidate) {
  return fetchJson("/api/admin/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({ password: candidate })
  });
}

async function fetchJson(pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, options);
  const payload = await response.json().catch(() => ({}));
  return { response, payload };
}

async function waitForServer() {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {

    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {
      // Server startup is still in progress.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Test server did not start.");
}