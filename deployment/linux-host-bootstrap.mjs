// Linux sunucuda hesap, dizin, izin ve servis dosyalarini guvenli bicimde hazirlar.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  chmod,
  chown,
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseSystemctlProperties,
  runLinuxHostReadiness
} from "./linux-host-readiness.mjs";
import { runProductionPreflight } from "./production-preflight.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultConfig = Object.freeze({
  mode: "plan",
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
    nologin: "/usr/sbin/nologin",
    npm: "/usr/bin/npm",
    ss: "/usr/bin/ss",
    systemctl: "/usr/bin/systemctl",
    systemdAnalyze: "/usr/bin/systemd-analyze",
    useradd: "/usr/sbin/useradd"
  }),
  templates: Object.freeze({
    caddyFile: path.join(projectRoot, "deployment", "Caddyfile"),
    applicationUnit: path.join(
      projectRoot,
      "deployment",
      "systemd",
      "splat-viewer.service"
    ),
    caddyDropIn: path.join(
      projectRoot,
      "deployment",
      "systemd",
      "caddy-splat.conf"
    )
  })
});
const mutableStatePaths = Object.freeze([
  "",
  "data",
  "storage",
  "downloads",
  "downloads/logos",
  "downloads/splats"
]);

export async function runLinuxHostBootstrap(options = {}) {
  const config = validateOptions({
    ...defaultConfig,
    ...options,
    commands: { ...defaultConfig.commands, ...(options.commands || {}) },
    templates: { ...defaultConfig.templates, ...(options.templates || {}) }
  });
  const ops = options.operations || createLinuxHostBootstrapOperations(config);
  await ops.assertHost();

  for (const command of Object.values(config.commands)) await ops.executable(command);
  await assertRuntimeVersions(ops, config);

  const caddyAccount = await ops.account(config.caddyAccount);
  assertCaddyAccount(caddyAccount);
  const viewerAccount = await ops.account(config.serviceAccount, { optional: true });
  if (viewerAccount) assertViewerAccount(viewerAccount, config);

  await assertSourceFile(ops, config.productionEnvSource);
  await assertSourceFile(ops, config.caddyEnvSource);
  for (const template of Object.values(config.templates)) {
    await assertTemplateFile(ops, template);
  }
  await assertEmptyHost(ops, config.currentLink);
  await assertOfficialCaddyUnit(ops, config);

  const productionEnvironment = parseStrictEnvironment(
    await ops.readText(config.productionEnvSource),
    "production.env"
  );
  const caddyEnvironment = parseStrictEnvironment(
    await ops.readText(config.caddyEnvSource),
    "caddy.env"
  );
  validateBootstrapEnvironment(
    productionEnvironment,
    caddyEnvironment,
    config.caddyLogDir
  );
  await runProductionPreflight({
    environment: productionEnvironment,
    caddyfilePath: config.templates.caddyFile
  });
  await ops.run(config.commands.caddy, [
    "adapt",
    "--config",
    config.templates.caddyFile,
    "--adapter",
    "caddyfile",
    "--envfile",
    config.caddyEnvSource
  ]);
  const plan = createBootstrapPlan(config, Boolean(viewerAccount));
  if (config.mode === "plan") {
    return {
      ok: true,
      mode: "plan",
      checkedAt: new Date().toISOString(),
      account: viewerAccount ? "existing" : "create",
      actions: plan
    };
  }

  const accountCreated = await ops.ensureAccount(config);
  const activeViewerAccount = await ops.account(config.serviceAccount);
  assertViewerAccount(activeViewerAccount, config);

  for (const directory of directorySpecifications(
    config,
    activeViewerAccount,
    caddyAccount
  )) {
    await ops.ensureDirectory(directory.path, directory);
  }

  const fileResults = [];
  for (const file of fileSpecifications(config, caddyAccount)) {
    const result = await ops.installFile(file.source, file.destination, file);
    fileResults.push({ target: file.destination, result });
  }

  await ops.run(config.commands.systemctl, ["daemon-reload"]);
  await ops.run(config.commands.systemctl, [
    "enable",
    "caddy",
    config.serviceName
  ]);

  const readiness = await ops.readiness(config);
  if (readiness?.ok !== true) {
    const failed = (readiness?.checks || [])
      .filter((item) => !item.ok)
      .map((item) => item.id)
      .join(", ");
    throw new Error(`Bootstrap sonrasi host readiness basarisiz: ${failed || "unknown"}`);
  }

  return {
    ok: true,
    mode: "apply",
    completedAt: new Date().toISOString(),
    accountCreated,
    directoriesSecured: directorySpecifications(
      config,
      activeViewerAccount,
      caddyAccount
    ).length,
    files: fileResults,
    servicesEnabled: ["caddy", config.serviceName],
    servicesStarted: false,
    readiness: "prepared"
  };
}

