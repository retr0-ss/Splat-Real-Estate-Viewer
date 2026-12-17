// Bu test scripti, production readiness akisinin basari ve hata kosullarini otomatik olarak dogrular.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatPreflightSummary,
  loadEnvironmentFile,
  runProductionPreflight
} from "../deployment/production-preflight.mjs";
import { createGracefulShutdown } from "../server/gracefulShutdown.mjs";
import {
  parsePublicOrigin,
  parseTrustedProxyAddresses,
  validateRuntimeSecurityConfig
} from "../server/runtimeConfig.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const caddyfilePath = path.join(rootDir, "deployment", "Caddyfile");
const temporaryDir = await mkdtemp(path.join(os.tmpdir(), "splat-production-readiness-"));

try {
  await checkRuntimeConfiguration();
  await checkProductionPreflight();
  await checkGracefulShutdown();
  console.log("Production readiness checks passed: config, secrets, Caddy, readiness policy and graceful shutdown.");
} finally {
  await rm(temporaryDir, { recursive: true, force: true });
}

async function checkRuntimeConfiguration() {
  const environment = validEnvironment();
  const config = validateRuntimeSecurityConfig({ environment });
  assert.equal(config.productionMode, true);
  assert.equal(config.dataBackend, "postgres");
  assert.equal(config.database.host, "127.0.0.1");
  const ipv6Config = validateRuntimeSecurityConfig({
    environment: {
      ...environment,
      DATABASE_URL: "postgresql://splat_runtime:Database-Password-2026!@[::1]:5432/splat_viewer"
    }
  });
  assert.equal(ipv6Config.database.host, "::1");

  assert.deepEqual(validateRuntimeSecurityConfig({ environment: { NODE_ENV: "test" } }), {
    productionMode: false
  });
  assert.equal(parsePublicOrigin("https://viewer.splat-demo.test").hostname, "viewer.splat-demo.test");
  assert.deepEqual([...parseTrustedProxyAddresses("loopback")].sort(), ["127.0.0.1", "::1"]);

  await rejectsConfig(environment, { PUBLIC_ORIGIN: "http://viewer.splat-demo.test" }, /HTTPS PUBLIC_ORIGIN/);
  await rejectsConfig(environment, { TRUST_PROXY: "" }, /TRUST_PROXY zorunludur/);
  await rejectsConfig(environment, { DATA_BACKEND: "file" }, /DATA_BACKEND=postgres/);
  await rejectsConfig(environment, { ANALYTICS_HASH_SECRET: "short" }, /en az 32 baytlik/);
  await rejectsConfig(environment, { DATABASE_URL: "" }, /DATABASE_URL zorunludur/);
  await rejectsConfig(environment, {
    DATABASE_URL: "postgresql://splat_runtime:short@127.0.0.1:5432/splat_viewer"
  }, /PostgreSQL parolasi en az 16 baytlik/);
  await rejectsConfig(environment, {
    DATABASE_URL: "postgresql://splat_runtime:Database-Password-2026!@db.internal:5432/splat_viewer",
    DATABASE_SSL: "disable"
  }, /Uzak production PostgreSQL/);
  await rejectsConfig(environment, { DATABASE_SSL: "no-verify" }, /no-verify kullanilamaz/);
  await rejectsConfig(environment, { ANALYTICS_CLEAN_RETENTION_DAYS: "6" }, /7 ile 3650/);
  await rejectsConfig(environment, { ANALYTICS_AUDIT_RETENTION_DAYS: "90.5" }, /tam sayi/);
}

