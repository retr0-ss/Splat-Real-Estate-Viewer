// Linux host surum, izin, servis, port ve canlilik kosullarini yayin oncesi denetler.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  lstat,
  readFile,
  readlink
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { waitForLocalReadiness } from "./linux-release-manager.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaults = Object.freeze({
  phase: "prepared",
  applicationRoot: "/opt/splat-viewer",
  releasesRoot: "/opt/splat-viewer/releases",
  currentLink: "/opt/splat-viewer/current",
  stateRoot: "/var/lib/splat-viewer",
  configRoot: "/etc/splat-viewer",
  environmentFile: "/etc/splat-viewer/production.env",
  caddyEnvironmentFile: "/etc/splat-viewer/caddy.env",
  caddyFile: "/etc/splat-viewer/Caddyfile",
  applicationUnit: "/etc/systemd/system/splat-viewer.service",
  caddyDropInDir: "/etc/systemd/system/caddy.service.d",
  caddyDropIn: "/etc/systemd/system/caddy.service.d/splat-viewer.conf",
  caddyLogDir: "/var/log/caddy",
  serviceAccount: "splat-viewer",
  caddyAccount: "caddy",
  serviceName: "splat-viewer",
  commands: Object.freeze({
    caddy: "/usr/bin/caddy",
    getent: "/usr/bin/getent",
    id: "/usr/bin/id",
    node: "/usr/bin/node",
    npm: "/usr/bin/npm",
    ss: "/usr/bin/ss",
    systemctl: "/usr/bin/systemctl",
    systemdAnalyze: "/usr/bin/systemd-analyze"
  })
});
const mutablePaths = [
  "data",
  "storage",
  "downloads",
  "downloads/logos",
  "downloads/splats"
];