export function createLinuxHostBootstrapOperations(configOverrides = {}) {
  const config = validateOptions({
    ...defaultConfig,
    ...configOverrides,
    commands: { ...defaultConfig.commands, ...(configOverrides.commands || {}) },
    templates: { ...defaultConfig.templates, ...(configOverrides.templates || {}) },
    productionEnvSource:
      configOverrides.productionEnvSource || "/root/splat-viewer/production.env",
    caddyEnvSource:
      configOverrides.caddyEnvSource || "/root/splat-viewer/caddy.env"
  });
  return {
    assertHost: assertLinuxRoot,
    executable: (target) => accessExecutable(target),
    run: runCommand,
    stat: describeOptionalPath,
    readText: (target) => readFile(target, "utf8"),
    account: (name, options) =>
      readAccount(config.commands.getent, name, options),
    ensureAccount: () => ensureServiceAccount(config),
    ensureDirectory,
    installFile: installFileAtomically,
    readiness: () =>
      runLinuxHostReadiness({
        phase: "prepared",
        applicationRoot: config.applicationRoot,
        releasesRoot: config.releasesRoot,
        currentLink: config.currentLink,
        stateRoot: config.stateRoot,
        configRoot: config.configRoot,
        environmentFile: config.environmentFile,
        caddyEnvironmentFile: config.caddyEnvironmentFile,
        caddyFile: config.caddyFile,
        applicationUnit: config.applicationUnit,
        caddyDropInDir: config.caddyDropInDir,
        caddyDropIn: config.caddyDropIn,
        caddyLogDir: config.caddyLogDir,
        serviceAccount: config.serviceAccount,
        caddyAccount: config.caddyAccount,
        serviceName: config.serviceName,
        commands: {
          caddy: config.commands.caddy,
          getent: config.commands.getent,
          id: config.commands.id,
          node: config.commands.node,
          npm: config.commands.npm,
          ss: config.commands.ss,
          systemctl: config.commands.systemctl,
          systemdAnalyze: config.commands.systemdAnalyze
        }
      })
  };
}

function createBootstrapPlan(config, accountExists) {
  return [
    {
      id: "account.viewer",
      operation: accountExists ? "verify" : "create",
      target: config.serviceAccount
    },
    ...directorySpecifications(
      config,
      { uid: "<viewer>", gid: "<viewer>" },
      { uid: "<caddy>", gid: "<caddy>" }
    ).map((item) => ({
      id: "directory.secure",
      operation: "reconcile",
      target: item.path,
      mode: octal(item.mode)
    })),
    ...fileSpecifications(config, { gid: "<caddy>" }).map((item) => ({
      id: item.replace ? "file.template" : "file.secret",
      operation: item.replace ? "atomic-install" : "install-if-matching",
      target: item.destination,
      mode: octal(item.mode)
    })),
    {
      id: "systemd.reload",
      operation: "daemon-reload",
      target: "systemd"
    },
    {
      id: "systemd.enable",
      operation: "enable-without-start",
      target: `caddy,${config.serviceName}`
    },
    {
      id: "readiness.prepared",
      operation: "verify",
      target: "prepared"
    }
  ];
}

function directorySpecifications(config, viewer, caddy) {
  return [
    owner(config.applicationRoot, 0, 0, 0o755),
    owner(config.releasesRoot, 0, 0, 0o755),
    owner(config.configRoot, 0, caddy.gid, 0o750),
    owner(config.caddyDropInDir, 0, 0, 0o755),
    ...mutableStatePaths.map((relativePath) =>
      owner(
        path.posix.resolve(config.stateRoot, relativePath),
        viewer.uid,
        viewer.gid,
        0o700
      )
    ),
    owner(config.caddyLogDir, caddy.uid, caddy.gid, 0o750)
  ];
}

function fileSpecifications(config, caddy) {
  return [
    fileSpec(
      config.productionEnvSource,
      config.environmentFile,
      0,
      0,
      0o600,
      false
    ),
    fileSpec(
      config.caddyEnvSource,
      config.caddyEnvironmentFile,
      0,
      caddy.gid,
      0o640,
      false
    ),
    fileSpec(
      config.templates.caddyFile,
      config.caddyFile,
      0,
      caddy.gid,
      0o640,
      true
    ),
    fileSpec(
      config.templates.applicationUnit,
      config.applicationUnit,
      0,
      0,
      0o644,
      true
    ),
    fileSpec(
      config.templates.caddyDropIn,
      config.caddyDropIn,
      0,
      0,
      0o644,
      true
    )
  ];
}

