// Bu test scripti, linux host bootstrap akisinin basari ve hata kosullarini otomatik olarak dogrular.

import assert from "node:assert/strict";
import {
  parseLinuxHostBootstrapArguments,
  parseStrictEnvironment,
  runLinuxHostBootstrap,
  validateBootstrapEnvironment
} from "../deployment/linux-host-bootstrap.mjs";

await checkPlanIsReadOnly();
await checkApplyFlow();
await checkUnsafeSource();
await checkUnsafeTemplate();
await checkInvalidAccount();
await checkEnvironmentMismatch();
await checkExistingCurrentRelease();
await checkUnofficialCaddy();
await checkReadinessFailure();
await checkParsersAndHostGuard();
console.log(
  "Linux host bootstrap checks passed: dry-run, secure apply, secrets, permissions and readiness."
);

async function checkPlanIsReadOnly() {
  const fake = createFakeOperations();
  const report = await runLinuxHostBootstrap(bootstrapOptions(fake.operations));
  assert.equal(report.ok, true);
  assert.equal(report.mode, "plan");
  assert.equal(report.account, "create");
  assert.equal(report.actions.length, 20);
  assert.deepEqual(fake.mutations, []);
  assert.equal(JSON.stringify(report).includes("Database-Password-2026"), false);
  assert.equal(JSON.stringify(report).includes(validEnvironment().ANALYTICS_HASH_SECRET), false);
}

async function checkApplyFlow() {
  const fake = createFakeOperations();
  const report = await runLinuxHostBootstrap({
    ...bootstrapOptions(fake.operations),
    mode: "apply"
  });
  assert.equal(report.ok, true);
  assert.equal(report.accountCreated, true);
  assert.equal(report.directoriesSecured, 11);
  assert.equal(report.files.length, 5);
  assert.deepEqual(report.servicesEnabled, ["caddy", "splat-viewer"]);
  assert.equal(report.servicesStarted, false);
  assert.equal(report.readiness, "prepared");

  assert.equal(fake.mutations[0], "account:create:splat-viewer");
  assert.equal(fake.mutations.filter((item) => item.startsWith("directory:")).length, 11);
  assert.equal(fake.mutations.filter((item) => item.startsWith("file:")).length, 5);
  const daemonIndex = fake.mutations.indexOf("systemctl:daemon-reload");
  const enableIndex = fake.mutations.indexOf("systemctl:enable:caddy:splat-viewer");
  const lastFileIndex = fake.mutations.findLastIndex((item) => item.startsWith("file:"));
  assert.equal(daemonIndex > lastFileIndex, true);
  assert.equal(enableIndex > daemonIndex, true);
  assert.equal(
    fake.systemctlActions.some((action) => ["start", "restart", "reload"].includes(action)),
    false
  );
}

async function checkUnsafeSource() {
  const fake = createFakeOperations({ sourceMode: 0o644 });
  await assert.rejects(
    runLinuxHostBootstrap(bootstrapOptions(fake.operations)),
    /root:root 0600/
  );
  assert.deepEqual(fake.mutations, []);
}

async function checkUnsafeTemplate() {
  const fake = createFakeOperations({ templateMode: 0o666 });
  await assert.rejects(
    runLinuxHostBootstrap(bootstrapOptions(fake.operations)),
    /group\/world non-writable/
  );
  assert.deepEqual(fake.mutations, []);
}

async function checkInvalidAccount() {
  const fake = createFakeOperations({ invalidCaddyAccount: true });
  await assert.rejects(
    runLinuxHostBootstrap(bootstrapOptions(fake.operations)),
    /caddy servis hesabi gecersiz/
  );
  assert.deepEqual(fake.mutations, []);
}

async function checkEnvironmentMismatch() {
  const fake = createFakeOperations({
    caddyEnvironment: {
      ...caddyEnvironment(),
      SPLAT_DOMAIN: "other.splat-demo.test"
    }
  });
  await assert.rejects(
    runLinuxHostBootstrap(bootstrapOptions(fake.operations)),
    /SPLAT_DOMAIN.*birebir ayni/
  );
  assert.deepEqual(fake.mutations, []);
}

async function checkExistingCurrentRelease() {
  const fake = createFakeOperations({ currentExists: true });
  await assert.rejects(
    runLinuxHostBootstrap(bootstrapOptions(fake.operations)),
    /current release olmayan/
  );
  assert.deepEqual(fake.mutations, []);
}

