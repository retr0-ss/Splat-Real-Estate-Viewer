// Linux release aktivasyonu, readiness kontrolu ve atomik rollback islemlerini yonetir.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  chown,
  lchown,
  lstat,
  mkdir,
  readlink,
  readdir,
  rename,
  rm,
  symlink,
  unlink
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyRelease } from "./release-builder.mjs";

const manifestHashPattern = /^[a-f0-9]{64}$/;
const mutablePaths = Object.freeze([
  "data",
  "storage",
  "downloads/logos",
  "downloads/splats"
]);
const defaultConfig = Object.freeze({
  releasesRoot: "/opt/splat-viewer/releases",
  currentLink: "/opt/splat-viewer/current",
  stateRoot: "/var/lib/splat-viewer",
  environmentFile: "/etc/splat-viewer/production.env",
  caddyFile: "/etc/splat-viewer/Caddyfile",
  serviceName: "splat-viewer",
  serviceAccount: "splat-viewer",
  npmCommand: "/usr/bin/npm",
  systemctlCommand: "/usr/bin/systemctl",
  readinessUrl: "http://127.0.0.1:4173/api/ready",
  timeoutMs: 45_000
});

export class ReleaseActivationError extends Error {
  constructor(message, details = {}) {
    super(message, details.cause ? { cause: details.cause } : undefined);
    this.name = "ReleaseActivationError";
    this.rollbackSucceeded = details.rollbackSucceeded === true;
    this.recoveryError = details.recoveryError;
  }
}

export async function activateLinuxRelease(options = {}) {
  return changeRelease({ ...options, command: "activate", prepare: true });
}

export async function rollbackLinuxRelease(options = {}) {
  return changeRelease({ ...options, command: "rollback", prepare: false });
}

async function changeRelease({
  command,
  prepare,
  releaseDir,
  expectedManifestSha256,
  operations,
  ...configOverrides
}) {
  const expectedHash = normalizeManifestHash(expectedManifestSha256);
  const ops = operations || createLinuxOperations(configOverrides);
  await ops.assertHost();
  await ops.assertCandidate(releaseDir);

  const verification = await ops.verify(releaseDir, expectedHash, !prepare);
  await ops.assertLocation(verification.releaseDir, verification.releaseId);
  const previous = await ops.current();
  if (previous?.releaseDir === verification.releaseDir) {
    throw new Error(`Release zaten aktif: ${verification.releaseId}`);
  }

  if (prepare) {
    await ops.prepare(verification);
    await ops.verify(verification.releaseDir, expectedHash, true);
  } else {
    await ops.assertPrepared(verification);
  }

  await ops.switchTo(verification.releaseDir);
  try {
    await ops.restart();
    await ops.ready();
  } catch (activationError) {
    const recoveryError = await recoverPreviousRelease(ops, previous);
    throw new ReleaseActivationError(
      recoveryError
        ? "Yeni release baslatilamadi ve otomatik geri donus de basarisiz oldu."
        : "Yeni release baslatilamadi; onceki durum otomatik geri yuklendi.",
      {
        cause: activationError,
        rollbackSucceeded: !recoveryError,
        recoveryError
      }
    );
  }

  return {
    ok: true,
    command,
    releaseId: verification.releaseId,
    previousReleaseId: previous?.releaseId || null,
    manifestSha256: verification.manifestSha256,
    fileCount: verification.fileCount,
    totalBytes: verification.totalBytes
  };
}

async function recoverPreviousRelease(ops, previous) {
  try {
    if (previous) {
      await ops.switchTo(previous.releaseDir);
      await ops.restart();
      await ops.ready();
    } else {
      await ops.removeCurrent();
      await ops.stop();
    }
    return null;
  } catch (error) {
    return error;
  }
}

export function createLinuxOperations(options = {}) {
  const config = validateConfig({ ...defaultConfig, ...options });
  return {
    assertHost: () => assertLinuxRoot(),
    assertCandidate: (releaseDir) =>
      assertReleaseLocation(config.releasesRoot, releaseDir),
    verify: (releaseDir, expectedManifestSha256, installed) =>
      verifyRelease({
        releaseDir,
        expectedManifestSha256,
        allowDeploymentArtifacts: installed
      }),
    assertLocation: (releaseDir, releaseId) =>
      assertReleaseLocation(config.releasesRoot, releaseDir, releaseId),
    current: () => readCurrentRelease(config),
    prepare: (verification) => prepareRelease(config, verification),
    assertPrepared: (verification) =>
      assertMutableLinks(config, verification.releaseDir),
    switchTo: (releaseDir) => switchCurrentRelease(config.currentLink, releaseDir),
    removeCurrent: () => removeCurrentRelease(config.currentLink),
    restart: () =>
      spawnChecked(config.systemctlCommand, ["restart", config.serviceName]),
    stop: () =>
      spawnChecked(config.systemctlCommand, ["stop", config.serviceName]),
    ready: () =>
      waitForLocalReadiness({
        url: config.readinessUrl,
        timeoutMs: config.timeoutMs
      })
  };
}