export async function runLinuxHostReadiness(options = {}) {
  const config = validateOptions({ ...defaults, ...options });
  const ops = options.operations || createLinuxHostOperations();
  await ops.assertHost();

  const checks = [];
  const context = {};
  const check = async (id, action) => {
    try {
      const detail = await action();
      checks.push({ id, ok: true, detail: String(detail || "ok") });
    } catch (error) {
      checks.push({ id, ok: false, detail: cleanDetail(error?.message) });
    }
  };

  await check("runtime.commands", async () => {
    for (const command of Object.values(config.commands)) await ops.executable(command);
    return `${Object.keys(config.commands).length} executable`;
  });
  await check("runtime.node", async () => {
    const requiredMajor = minimumNodeMajor(
      JSON.parse(await ops.readText(path.join(projectRoot, "package.json"))).engines?.node
    );
    const installedMajor = parseMajorVersion(
      (await ops.run(config.commands.node, ["--version"])).stdout,
      "Node.js"
    );
    if (installedMajor < requiredMajor) {
      throw new Error(`Node.js ${installedMajor}, gereken >=${requiredMajor}`);
    }
    return `Node.js ${installedMajor}, gereken >=${requiredMajor}`;
  });
  await check("runtime.systemd", async () => {
    const major = parseSystemdVersion(
      (await ops.run(config.commands.systemctl, ["--version"])).stdout
    );
    if (major < 245) throw new Error(`systemd ${major}, gereken >=245`);
    return `systemd ${major}`;
  });
  await check("runtime.caddy", async () => {
    const major = parseMajorVersion(
      (await ops.run(config.commands.caddy, ["version"])).stdout,
      "Caddy"
    );
    if (major !== 2) throw new Error(`Caddy major 2 gerekli, bulunan ${major}`);
    return "Caddy 2";
  });

  await check("account.viewer", async () => {
    context.viewer = await ops.account(config.serviceAccount);
    if (
      !Number.isSafeInteger(context.viewer.uid) ||
      context.viewer.uid < 1 ||
      !Number.isSafeInteger(context.viewer.gid) ||
      context.viewer.gid < 1 ||
      context.viewer.home !== config.stateRoot ||
      !/(?:nologin|false)$/.test(context.viewer.shell)
    ) {
      throw new Error("splat-viewer hesabi system/nologin/state home kosullarini karsilamiyor");
    }
    return `uid=${context.viewer.uid} gid=${context.viewer.gid}`;
  });
  await check("account.caddy", async () => {
    context.caddy = await ops.account(config.caddyAccount);
    if (
      !Number.isSafeInteger(context.caddy.uid) ||
      context.caddy.uid < 1 ||
      !Number.isSafeInteger(context.caddy.gid) ||
      context.caddy.gid < 1
    ) {
      throw new Error("caddy servis hesabi gecersiz");
    }
    return `uid=${context.caddy.uid} gid=${context.caddy.gid}`;
  });

  await check("filesystem.secrets", async () => {
    await assertPath(ops, config.environmentFile, {
      type: "file",
      uid: 0,
      gid: 0,
      modes: [0o600]
    });
    await assertPath(ops, config.caddyEnvironmentFile, {
      type: "file",
      uid: 0,
      gid: requiredAccount(context.caddy, "caddy").gid,
      modes: [0o640]
    });
    return "production.env 0600, caddy.env 0640";
  });
  await check("filesystem.config-directories", async () => {
    const caddy = requiredAccount(context.caddy, "caddy");
    await assertPath(ops, config.configRoot, {
      type: "directory",
      uid: 0,
      gid: caddy.gid,
      modes: [0o750]
    });
    await assertPath(ops, config.caddyDropInDir, {
      type: "directory",
      uid: 0,
      gid: 0,
      modes: [0o755]
    });
    return "config root 0750, Caddy drop-in root 0755";
  });
  await check("filesystem.config", async () => {
    const caddy = requiredAccount(context.caddy, "caddy");
    await assertPath(ops, config.caddyFile, {
      type: "file",
      uid: 0,
      gid: caddy.gid,
      modes: [0o640]
    });
    await assertPath(ops, config.applicationUnit, {
      type: "file",
      uid: 0,
      gid: 0,
      modes: [0o644]
    });
    await assertPath(ops, config.caddyDropIn, {
      type: "file",
      uid: 0,
      gid: 0,
      modes: [0o644]
    });
    return "Caddyfile ve systemd dosyalari guvenli";
  });
  await check("filesystem.templates", async () => {
    await assertSameHash(
      ops,
      config.caddyFile,
      path.join(projectRoot, "deployment", "Caddyfile")
    );
    await assertSameHash(
      ops,
      config.applicationUnit,
      path.join(projectRoot, "deployment", "systemd", "splat-viewer.service")
    );
    await assertSameHash(
      ops,
      config.caddyDropIn,
      path.join(projectRoot, "deployment", "systemd", "caddy-splat.conf")
    );
    return "3 template SHA-256 eslesiyor";
  });
  await check("filesystem.releases", async () => {
    await assertPath(ops, config.applicationRoot, {
      type: "directory",
      uid: 0,
      gid: 0,
      modes: [0o755]
    });
    await assertPath(ops, config.releasesRoot, {
      type: "directory",
      uid: 0,
      gid: 0,
      modes: [0o755]
    });
    return "application ve releases root root:root 0755";
  });
  await check("filesystem.state", async () => {
    const viewer = requiredAccount(context.viewer, "splat-viewer");
    for (const relativePath of ["", ...mutablePaths]) {
      await assertPath(ops, path.posix.resolve(config.stateRoot, relativePath), {
        type: "directory",
        uid: viewer.uid,
        gid: viewer.gid,
        modes: [0o700]
      });
    }
    return `${mutablePaths.length + 1} state dizini 0700`;
  });
  await check("filesystem.caddy-log", async () => {
    const caddy = requiredAccount(context.caddy, "caddy");
    await assertPath(ops, config.caddyLogDir, {
      type: "directory",
      uid: caddy.uid,
      gid: caddy.gid,
      modes: [0o700, 0o750]
    });
    return "Caddy log dizini guvenli";
  });

  await check("systemd.caddy", async () => {
    const properties = parseSystemctlProperties(
      (await ops.run(config.commands.systemctl, [
        "show",
        "caddy",
        "--property=LoadState,FragmentPath,UnitFileState,DropInPaths"
      ])).stdout
    );
    if (properties.LoadState !== "loaded" || properties.UnitFileState !== "enabled") {
      throw new Error("caddy.service loaded ve enabled olmali");
    }
    if (!/^\/(?:usr\/)?lib\/systemd\/system\/caddy\.service$/.test(properties.FragmentPath || "")) {
      throw new Error("caddy.service resmi paket unit yolundan gelmiyor");
    }
    if (!(properties.DropInPaths || "").split(/\s+/).includes(config.caddyDropIn)) {
      throw new Error("Caddy splat-viewer drop-in yuklenmemis");
    }
    return properties.FragmentPath;
  });
  await check("systemd.viewer", async () => {
    const properties = parseSystemctlProperties(
      (await ops.run(config.commands.systemctl, [
        "show",
        config.serviceName,
        "--property=LoadState,FragmentPath,UnitFileState"
      ])).stdout
    );
    if (
      properties.LoadState !== "loaded" ||
      properties.UnitFileState !== "enabled" ||
      properties.FragmentPath !== config.applicationUnit
    ) {
      throw new Error("splat-viewer.service loaded/enabled/template yolu gecersiz");
    }
    return properties.FragmentPath;
  });
  await check("network.private-listeners", async () => {
    const listeners = parseTcpListeners(
      (await ops.run(config.commands.ss, ["-H", "-ltn"])).stdout
    );
    assertPrivatePort(listeners, 4173);
    assertPrivatePort(listeners, 5432);
    context.listeners = listeners;
    return "4173 ve 5432 public degil";
  });
  await check("config.production-preflight", async () => {
    await ops.run(config.commands.node, [
      path.join(projectRoot, "deployment", "production-preflight.mjs"),
      "--env",
      config.environmentFile,
      "--caddyfile",
      config.caddyFile
    ]);
    return "production preflight basarili";
  });
  await check("config.caddy-adapt", async () => {
    await ops.run(config.commands.caddy, [
      "adapt",
      "--config",
      config.caddyFile,
      "--adapter",
      "caddyfile",
      "--envfile",
      config.caddyEnvironmentFile
    ]);
    return "Caddyfile adapt basarili";
  });

  if (config.phase === "live") {
    await check("live.systemd-verify", async () => {
      await ops.run(config.commands.systemdAnalyze, ["verify", config.applicationUnit]);
      return "systemd-analyze verify basarili";
    });
    await check("live.current", async () => {
      const descriptor = await ops.stat(config.currentLink);
      if (descriptor.type !== "symlink") throw new Error("current symlink degil");
      const target = path.posix.resolve(
        path.posix.dirname(config.currentLink),
        await ops.readLink(config.currentLink)
      );
      if (path.posix.dirname(target) !== config.releasesRoot) {
        throw new Error("current releases root disina cikiyor");
      }
      context.currentRelease = path.posix.basename(target);
      return context.currentRelease;
    });
    await check("live.services", async () => {
      for (const service of [config.serviceName, "caddy"]) {
        const state = (await ops.run(config.commands.systemctl, ["is-active", service]))
          .stdout.trim();
        if (state !== "active") throw new Error(`${service} aktif degil`);
      }
      return "splat-viewer ve caddy active";
    });
    await check("live.public-listeners", async () => {
      const listeners = context.listeners || parseTcpListeners(
        (await ops.run(config.commands.ss, ["-H", "-ltn"])).stdout
      );
      for (const port of [80, 443]) {
        if (
          !listeners.some(
            (listener) => listener.port === port && !isLoopbackHost(listener.host)
          )
        ) {
          throw new Error(`Caddy public portu dinlenmiyor: ${port}`);
        }
      }
      return "80 ve 443 dinleniyor";
    });
    await check("live.readiness", async () => {
      const readiness = await ops.ready();
      if (readiness?.ok !== true || readiness?.dataBackend !== "postgres") {
        throw new Error("PostgreSQL-backed readiness basarisiz");
      }
      return "HTTP 200, postgres";
    });
  }

  return {
    ok: checks.every((item) => item.ok),
    phase: config.phase,
    checkedAt: new Date().toISOString(),
    checks
  };
}