function owner(target, uid, gid, mode) {
  return { path: target, uid, gid, mode };
}

function fileSpec(source, destination, uid, gid, mode, replace) {
  return { source, destination, uid, gid, mode, replace };
}

async function assertRuntimeVersions(ops, config) {
  const requiredNodeMajor = minimumNodeMajor(
    JSON.parse(await ops.readText(path.join(projectRoot, "package.json"))).engines?.node
  );
  const nodeMajor = parseMajorVersion(
    (await ops.run(config.commands.node, ["--version"])).stdout,
    "Node.js"
  );
  if (nodeMajor < requiredNodeMajor) {
    throw new Error(`Node.js ${nodeMajor}, gereken >=${requiredNodeMajor}`);
  }
  const systemdMajor = parseSystemdVersion(
    (await ops.run(config.commands.systemctl, ["--version"])).stdout
  );
  if (systemdMajor < 245) {
    throw new Error(`systemd ${systemdMajor}, gereken >=245`);
  }
  const caddyMajor = parseMajorVersion(
    (await ops.run(config.commands.caddy, ["version"])).stdout,
    "Caddy"
  );
  if (caddyMajor !== 2) throw new Error(`Caddy major 2 gerekli, bulunan ${caddyMajor}`);
}

async function assertSourceFile(ops, target) {
  const descriptor = await ops.stat(target);
  if (
    !descriptor ||
    descriptor.type !== "file" ||
    descriptor.uid !== 0 ||
    descriptor.gid !== 0 ||
    descriptor.mode !== 0o600
  ) {
    throw new Error(`${target}: root:root 0600 normal dosya olmali`);
  }
}

async function assertTemplateFile(ops, target) {
  const descriptor = await ops.stat(target);
  if (
    !descriptor ||
    descriptor.type !== "file" ||
    descriptor.uid !== 0 ||
    descriptor.gid !== 0 ||
    (descriptor.mode & 0o022) !== 0
  ) {
    throw new Error(`Guvenilir template root-owned ve group/world non-writable olmali: ${target}`);
  }
}

async function assertEmptyHost(ops, currentLink) {
  if (await ops.stat(currentLink)) {
    throw new Error("Host bootstrap yalnizca current release olmayan hazir hostta calisir");
  }
}

async function assertOfficialCaddyUnit(ops, config) {
  const properties = parseSystemctlProperties(
    (await ops.run(config.commands.systemctl, [
      "show",
      "caddy",
      "--property=LoadState,FragmentPath"
    ])).stdout
  );
  if (
    properties.LoadState !== "loaded" ||
    !/^\/(?:usr\/)?lib\/systemd\/system\/caddy\.service$/.test(
      properties.FragmentPath || ""
    )
  ) {
    throw new Error("Caddy resmi paket service unit'i yuklu olmali");
  }
}

function assertViewerAccount(account, config) {
  if (
    !account ||
    !Number.isSafeInteger(account.uid) ||
    account.uid < 1 ||
    !Number.isSafeInteger(account.gid) ||
    account.gid < 1 ||
    account.home !== config.stateRoot ||
    !/(?:nologin|false)$/.test(account.shell)
  ) {
    throw new Error("splat-viewer hesabi system/nologin/state home kosullarini karsilamiyor");
  }
}

function assertCaddyAccount(account) {
  if (
    !account ||
    !Number.isSafeInteger(account.uid) ||
    account.uid < 1 ||
    !Number.isSafeInteger(account.gid) ||
    account.gid < 1
  ) {
    throw new Error("caddy servis hesabi gecersiz");
  }
}

export function validateBootstrapEnvironment(
  productionEnvironment,
  caddyEnvironment,
  caddyLogDir = defaultConfig.caddyLogDir
) {
  const required = ["SPLAT_DOMAIN", "ACME_EMAIL", "CADDY_ACCESS_LOG"];
  const caddyKeys = Object.keys(caddyEnvironment).sort();
  if (
    caddyKeys.length !== required.length ||
    required.some((key) => !caddyKeys.includes(key))
  ) {
    throw new Error(`caddy.env yalnizca su anahtarlari icermeli: ${required.join(", ")}`);
  }
  for (const key of required) {
    if (
      !String(caddyEnvironment[key] || "").trim() ||
      caddyEnvironment[key] !== productionEnvironment[key]
    ) {
      throw new Error(`${key} production.env ve caddy.env icinde birebir ayni olmali`);
    }
  }

  const logPath = String(caddyEnvironment.CADDY_ACCESS_LOG);
  if (
    !path.posix.isAbsolute(logPath) ||
    path.posix.dirname(path.posix.resolve(logPath)) !== path.posix.resolve(caddyLogDir) ||
    !/^[A-Za-z0-9._-]+\.log$/.test(path.posix.basename(logPath))
  ) {
    throw new Error(`CADDY_ACCESS_LOG dogrudan ${caddyLogDir} altinda olmali`);
  }
  return true;
}

