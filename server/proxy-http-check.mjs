// Bu test scripti, proxy http akisinin basari ve hata kosullarini otomatik olarak dogrular.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeAdminPasswordRecord } from "./adminAuth.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporaryDir = await mkdtemp(path.join(os.tmpdir(), "splat-proxy-http-"));
const credentialsFile = path.join(temporaryDir, "admin-auth.json");
const password = "Proxy-Test-Admin-2026!";
const originalEnvironment = captureEnvironment([
  "PORT",
  "HOST",
  "ADMIN_CREDENTIALS_FILE",
  "TRUST_PROXY",
  "PUBLIC_ORIGIN",
  "NODE_ENV"
]);

try {
  await writeAdminPasswordRecord(credentialsFile, password);
  await checkUntrustedForwardedHeaders();
  await checkTrustedLoopbackProxy();
  await checkProductionGuard();
  console.log("Proxy HTTP checks passed: spoof rejection, trusted HTTPS cookie and production guard.");
} finally {
  restoreEnvironment(originalEnvironment);
  await rm(temporaryDir, { recursive: true, force: true });
}

async function checkUntrustedForwardedHeaders() {
  const port = 4194;
  const baseUrl = `http://127.0.0.1:${port}`;
  const server = await startServer({
    port,
    trustProxy: "",
    publicOrigin: "",
    nodeEnv: "test",
    tag: "untrusted"
  });

  try {
    const spoofedOrigin = await fetchJson(baseUrl, "/api/admin/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://viewer.example.test",
        "x-forwarded-host": "viewer.example.test",
        "x-forwarded-proto": "https"
      },
      body: JSON.stringify({ password })
    });
    assert.equal(spoofedOrigin.response.status, 403);

    const localLogin = await fetchJson(baseUrl, "/api/admin/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: baseUrl,
        "x-forwarded-proto": "https",
        "x-forwarded-for": "203.0.113.20"
      },
      body: JSON.stringify({ password })
    });
    assert.equal(localLogin.response.status, 200);
    const cookie = localLogin.response.headers.get("set-cookie") || "";
    assert.match(cookie, /^splat_admin_session=/);
    assert.doesNotMatch(cookie, /;\s*Secure/i);
  } finally {
    await closeServer(server);
  }
}

async function checkTrustedLoopbackProxy() {
  const port = 4195;
  const baseUrl = `http://127.0.0.1:${port}`;
  const publicOrigin = "https://viewer.example.test";
  const server = await startServer({
    port,
    trustProxy: "loopback",
    publicOrigin,
    nodeEnv: "test",
    tag: "trusted"
  });

  try {
    const login = await fetchJson(baseUrl, "/api/admin/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: publicOrigin,
        "x-forwarded-host": "viewer.example.test",
        "x-forwarded-proto": "https",
        "x-forwarded-for": "203.0.113.21"
      },
      body: JSON.stringify({ password })
    });
    assert.equal(login.response.status, 200);
    const cookie = login.response.headers.get("set-cookie") || "";
    assert.match(cookie, /^__Host-splat_admin_session=/);
    assert.match(cookie, /;\s*Secure/i);

    const mismatchedOrigin = await fetchJson(baseUrl, "/api/admin/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://attacker.example",
        "x-forwarded-host": "viewer.example.test",
        "x-forwarded-proto": "https"
      },
      body: JSON.stringify({ password })
    });
    assert.equal(mismatchedOrigin.response.status, 403);
  } finally {
    await closeServer(server);
  }
}

async function checkProductionGuard() {
  process.env.PORT = "4196";
  process.env.HOST = "127.0.0.1";
  process.env.ADMIN_CREDENTIALS_FILE = credentialsFile;
  process.env.TRUST_PROXY = "";
  process.env.PUBLIC_ORIGIN = "";
  process.env.NODE_ENV = "production";

  await assert.rejects(
    import(`./server.mjs?proxy-http-check=production-${Date.now()}`),
    /HTTPS PUBLIC_ORIGIN zorunludur/
  );
}

async function startServer({ port, trustProxy, publicOrigin, nodeEnv, tag }) {
  process.env.PORT = String(port);
  process.env.HOST = "127.0.0.1";
  process.env.ADMIN_CREDENTIALS_FILE = credentialsFile;
  process.env.TRUST_PROXY = trustProxy;
  process.env.PUBLIC_ORIGIN = publicOrigin;
  process.env.NODE_ENV = nodeEnv;
  const { server } = await import(`./server.mjs?proxy-http-check=${tag}-${Date.now()}`);
  await waitForServer(port);
  return server;
}

async function fetchJson(baseUrl, pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, options);
  const payload = await response.json().catch(() => ({}));
  return { response, payload };
}

async function waitForServer(port) {
  const baseUrl = `http://127.0.0.1:${port}`;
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
  throw new Error(`Proxy test server did not start on ${port}.`);
}

async function closeServer(server) {
  if (!server?.listening) return;
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

function captureEnvironment(keys) {
  return new Map(keys.map((key) => [key, process.env[key]]));
}

function restoreEnvironment(snapshot) {
  for (const [key, value] of snapshot) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
