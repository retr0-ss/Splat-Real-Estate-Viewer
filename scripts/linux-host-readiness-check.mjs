// Bu test scripti, linux host readiness akisinin basari ve hata kosullarini otomatik olarak dogrular.

import assert from "node:assert/strict";
import {
  parseLinuxHostArguments,
  parseSystemctlProperties,
  parseTcpListeners,
  runLinuxHostReadiness
} from "../deployment/linux-host-readiness.mjs";

await checkPreparedHost();
await checkLiveHost();
await checkUnsafePermissions();
await checkInaccessibleReleaseRoot();
await checkPublicPrivatePorts();
await checkUnofficialCaddyUnit();
await checkLivePublicPorts();
await checkParsersAndHostGuard();
console.log(
  "Linux host readiness checks passed: versions, permissions, official units, listeners and live gate."
);

async function checkPreparedHost() {
  const report = await runLinuxHostReadiness({
    phase: "prepared",
    operations: createFakeOperations()
  });
  assert.equal(report.ok, true, JSON.stringify(report, null, 2));
  assert.equal(report.phase, "prepared");
  assert.equal(report.checks.length, 18);
  assert.equal(report.checks.every((item) => item.ok), true);
  assert.equal(JSON.stringify(report).includes("Database-Password-Secret"), false);
}

async function checkLiveHost() {
  const report = await runLinuxHostReadiness({
    phase: "live",
    operations: createFakeOperations()
  });
  assert.equal(report.ok, true);
  assert.equal(report.checks.length, 23);
  assert.equal(report.checks.find((item) => item.id === "live.current")?.detail, "release-live");
  assert.equal(report.checks.find((item) => item.id === "live.readiness")?.ok, true);
}

async function checkUnsafePermissions() {
  const report = await runLinuxHostReadiness({
    operations: createFakeOperations({
      pathOverrides: {
        "/etc/splat-viewer/production.env": descriptor("file", 0, 0, 0o644)
      }
    })
  });
  assert.equal(report.ok, false);
  assert.match(
    report.checks.find((item) => item.id === "filesystem.secrets")?.detail || "",
    /0644/
  );
}

async function checkInaccessibleReleaseRoot() {
  const report = await runLinuxHostReadiness({
    operations: createFakeOperations({
      pathOverrides: {
        "/opt/splat-viewer/releases": descriptor("directory", 0, 0, 0o750)
      }
    })
  });
  assert.equal(report.ok, false);
  assert.match(
    report.checks.find((item) => item.id === "filesystem.releases")?.detail || "",
    /0750/
  );
}

async function checkPublicPrivatePorts() {
  const report = await runLinuxHostReadiness({
    operations: createFakeOperations({ publicApplicationPort: true })
  });
  assert.equal(report.ok, false);
  assert.match(
    report.checks.find((item) => item.id === "network.private-listeners")?.detail || "",
    /4173 public/
  );
}

async function checkUnofficialCaddyUnit() {
  const report = await runLinuxHostReadiness({
    operations: createFakeOperations({ unofficialCaddyUnit: true })
  });
  assert.equal(report.ok, false);
  assert.match(
    report.checks.find((item) => item.id === "systemd.caddy")?.detail || "",
    /resmi paket/
  );
}

async function checkLivePublicPorts() {
  const report = await runLinuxHostReadiness({
    phase: "live",
    operations: createFakeOperations({ loopbackCaddyOnly: true })
  });
  assert.equal(report.ok, false);
  assert.match(
    report.checks.find((item) => item.id === "live.public-listeners")?.detail || "",
    /public portu/
  );
}

async function checkParsersAndHostGuard() {
  assert.deepEqual(parseLinuxHostArguments([]), { phase: "prepared" });
  assert.deepEqual(parseLinuxHostArguments(["--phase", "live"]), { phase: "live" });
  assert.throws(() => parseLinuxHostArguments(["--phase", "other"]), /Kullanim/);
  assert.deepEqual(
    parseSystemctlProperties("LoadState=loaded\nFragmentPath=/lib/systemd/system/caddy.service\n"),
    {
      LoadState: "loaded",
      FragmentPath: "/lib/systemd/system/caddy.service"
    }
  );
  assert.deepEqual(
    parseTcpListeners(
      "LISTEN 0 4096 127.0.0.1:4173 0.0.0.0:*\n" +
      "LISTEN 0 4096 [::]:443 [::]:*\n"
    ),
    [
      { host: "127.0.0.1", port: 4173 },
      { host: "::", port: 443 }
    ]
  );
  await assert.rejects(
    runLinuxHostReadiness({
      operations: createFakeOperations({ hostError: new Error("not_linux_root") })
    }),
    /not_linux_root/
  );
}