export function createLinuxHostOperations() {
  return {
    assertHost: async () => {
      if (process.platform !== "linux") throw new Error("Host readiness yalnizca Linux'ta calisir");
      if (typeof process.getuid !== "function" || process.getuid() !== 0) {
        throw new Error("Host readiness root yetkisi gerektirir");
      }
    },
    executable: (target) => access(target, constants.X_OK),
    run: runCommand,
    readText: (target) => readFile(target, "utf8"),
    readLink: (target) => readlink(target),
    stat: describePath,
    hash: fileHash,
    account: readAccount,
    ready: () => waitForLocalReadiness({ timeoutMs: 10_000 })
  };
}

async function readAccount(name) {
  const output = (await runCommand("/usr/bin/getent", ["passwd", name])).stdout.trim();
  const fields = output.split(":");
  if (fields.length < 7 || fields[0] !== name) throw new Error(`Hesap bulunamadi: ${name}`);
  return {
    uid: Number(fields[2]),
    gid: Number(fields[3]),
    home: fields[5],
    shell: fields[6]
  };
}

async function describePath(target) {
  const details = await lstat(target);
  return {
    type: details.isSymbolicLink()
      ? "symlink"
      : details.isFile()
        ? "file"
        : details.isDirectory()
          ? "directory"
          : "other",
    uid: details.uid,
    gid: details.gid,
    mode: details.mode & 0o777
  };
}

async function assertPath(ops, target, expected) {
  const descriptor = await ops.stat(target);
  if (
    descriptor.type !== expected.type ||
    descriptor.uid !== expected.uid ||
    descriptor.gid !== expected.gid ||
    !expected.modes.includes(descriptor.mode)
  ) {
    throw new Error(
      `${target}: ${descriptor.type} uid=${descriptor.uid} gid=${descriptor.gid} mode=${octal(descriptor.mode)}`
    );
  }
}