export function parseStrictEnvironment(content, label = "environment") {
  const result = {};
  for (const [index, sourceLine] of String(content || "").split(/\r?\n/).entries()) {
    const line = sourceLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Z][A-Z0-9_]*)=(.*)$/);
    if (!match) throw new Error(`${label}:${index + 1} gecerli KEY=value formunda degil`);
    if (Object.hasOwn(result, match[1])) {
      throw new Error(`${label}:${index + 1} yinelenen anahtar: ${match[1]}`);
    }
    result[match[1]] = unquote(match[2].trim());
  }
  return result;
}

async function ensureServiceAccount(config) {
  if (await readAccount(config.commands.getent, config.serviceAccount, { optional: true })) {
    return false;
  }
  await runCommand(config.commands.useradd, [
    "--system",
    "--user-group",
    "--home-dir",
    config.stateRoot,
    "--shell",
    config.commands.nologin,
    "--no-create-home",
    config.serviceAccount
  ]);
  return true;
}

async function ensureDirectory(target, expected) {
  const before = await describeOptionalPath(target);
  if (before && before.type !== "directory") {
    throw new Error(`Dizin hedefi normal dizin degil: ${target}`);
  }
  await mkdir(target, { recursive: true, mode: expected.mode });
  const after = await describeOptionalPath(target);
  if (!after || after.type !== "directory") {
    throw new Error(`Dizin olusturulamadi: ${target}`);
  }
  await chown(target, expected.uid, expected.gid);
  await chmod(target, expected.mode);
  return before &&
    before.uid === expected.uid &&
    before.gid === expected.gid &&
    before.mode === expected.mode
    ? "unchanged"
    : "secured";
}