async function prepareRelease(config, verification) {
  const account = await resolveServiceAccount(config.serviceAccount);
  await spawnChecked(
    config.npmCommand,
    ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: verification.releaseDir, timeoutMs: 10 * 60_000 }
  );
  await prepareMutablePaths(config, verification.releaseDir, account);
  await spawnChecked(
    process.execPath,
    [
      path.join(verification.releaseDir, "deployment", "production-preflight.mjs"),
      "--env",
      config.environmentFile,
      "--caddyfile",
      config.caddyFile
    ],
    { cwd: verification.releaseDir }
  );
  await lockReleaseTree(verification.releaseDir);
  await assertMutableLinks(config, verification.releaseDir);
}

async function prepareMutablePaths(config, releaseDir, account) {
  const stateDirectories = new Set([config.stateRoot]);
  for (const relativePath of mutablePaths) {
    let current = resolveInside(config.stateRoot, relativePath);
    while (isInside(config.stateRoot, current)) {
      stateDirectories.add(current);
      if (current === config.stateRoot) break;
      current = path.dirname(current);
    }
  }

  for (const directory of [...stateDirectories].sort(byPathDepth)) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chown(directory, account.uid, account.gid);
    await chmod(directory, 0o700);
  }

  for (const relativePath of mutablePaths) {
    const releasePath = resolveInside(releaseDir, relativePath);
    const statePath = resolveInside(config.stateRoot, relativePath);
    await assertMissing(releasePath, `Mutable release yolu zaten var: ${relativePath}`);
    await mkdir(path.dirname(releasePath), { recursive: true });
    await symlink(statePath, releasePath, "dir");
  }
}

async function assertMutableLinks(config, releaseDir) {
  for (const relativePath of mutablePaths) {
    const releasePath = resolveInside(releaseDir, relativePath);
    const statePath = resolveInside(config.stateRoot, relativePath);
    const stateDetails = await lstat(statePath);
    const linkDetails = await lstat(releasePath);
    if (!stateDetails.isDirectory() || !linkDetails.isSymbolicLink()) {
      throw new Error(`Mutable release bagi gecersiz: ${relativePath}`);
    }
    const target = path.resolve(path.dirname(releasePath), await readlink(releasePath));
    if (target !== statePath) {
      throw new Error(`Mutable release bagi beklenmeyen hedefe gidiyor: ${relativePath}`);
    }
  }
}

async function lockReleaseTree(target) {
  const details = await lstat(target);
  if (details.isSymbolicLink()) {
    await lchown(target, 0, 0);
    return;
  }
  if (details.isDirectory()) {
    for (const entry of await readdir(target)) {
      await lockReleaseTree(path.join(target, entry));
    }
    await chown(target, 0, 0);
    await chmod(target, 0o555);
    return;
  }
  if (!details.isFile()) throw new Error(`Desteklenmeyen release nesnesi: ${target}`);
  await chown(target, 0, 0);
  await chmod(target, 0o444);
}

async function resolveServiceAccount(account) {
  const uid = Number((await spawnChecked("/usr/bin/id", ["-u", account])).stdout.trim());
  const gid = Number((await spawnChecked("/usr/bin/id", ["-g", account])).stdout.trim());
  if (!Number.isSafeInteger(uid) || uid < 1 || !Number.isSafeInteger(gid) || gid < 1) {
    throw new Error(`Servis kullanicisi kimligi gecersiz: ${account}`);
  }
  return { uid, gid };
}

async function assertReleaseLocation(releasesRoot, releaseDir, releaseId) {
  const absoluteRoot = path.resolve(releasesRoot);
  const absoluteRelease = path.resolve(String(releaseDir || ""));
  if (
    path.dirname(absoluteRelease) !== absoluteRoot ||
    (releaseId && path.basename(absoluteRelease) !== releaseId)
  ) {
    throw new Error("Release, releases root altinda kendi kimligiyle bulunmalidir.");
  }
  const details = await lstat(absoluteRelease);
  if (!details.isDirectory() || details.isSymbolicLink()) {
    throw new Error("Release hedefi normal bir dizin olmalidir.");
  }
}