async function assertSameHash(ops, installedPath, templatePath) {
  const [installed, template] = await Promise.all([
    ops.hash(installedPath),
    ops.hash(templatePath)
  ]);
  if (installed !== template) throw new Error(`Template SHA-256 eslesmiyor: ${installedPath}`);
}

function requiredAccount(account, label) {
  if (!account) throw new Error(`${label} hesap kontrolu basarisiz`);
  return account;
}

export function parseSystemctlProperties(output) {
  return Object.fromEntries(
    String(output || "")
      .split(/\r?\n/)
      .filter((line) => line.includes("="))
      .map((line) => {
        const separator = line.indexOf("=");
        return [line.slice(0, separator), line.slice(separator + 1)];
      })
  );
}

export function parseTcpListeners(output) {
  const listeners = [];
  for (const line of String(output || "").split(/\r?\n/)) {
    const columns = line.trim().split(/\s+/);
    if (columns.length < 4) continue;
    const endpoint = columns[3];
    const separator = endpoint.lastIndexOf(":");
    const port = Number(endpoint.slice(separator + 1));
    if (separator < 1 || !Number.isInteger(port)) continue;
    const host = endpoint.slice(0, separator).replace(/^\[|\]$/g, "");
    listeners.push({ host, port });
  }
  return listeners;
}

function assertPrivatePort(listeners, port) {
  const unsafe = listeners.filter(
    (listener) => listener.port === port && !isLoopbackHost(listener.host)
  );
  if (unsafe.length) {
    throw new Error(`${port} public interface uzerinde dinleniyor: ${unsafe[0].host}`);
  }
}

function isLoopbackHost(host) {
  return host === "::1" || host === "localhost" || /^127(?:\.\d{1,3}){3}$/.test(host);
}

function parseSystemdVersion(output) {
  const match = String(output || "").match(/^systemd\s+(\d+)/m);
  if (!match) throw new Error("systemd surumu okunamadi");
  return Number(match[1]);
}

function parseMajorVersion(output, label) {
  const match = String(output || "").match(/v?(\d+)(?:\.\d+){1,2}/);
  if (!match) throw new Error(`${label} surumu okunamadi`);
  return Number(match[1]);
}

function minimumNodeMajor(requirement) {
  const match = String(requirement || "").match(/>=\s*(\d+)/);
  if (!match) throw new Error("Node engine gereksinimi desteklenmiyor");
  return Number(match[1]);
}

function validateOptions(options) {
  if (!["prepared", "live"].includes(options.phase)) {
    throw new Error("Host readiness phase prepared veya live olmalidir");
  }
  return {
    ...options,
    applicationRoot: path.posix.resolve(options.applicationRoot),
    releasesRoot: path.posix.resolve(options.releasesRoot),
    currentLink: path.posix.resolve(options.currentLink),
    stateRoot: path.posix.resolve(options.stateRoot),
    configRoot: path.posix.resolve(options.configRoot),
    caddyDropInDir: path.posix.resolve(options.caddyDropInDir)
  };
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(
      () => finish(new Error(`Komut zaman asimi: ${path.basename(command)}`)),
      options.timeoutMs || 30_000
    );
    child.stdout.on("data", (chunk) => {
      if (stdout.length < 32_000) stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 32_000) stderr += chunk.toString();
    });
    child.once("error", finish);
    child.once("exit", (code, signal) => {
      if (code === 0) finish(null, { stdout, stderr });
      else {
        const detail = cleanDetail(stderr) || String(code ?? signal ?? "unknown");
        finish(new Error(`${path.basename(command)} basarisiz: ${detail}`));
      }
    });

    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        child.kill("SIGKILL");
        reject(error);
      } else resolve(result);
    }
  });
}

async function fileHash(target) {
  return createHash("sha256").update(await readFile(target)).digest("hex");
}

function octal(mode) {
  return `0${Number(mode).toString(8).padStart(3, "0")}`;
}

function cleanDetail(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, 500);
}

export function parseLinuxHostArguments(args) {
  if (!args.length) return { phase: "prepared" };
  if (args.length !== 2 || args[0] !== "--phase" || !["prepared", "live"].includes(args[1])) {
    throw new Error("Kullanim: --phase prepared|live");
  }
  return { phase: args[1] };
}

async function runCli() {
  const report = await runLinuxHostReadiness(parseLinuxHostArguments(process.argv.slice(2)));
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.ok) process.exitCode = 1;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  runCli().catch((error) => {
    process.stderr.write(`${cleanDetail(error.message)}\n`);
    process.exitCode = 1;
  });
}