async function checkUnofficialCaddy() {
  const fake = createFakeOperations({ unofficialCaddy: true });
  await assert.rejects(
    runLinuxHostBootstrap(bootstrapOptions(fake.operations)),
    /resmi paket/
  );
  assert.deepEqual(fake.mutations, []);
}

async function checkReadinessFailure() {
  const fake = createFakeOperations({ readinessOk: false });
  await assert.rejects(
    runLinuxHostBootstrap({
      ...bootstrapOptions(fake.operations),
      mode: "apply"
    }),
    /filesystem\.config/
  );
  assert.equal(fake.mutations.length > 0, true);
}

async function checkParsersAndHostGuard() {
  assert.deepEqual(
    parseLinuxHostBootstrapArguments([
      "--production-env",
      "/root/production.env",
      "--caddy-env",
      "/root/caddy.env"
    ]),
    {
      mode: "plan",
      productionEnvSource: "/root/production.env",
      caddyEnvSource: "/root/caddy.env"
    }
  );
  assert.deepEqual(
    parseLinuxHostBootstrapArguments([
      "apply",
      "--caddy-env",
      "/root/caddy.env",
      "--production-env",
      "/root/production.env"
    ]).mode,
    "apply"
  );
  assert.throws(() => parseLinuxHostBootstrapArguments([]), /Kullanim/);
  assert.throws(
    () =>
      parseLinuxHostBootstrapArguments([
        "apply",
        "--production-env",
        "/root/one",
        "--production-env",
        "/root/two",
        "--caddy-env",
        "/root/caddy"
      ]),
    /Kullanim/
  );
  assert.throws(
    () => parseStrictEnvironment("NODE_ENV=production\nNODE_ENV=other\n", "test.env"),
    /yinelenen/
  );
  assert.throws(
    () =>
      validateBootstrapEnvironment(
        validEnvironment(),
        { ...caddyEnvironment(), EXTRA: "not-allowed" }
      ),
    /yalnizca/
  );
  assert.throws(
    () =>
      validateBootstrapEnvironment(
        validEnvironment(),
        {
          ...caddyEnvironment(),
          CADDY_ACCESS_LOG: "./relative.log"
        }
      ),
    /CADDY_ACCESS_LOG/
  );

  const hostFailure = createFakeOperations({ hostError: new Error("not_linux_root") });
  await assert.rejects(
    runLinuxHostBootstrap(bootstrapOptions(hostFailure.operations)),
    /not_linux_root/
  );
  assert.deepEqual(hostFailure.mutations, []);

  const relativePath = createFakeOperations();
  await assert.rejects(
    runLinuxHostBootstrap({
      ...bootstrapOptions(relativePath.operations),
      productionEnvSource: "relative.env"
    }),
    /mutlak Linux/
  );
}

function bootstrapOptions(operations) {
  return {
    productionEnvSource: "/root/bootstrap/production.env",
    caddyEnvSource: "/root/bootstrap/caddy.env",
    operations
  };
}