function createFakeOperations({
  pathOverrides = {},
  publicApplicationPort = false,
  unofficialCaddyUnit = false,
  loopbackCaddyOnly = false,
  hostError
} = {}) {
  const viewer = { uid: 991, gid: 991, home: "/var/lib/splat-viewer", shell: "/usr/sbin/nologin" };
  const caddy = { uid: 992, gid: 992, home: "/var/lib/caddy", shell: "/usr/sbin/nologin" };
  const paths = {
    "/etc/splat-viewer": descriptor("directory", 0, caddy.gid, 0o750),
    "/etc/splat-viewer/production.env": descriptor("file", 0, 0, 0o600),
    "/etc/splat-viewer/caddy.env": descriptor("file", 0, caddy.gid, 0o640),
    "/etc/splat-viewer/Caddyfile": descriptor("file", 0, caddy.gid, 0o640),
    "/etc/systemd/system/splat-viewer.service": descriptor("file", 0, 0, 0o644),
    "/etc/systemd/system/caddy.service.d": descriptor("directory", 0, 0, 0o755),
    "/etc/systemd/system/caddy.service.d/splat-viewer.conf": descriptor("file", 0, 0, 0o644),
    "/opt/splat-viewer": descriptor("directory", 0, 0, 0o755),
    "/opt/splat-viewer/releases": descriptor("directory", 0, 0, 0o755),
    "/var/lib/splat-viewer": descriptor("directory", viewer.uid, viewer.gid, 0o700),
    "/var/lib/splat-viewer/data": descriptor("directory", viewer.uid, viewer.gid, 0o700),
    "/var/lib/splat-viewer/storage": descriptor("directory", viewer.uid, viewer.gid, 0o700),
    "/var/lib/splat-viewer/downloads": descriptor("directory", viewer.uid, viewer.gid, 0o700),
    "/var/lib/splat-viewer/downloads/logos": descriptor("directory", viewer.uid, viewer.gid, 0o700),
    "/var/lib/splat-viewer/downloads/splats": descriptor("directory", viewer.uid, viewer.gid, 0o700),
    "/var/log/caddy": descriptor("directory", caddy.uid, caddy.gid, 0o750),
    "/opt/splat-viewer/current": descriptor("symlink", 0, 0, 0o777),
    ...pathOverrides
  };

  return {
    assertHost: async () => {
      if (hostError) throw hostError;
    },
    executable: async () => true,
    readText: async () => JSON.stringify({ engines: { node: ">=18" } }),
    readLink: async () => "/opt/splat-viewer/releases/release-live",
    stat: async (target) => {
      const result = paths[target];
      if (!result) throw new Error(`missing_path:${target}`);
      return result;
    },
    hash: async (target) => {
      if (target.endsWith("Caddyfile")) return "caddy-hash";
      if (target.endsWith("splat-viewer.service")) return "viewer-unit-hash";
      if (target.endsWith("splat-viewer.conf") || target.endsWith("caddy-splat.conf")) {
        return "caddy-dropin-hash";
      }
      throw new Error(`unexpected_hash_path:${target}`);
    },
    account: async (name) => name === "splat-viewer" ? viewer : caddy,
    ready: async () => ({ ok: true, dataBackend: "postgres" }),
    run: async (command, args) => fakeCommand({
      command,
      args,
      publicApplicationPort,
      unofficialCaddyUnit,
      loopbackCaddyOnly
    })
  };
}

function fakeCommand({
  command,
  args,
  publicApplicationPort,
  unofficialCaddyUnit,
  loopbackCaddyOnly
}) {
  const name = command.split("/").at(-1);
  if (name === "node" && args[0] === "--version") return output("v20.17.0\n");
  if (name === "node") return output("Production preflight passed: Database-Password-Secret\n");
  if (name === "caddy" && args[0] === "version") return output("v2.11.4\n");
  if (name === "caddy") return output("Valid configuration\n");
  if (name === "systemd-analyze") return output("");
  if (name === "ss") {
    const appHost = publicApplicationPort ? "0.0.0.0" : "127.0.0.1";
    const caddyHost = loopbackCaddyOnly ? "127.0.0.1" : "0.0.0.0";
    return output(
      `LISTEN 0 4096 ${appHost}:4173 0.0.0.0:*\n` +
      "LISTEN 0 244 127.0.0.1:5432 0.0.0.0:*\n" +
      `LISTEN 0 4096 ${caddyHost}:80 0.0.0.0:*\n` +
      `LISTEN 0 4096 ${caddyHost}:443 0.0.0.0:*\n`
    );
  }
  if (name === "systemctl" && args[0] === "--version") {
    return output("systemd 255 (255.4-1)\n");
  }
  if (name === "systemctl" && args[0] === "is-active") return output("active\n");
  if (name === "systemctl" && args[0] === "show" && args[1] === "caddy") {
    return output(
      "LoadState=loaded\n" +
      `FragmentPath=${unofficialCaddyUnit
        ? "/etc/systemd/system/caddy.service"
        : "/usr/lib/systemd/system/caddy.service"}\n` +
      "UnitFileState=enabled\n" +
      "DropInPaths=/etc/systemd/system/caddy.service.d/splat-viewer.conf\n"
    );
  }
  if (name === "systemctl" && args[0] === "show" && args[1] === "splat-viewer") {
    return output(
      "LoadState=loaded\n" +
      "FragmentPath=/etc/systemd/system/splat-viewer.service\n" +
      "UnitFileState=enabled\n"
    );
  }
  throw new Error(`unexpected_command:${name}:${args.join(",")}`);
}

function descriptor(type, uid, gid, mode) {
  return { type, uid, gid, mode };
}

function output(stdout) {
  return { stdout, stderr: "" };
}