async function checkProductionPreflight() {
  const environment = validEnvironment();
  const result = await runProductionPreflight({ environment, caddyfilePath });
  assert.equal(result.ok, true);
  assert.equal(result.domain, "viewer.splat-demo.test");

  const summary = formatPreflightSummary(result);
  assert.match(summary, /Production preflight basarili/);
  assert.doesNotMatch(summary, /Database-Password-2026/);
  assert.equal(summary.includes(environment.ANALYTICS_HASH_SECRET), false);

  await assert.rejects(
    runProductionPreflight({
      environment: { ...environment, SPLAT_DOMAIN: "other.splat-demo.test" },
      caddyfilePath
    }),
    /SPLAT_DOMAIN ile PUBLIC_ORIGIN/
  );

  const invalidCaddyfile = path.join(temporaryDir, "Caddyfile.invalid");
  const caddyText = await readFile(caddyfilePath, "utf8");
  await writeFile(invalidCaddyfile, caddyText.replace("health_uri /api/ready", "health_uri /api/health"), "utf8");
  await assert.rejects(
    runProductionPreflight({ environment, caddyfilePath: invalidCaddyfile }),
    /readiness health check/
  );

  const envFile = path.join(temporaryDir, "production.env");
  await writeFile(envFile, "NODE_ENV=production\nQUOTED_VALUE=\"hello world\"\n", "utf8");
  assert.deepEqual(await loadEnvironmentFile(envFile), {
    NODE_ENV: "production",
    QUOTED_VALUE: "hello world"
  });
}

async function checkGracefulShutdown() {
  const order = [];
  const server = createFakeServer(order);
  const shutdown = createGracefulShutdown({
    server,
    drain: async () => order.push("drain"),
    closeResources: async () => order.push("resources"),
    logger: { log: () => undefined, error: () => undefined }
  });
  const first = shutdown("test");
  const second = shutdown("duplicate");
  assert.strictEqual(first, second);
  await first;
  assert.deepEqual(order, ["server-close", "idle-close", "drain", "resources"]);

  const failingOrder = [];
  const failingShutdown = createGracefulShutdown({
    server: createFakeServer(failingOrder),
    drain: async () => {
      failingOrder.push("drain");
      throw new Error("drain failed");
    },
    closeResources: async () => failingOrder.push("resources"),
    logger: { log: () => undefined, error: () => undefined }
  });
  await assert.rejects(failingShutdown("test-failure"), /drain failed/);
  assert.deepEqual(failingOrder, ["server-close", "idle-close", "drain", "resources"]);

  const timeoutOrder = [];
  const timeoutShutdown = createGracefulShutdown({
    server: createFakeServer(timeoutOrder),
    drain: () => new Promise(() => undefined),
    timeoutMs: 20,
    logger: { log: () => undefined, error: () => undefined }
  });
  await assert.rejects(timeoutShutdown("test-timeout"), /20 ms/);
  assert.deepEqual(timeoutOrder, ["server-close", "idle-close", "force-close"]);
}

function validEnvironment() {
  return {
    NODE_ENV: "production",
    HOST: "127.0.0.1",
    PORT: "4173",
    PUBLIC_ORIGIN: "https://viewer.splat-demo.test",
    TRUST_PROXY: "loopback",
    DATA_BACKEND: "postgres",
    DATABASE_URL: "postgresql://splat_runtime:Database-Password-2026!@127.0.0.1:5432/splat_viewer",
    DATABASE_SSL: "disable",
    ANALYTICS_HASH_SECRET: "6kYx5XewzxGdYVh3sZ9b9n6jUHzrT8qa1W2pL4mC",
    ANALYTICS_CLEAN_RETENTION_DAYS: "730",
    ANALYTICS_SUSPICIOUS_RETENTION_DAYS: "90",
    ANALYTICS_AUDIT_RETENTION_DAYS: "180",
    SPLAT_DOMAIN: "viewer.splat-demo.test",
    ACME_EMAIL: "ops@splat-demo.test"
  };
}

async function rejectsConfig(environment, override, expected) {
  assert.throws(
    () => validateRuntimeSecurityConfig({ environment: { ...environment, ...override } }),
    expected
  );
}

function createFakeServer(order) {
  const server = new EventEmitter();
  server.listening = true;
  server.close = (callback) => {
    order.push("server-close");
    server.listening = false;
    callback();
    server.emit("close");
  };
  server.closeIdleConnections = () => order.push("idle-close");
  server.closeAllConnections = () => order.push("force-close");
  return server;
}