function createFakeOperations({
  sourceMode = 0o600,
  templateMode = 0o644,
  invalidCaddyAccount = false,
  caddyEnvironment: caddyEnvironmentOverride,
  currentExists = false,
  unofficialCaddy = false,
  readinessOk = true,
  hostError
} = {}) {
  const mutations = [];
  const systemctlActions = [];
  const production = validEnvironment();
  const caddy = caddyEnvironmentOverride || caddyEnvironment();
  const caddyAccount = {
    uid: invalidCaddyAccount ? Number.NaN : 992,
    gid: 992,
    home: "/var/lib/caddy",
    shell: "/usr/sbin/nologin"
  };
  let viewerAccount = null;

  const operations = {
    assertHost: async () => {
      if (hostError) throw hostError;
    },
    executable: async () => true,
    stat: async (target) => {
      const normalizedTarget = target.replaceAll("\\", "/");
      if (
        normalizedTarget.endsWith("/deployment/Caddyfile") ||
        normalizedTarget.endsWith("/deployment/systemd/splat-viewer.service") ||
        normalizedTarget.endsWith("/deployment/systemd/caddy-splat.conf")
      ) {
        return descriptor("file", 0, 0, templateMode);
      }
      if (target === "/root/bootstrap/production.env") {
        return descriptor("file", 0, 0, sourceMode);
      }
      if (target === "/root/bootstrap/caddy.env") {
        return descriptor("file", 0, 0, 0o600);
      }
      if (target === "/opt/splat-viewer/current") {
        return currentExists ? descriptor("symlink", 0, 0, 0o777) : null;
      }
      throw new Error(`unexpected_stat:${target}`);
    },
    readText: async (target) => {
      if (target.endsWith("package.json")) {
        return JSON.stringify({ engines: { node: ">=18" } });
      }
      if (target === "/root/bootstrap/production.env") return environmentText(production);
      if (target === "/root/bootstrap/caddy.env") return environmentText(caddy);
      throw new Error(`unexpected_read:${target}`);
    },
    account: async (name, options = {}) => {
      if (name === "caddy") return caddyAccount;
      if (name === "splat-viewer") {
        if (!viewerAccount && !options.optional) {
          throw new Error("viewer_account_missing");
        }
        return viewerAccount;
      }
      throw new Error(`unexpected_account:${name}`);
    },
    ensureAccount: async () => {
      mutations.push("account:create:splat-viewer");
      viewerAccount = {
        uid: 991,
        gid: 991,
        home: "/var/lib/splat-viewer",
        shell: "/usr/sbin/nologin"
      };
      return true;
    },
    ensureDirectory: async (target) => {
      mutations.push(`directory:${target}`);
      return "secured";
    },
    installFile: async (_source, destination, expected) => {
      mutations.push(`file:${destination}:${expected.replace ? "template" : "secret"}`);
      return "created";
    },
    readiness: async () => readinessOk
      ? { ok: true, checks: [] }
      : {
        ok: false,
        checks: [{ id: "filesystem.config", ok: false, detail: "mode" }]
      },
    run: async (command, args) => {
      const name = command.split("/").at(-1);
      if (name === "node" && args[0] === "--version") return output("v20.17.0\n");
      if (name === "systemctl" && args[0] === "--version") {
        return output("systemd 255 (255.4-1)\n");
      }
      if (name === "caddy" && args[0] === "version") return output("v2.11.4\n");
      if (name === "caddy" && args[0] === "adapt") return output("{}\n");
      if (name === "systemd-analyze" && args[0] === "verify") return output("");
      if (name === "systemctl" && args[0] === "show") {
        return output(
          "LoadState=loaded\n" +
          `FragmentPath=${unofficialCaddy
            ? "/etc/systemd/system/caddy.service"
            : "/usr/lib/systemd/system/caddy.service"}\n`
        );
      }
      if (name === "systemctl" && args[0] === "daemon-reload") {
        mutations.push("systemctl:daemon-reload");
        systemctlActions.push("daemon-reload");
        return output("");
      }
      if (name === "systemctl" && args[0] === "enable") {
        mutations.push(`systemctl:${args.join(":")}`);
        systemctlActions.push("enable");
        return output("");
      }
      throw new Error(`unexpected_command:${name}:${args.join(",")}`);
    }
  };

  return { operations, mutations, systemctlActions };
}

function validEnvironment() {
  return {
    NODE_ENV: "production",
    HOST: "127.0.0.1",
    PORT: "4173",
    PUBLIC_ORIGIN: "https://viewer.splat-demo.test",
    TRUST_PROXY: "loopback",
    DATA_BACKEND: "postgres",
    DATABASE_URL:
      "postgresql://splat_runtime:Database-Password-2026!@127.0.0.1:5432/splat_viewer",
    DATABASE_SSL: "disable",
    ANALYTICS_HASH_SECRET: "6kYx5XewzxGdYVh3sZ9b9n6jUHzrT8qa1W2pL4mC",
    ANALYTICS_CLEAN_RETENTION_DAYS: "730",
    ANALYTICS_SUSPICIOUS_RETENTION_DAYS: "90",
    ANALYTICS_AUDIT_RETENTION_DAYS: "180",
    SPLAT_DOMAIN: "viewer.splat-demo.test",
    ACME_EMAIL: "ops@splat-demo.test",
    CADDY_ACCESS_LOG: "/var/log/caddy/splat-access.log"
  };
}

function caddyEnvironment() {
  const production = validEnvironment();
  return {
    SPLAT_DOMAIN: production.SPLAT_DOMAIN,
    ACME_EMAIL: production.ACME_EMAIL,
    CADDY_ACCESS_LOG: production.CADDY_ACCESS_LOG
  };
}

function environmentText(environment) {
  return `${Object.entries(environment)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n")}\n`;
}

function descriptor(type, uid, gid, mode) {
  return { type, uid, gid, mode };
}

function output(stdout) {
  return { stdout, stderr: "", code: 0 };
}