async function readCurrentRelease(config) {
  try {
    const details = await lstat(config.currentLink);
    if (!details.isSymbolicLink()) throw new Error("current yolu symlink degil.");
    const releaseDir = path.resolve(
      path.dirname(config.currentLink),
      await readlink(config.currentLink)
    );
    if (path.dirname(releaseDir) !== config.releasesRoot) {
      throw new Error("current symlink releases root disina cikiyor.");
    }
    return { releaseDir, releaseId: path.basename(releaseDir) };
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function switchCurrentRelease(currentLink, releaseDir) {
  await mkdir(path.dirname(currentLink), { recursive: true });
  const temporaryLink = `${currentLink}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await symlink(releaseDir, temporaryLink, "dir");
    await rename(temporaryLink, currentLink);
  } finally {
    await rm(temporaryLink, { force: true });
  }
}

async function removeCurrentRelease(currentLink) {
  try {
    const details = await lstat(currentLink);
    if (!details.isSymbolicLink()) throw new Error("current yolu symlink degil.");
    await unlink(currentLink);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

export async function waitForLocalReadiness({
  url = defaultConfig.readinessUrl,
  timeoutMs = defaultConfig.timeoutMs,
  pollMs = 500,
  fetchImpl = fetch
} = {}) {
  const deadline = Date.now() + normalizeTimeout(timeoutMs);
  let lastError = new Error("Readiness yaniti alinamadi.");
  while (Date.now() < deadline) {
    const controller = new AbortController();
    const requestTimer = setTimeout(
      () => controller.abort(),
      Math.min(3_000, Math.max(1, deadline - Date.now()))
    );
    try {
      const response = await fetchImpl(url, {
        redirect: "manual",
        signal: controller.signal
      });
      const payload = await response.json();
      if (response.status === 200 && payload?.ok === true && payload?.dataBackend === "postgres") {
        return { ok: true, status: response.status, dataBackend: payload.dataBackend };
      }
      lastError = new Error(`Readiness uygun degil: HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    } finally {
      clearTimeout(requestTimer);
    }
    await delay(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
  throw new Error(`Servis readiness zaman asimina ugradi: ${lastError.message}`);
}

function validateConfig(options) {
  const config = {
    ...options,
    releasesRoot: path.resolve(options.releasesRoot),
    currentLink: path.resolve(options.currentLink),
    stateRoot: path.resolve(options.stateRoot),
    timeoutMs: normalizeTimeout(options.timeoutMs)
  };
  if (
    path.dirname(config.releasesRoot) !== path.dirname(config.currentLink) ||
    path.basename(config.currentLink) !== "current"
  ) {
    throw new Error("current ve releases yollari ayni uygulama kokunde olmalidir.");
  }
  const readiness = new URL(config.readinessUrl);
  if (
    readiness.protocol !== "http:" ||
    !["127.0.0.1", "::1", "localhost"].includes(readiness.hostname) ||
    readiness.pathname !== "/api/ready"
  ) {
    throw new Error("Readiness URL yalnizca yerel /api/ready olabilir.");
  }
  return config;
}

function assertLinuxRoot() {
  if (process.platform !== "linux") {
    throw new Error("Linux release yoneticisi yalnizca Linux uzerinde calisir.");
  }
  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    throw new Error("Linux release yoneticisi root yetkisi gerektirir.");
  }
}

function normalizeManifestHash(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (!manifestHashPattern.test(normalized)) {
    throw new Error("Guvenilir manifest SHA-256 degeri zorunludur.");
  }
  return normalized;
}

function normalizeTimeout(value) {
  const timeout = Number(value);
  if (!Number.isInteger(timeout) || timeout < 5_000 || timeout > 120_000) {
    throw new Error("Timeout 5000-120000 ms arasinda tam sayi olmalidir.");
  }
  return timeout;
}

function resolveInside(baseDir, relativePath) {
  const absoluteBase = path.resolve(baseDir);
  const target = path.resolve(absoluteBase, relativePath);
  if (!isInside(absoluteBase, target)) {
    throw new Error(`Yol izin verilen dizinin disina cikiyor: ${relativePath}`);
  }
  return target;
}

function isInside(baseDir, target) {
  const difference = path.relative(path.resolve(baseDir), path.resolve(target));
  return !difference || (!difference.startsWith("..") && !path.isAbsolute(difference));
}

function byPathDepth(left, right) {
  return left.split(path.sep).length - right.split(path.sep).length;
}

async function assertMissing(target, message) {
  try {
    await lstat(target);
    throw new Error(message);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function spawnChecked(command, args, options = {}) {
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
      options.timeoutMs || 60_000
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
        const detail = stderr.replace(/\s+/g, " ").trim().slice(0, 500);
        finish(new Error(`${path.basename(command)} basarisiz: ${detail || code || signal}`));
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

function delay(durationMs) {
  return new Promise((resolve) => setTimeout(resolve, durationMs));
}

export function parseLinuxReleaseArguments(args) {
  const values = [...args];
  const command = values.shift();
  if (!["activate", "rollback"].includes(command)) {
    throw new Error("Komut activate veya rollback olmalidir.");
  }
  const options = { command };
  const allowed = new Map([
    ["--release", "releaseDir"],
    ["--manifest-sha256", "expectedManifestSha256"],
    ["--timeout-ms", "timeoutMs"]
  ]);
  while (values.length) {
    const flag = values.shift();
    const key = allowed.get(flag);
    const value = values.shift();
    if (!key || value === undefined || Object.hasOwn(options, key)) {
      throw new Error(`Gecersiz veya tekrarli arguman: ${flag}`);
    }
    options[key] = key === "timeoutMs" ? normalizeTimeout(value) : value;
  }
  if (!options.releaseDir || !options.expectedManifestSha256) {
    throw new Error("--release ve --manifest-sha256 zorunludur.");
  }
  return options;
}

async function runCli() {
  const options = parseLinuxReleaseArguments(process.argv.slice(2));
  const result = options.command === "activate"
    ? await activateLinuxRelease(options)
    : await rollbackLinuxRelease(options);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  runCli().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