async function installFileAtomically(source, destination, expected) {
  const sourceDescriptor = await describeOptionalPath(source);
  if (!sourceDescriptor || sourceDescriptor.type !== "file") {
    throw new Error(`Kaynak normal dosya degil: ${source}`);
  }
  const destinationDescriptor = await describeOptionalPath(destination);
  if (destinationDescriptor && destinationDescriptor.type !== "file") {
    throw new Error(`Hedef normal dosya degil: ${destination}`);
  }

  const sourceHash = await fileHash(source);
  const destinationHash = destinationDescriptor
    ? await fileHash(destination)
    : null;
  if (destinationHash && destinationHash !== sourceHash && !expected.replace) {
    throw new Error(`Mevcut secret farkli; bootstrap ezmeyecek: ${destination}`);
  }
  if (destinationHash === sourceHash) {
    await chown(destination, expected.uid, expected.gid);
    await chmod(destination, expected.mode);
    return metadataMatches(destinationDescriptor, expected) ? "unchanged" : "secured";
  }

  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await copyFile(source, temporary, constants.COPYFILE_EXCL);
    if (await fileHash(temporary) !== sourceHash) {
      throw new Error(`Atomik kopya SHA-256 eslesmiyor: ${destination}`);
    }
    await chown(temporary, expected.uid, expected.gid);
    await chmod(temporary, expected.mode);
    const handle = await open(temporary, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
  return destinationDescriptor ? "updated" : "created";
}

function metadataMatches(descriptor, expected) {
  return descriptor &&
    descriptor.uid === expected.uid &&
    descriptor.gid === expected.gid &&
    descriptor.mode === expected.mode;
}

async function readAccount(getentCommand, name, { optional = false } = {}) {
  const result = await runCommand(getentCommand, ["passwd", name], {
    acceptedExitCodes: optional ? [0, 2] : [0]
  });
  if (result.code === 2) return null;
  const fields = result.stdout.trim().split(":");
  if (fields.length < 7 || fields[0] !== name) {
    throw new Error(`Hesap kaydi gecersiz: ${name}`);
  }
  return {
    uid: Number(fields[2]),
    gid: Number(fields[3]),
    home: fields[5],
    shell: fields[6]
  };
}

async function describeOptionalPath(target) {
  try {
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
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function accessExecutable(target) {
  const descriptor = await describeOptionalPath(target);
  if (!descriptor || descriptor.type !== "file") {
    throw new Error(`Executable bulunamadi: ${target}`);
  }
  await access(target, constants.X_OK);
}

function assertLinuxRoot() {
  if (process.platform !== "linux") {
    throw new Error("Host bootstrap yalnizca Linux'ta calisir");
  }
  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    throw new Error("Host bootstrap root yetkisi gerektirir");
  }
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const accepted = options.acceptedExitCodes || [0];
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
      if (accepted.includes(code)) finish(null, { stdout, stderr, code });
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

function validateOptions(options) {
  if (!["plan", "apply"].includes(options.mode)) {
    throw new Error("Host bootstrap mode plan veya apply olmalidir");
  }
  for (const [label, value] of [
    ["--production-env", options.productionEnvSource],
    ["--caddy-env", options.caddyEnvSource]
  ]) {
    if (!value || !path.posix.isAbsolute(value)) {
      throw new Error(`${label} mutlak Linux dosya yolu olmalidir`);
    }
  }

  const normalized = {
    ...options,
    applicationRoot: path.posix.resolve(options.applicationRoot),
    releasesRoot: path.posix.resolve(options.releasesRoot),
    currentLink: path.posix.resolve(options.currentLink),
    stateRoot: path.posix.resolve(options.stateRoot),
    configRoot: path.posix.resolve(options.configRoot),
    environmentFile: path.posix.resolve(options.environmentFile),
    caddyEnvironmentFile: path.posix.resolve(options.caddyEnvironmentFile),
    caddyFile: path.posix.resolve(options.caddyFile),
    applicationUnit: path.posix.resolve(options.applicationUnit),
    caddyDropInDir: path.posix.resolve(options.caddyDropInDir),
    caddyDropIn: path.posix.resolve(options.caddyDropIn),
    caddyLogDir: path.posix.resolve(options.caddyLogDir),
    productionEnvSource: path.posix.resolve(options.productionEnvSource),
    caddyEnvSource: path.posix.resolve(options.caddyEnvSource)
  };
  for (const source of [
    normalized.productionEnvSource,
    normalized.caddyEnvSource
  ]) {
    if (
      source === normalized.environmentFile ||
      source === normalized.caddyEnvironmentFile ||
      isInside(normalized.releasesRoot, source)
    ) {
      throw new Error("Secret kaynagi hedef config veya release agaci icinde olamaz");
    }
  }
  if (normalized.productionEnvSource === normalized.caddyEnvSource) {
    throw new Error("Production ve Caddy env kaynaklari ayri dosyalar olmali");
  }
  return normalized;
}

function isInside(root, target) {
  const relative = path.posix.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.posix.isAbsolute(relative));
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

function unquote(value) {
  if (value.length < 2) return value;
  const quote = value[0];
  if (!["\"", "'"].includes(quote) || value.at(-1) !== quote) return value;
  const inner = value.slice(1, -1);
  return quote === "\""
    ? inner
      .replace(/\\n/g, "\n")
      .replace(/\\\"/g, "\"")
      .replace(/\\\\/g, "\\")
    : inner;
}

function octal(mode) {
  return `0${Number(mode).toString(8).padStart(3, "0")}`;
}

function cleanDetail(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, 500);
}

export function parseLinuxHostBootstrapArguments(args) {
  const input = [...args];
  const mode = ["plan", "apply"].includes(input[0]) ? input.shift() : "plan";
  const values = {};
  while (input.length) {
    const name = input.shift();
    if (!["--production-env", "--caddy-env"].includes(name) || values[name]) {
      throw new Error(
        "Kullanim: [plan|apply] --production-env <mutlak-yol> --caddy-env <mutlak-yol>"
      );
    }
    const value = input.shift();
    if (!value || value.startsWith("--")) {
      throw new Error(`${name} icin dosya yolu zorunludur`);
    }
    values[name] = value;
  }
  if (!values["--production-env"] || !values["--caddy-env"]) {
    throw new Error(
      "Kullanim: [plan|apply] --production-env <mutlak-yol> --caddy-env <mutlak-yol>"
    );
  }
  return {
    mode,
    productionEnvSource: values["--production-env"],
    caddyEnvSource: values["--caddy-env"]
  };
}

async function runCli() {
  const report = await runLinuxHostBootstrap(
    parseLinuxHostBootstrapArguments(process.argv.slice(2))
  );
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  runCli().catch((error) => {
    process.stderr.write(`${cleanDetail(error.message)}\n`);
    process.exitCode = 1;
  });
}
