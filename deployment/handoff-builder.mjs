// Production release ile operator dosyalarini dogrulanabilir teslim arsivinde birlestirir.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyRelease } from "./release-builder.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultOutputDir = path.join(projectRoot, "handoff-output");
const manifestFileName = "handoff-manifest.json";
const manifestSchemaVersion = 1;
const hashPattern = /^[a-f0-9]{64}$/;

export const handoffOperatorFiles = Object.freeze([
  "README.md",
  "package.json",
  "deployment/Caddyfile",
  "deployment/PRODUCTION.md",
  "deployment/caddy.env.example",
  "deployment/handoff-builder.mjs",
  "deployment/linux-host-bootstrap.mjs",
  "deployment/linux-host-readiness.mjs",
  "deployment/linux-release-manager.mjs",
  "deployment/production-preflight.mjs",
  "deployment/production.env.example",
  "deployment/release-builder.mjs",
  "deployment/systemd/README.md",
  "deployment/systemd/caddy-splat.conf",
  "deployment/systemd/splat-viewer.service",
  "server/runtimeConfig.mjs"
]);

export async function buildHandoff({
  releaseDir,
  expectedReleaseManifestSha256,
  rootDir = projectRoot,
  outputDir = defaultOutputDir,
  handoffId,
  now = new Date(),
  tarCommand = "tar",
  archiveOperations
} = {}) {
  const releaseHash = normalizeHash(
    expectedReleaseManifestSha256,
    "Release manifest SHA-256"
  );
  const release = await verifyRelease({
    releaseDir,
    expectedManifestSha256: releaseHash
  });
  const absoluteRoot = path.resolve(rootDir);
  const absoluteOutput = path.resolve(outputDir);
  const resolvedHandoffId =
    handoffId || createHandoffId(release.releaseId, now);
  const archiveOps =
    archiveOperations || createTarArchiveOperations(tarCommand);
  validateHandoffId(resolvedHandoffId);

  await mkdir(absoluteOutput, { recursive: true });
  const bundleDir = resolveInside(absoluteOutput, resolvedHandoffId);
  const archivePath = resolveInside(
    absoluteOutput,
    `${resolvedHandoffId}.tar.gz`
  );
  await assertMissing(bundleDir, "Handoff hedefi zaten var");
  await assertMissing(archivePath, "Handoff arsivi zaten var");

  const temporaryBundle = resolveInside(
    absoluteOutput,
    `.${resolvedHandoffId}.${randomUUID()}.tmp`
  );
  const temporaryArchive = resolveInside(
    absoluteOutput,
    `.${resolvedHandoffId}.${randomUUID()}.tar.gz.tmp`
  );
  let committed = false;

  try {
    await mkdir(temporaryBundle, { recursive: false });
    await copyTreeStrict(
      release.releaseDir,
      path.join(temporaryBundle, "release", release.releaseId)
    );
    for (const relativePath of handoffOperatorFiles) {
      await copyRegularFile(
        resolveInside(absoluteRoot, relativePath),
        resolveInside(path.join(temporaryBundle, "operator"), relativePath),
        relativePath
      );
    }

    const files = await describeBundleFiles(temporaryBundle);
    const manifest = {
      schemaVersion: manifestSchemaVersion,
      handoffId: resolvedHandoffId,
      createdAt: now.toISOString(),
      release: {
        releaseId: release.releaseId,
        manifestSha256: release.manifestSha256,
        fileCount: release.fileCount,
        totalBytes: release.totalBytes
      },
      operator: {
        files: [...handoffOperatorFiles],
        entrypoints: {
          bootstrap: "deployment/linux-host-bootstrap.mjs",
          readiness: "deployment/linux-host-readiness.mjs",
          releaseManager: "deployment/linux-release-manager.mjs",
          verifier: "deployment/handoff-builder.mjs"
        }
      },
      fileCount: files.length,
      totalBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0),
      files
    };
    const manifestPath = path.join(temporaryBundle, manifestFileName);
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx"
    });
    const manifestSha256 = await fileHash(manifestPath);

    await rename(temporaryBundle, bundleDir);
    committed = true;
    await verifyHandoffDirectory({
      bundleDir,
      expectedManifestSha256: manifestSha256,
      expectedReleaseManifestSha256: releaseHash
    });

    await archiveOps.create({
      archivePath: temporaryArchive,
      sourceParent: absoluteOutput,
      sourceName: resolvedHandoffId
    });
    await rename(temporaryArchive, archivePath);
    const archiveSha256 = await fileHash(archivePath);
    await verifyHandoffArchive({
      archivePath,
      expectedArchiveSha256: archiveSha256,
      expectedHandoffId: resolvedHandoffId,
      expectedFilePaths: [manifestFileName, ...files.map((file) => file.path)],
      archiveOperations: archiveOps
    });

    return {
      ok: true,
      handoffId: resolvedHandoffId,
      bundleDir,
      archivePath,
      archiveSha256,
      manifestSha256,
      releaseId: release.releaseId,
      releaseManifestSha256: release.manifestSha256,
      fileCount: manifest.fileCount,
      totalBytes: manifest.totalBytes
    };
  } catch (error) {
    if (committed) await rm(bundleDir, { recursive: true, force: true });
    await rm(archivePath, { force: true });
    throw error;
  } finally {
    await rm(temporaryBundle, { recursive: true, force: true });
    await rm(temporaryArchive, { force: true });
  }
}

export async function verifyHandoffDirectory({
  bundleDir,
  expectedManifestSha256,
  expectedReleaseManifestSha256
} = {}) {
  const manifestHash = normalizeHash(
    expectedManifestSha256,
    "Handoff manifest SHA-256"
  );
  const releaseHash = normalizeHash(
    expectedReleaseManifestSha256,
    "Release manifest SHA-256"
  );
  const absoluteBundle = path.resolve(String(bundleDir || ""));
  await assertNormalDirectory(absoluteBundle, "Handoff dizini");

  const manifestPath = path.join(absoluteBundle, manifestFileName);
  await assertNormalFile(manifestPath, manifestFileName);
  const actualManifestHash = await fileHash(manifestPath);
  if (actualManifestHash !== manifestHash) {
    throw new Error("Handoff manifest SHA-256 guvenilir degerle eslesmiyor");
  }
  const manifest = parseHandoffManifest(
    await readFile(manifestPath, "utf8")
  );
  if (manifest.handoffId !== path.basename(absoluteBundle)) {
    throw new Error("Handoff kimligi dizin adi ile eslesmiyor");
  }
  if (manifest.release.manifestSha256 !== releaseHash) {
    throw new Error("Handoff icindeki release manifest SHA-256 eslesmiyor");
  }

  const actualFiles = await describeBundleFiles(absoluteBundle, {
    skip: new Set([manifestFileName])
  });
  const expectedPaths = validateManifestFiles(manifest.files);
  const actualPaths = actualFiles.map((file) => file.path);
  if (JSON.stringify(actualPaths) !== JSON.stringify(expectedPaths)) {
    throw new Error("Handoff dosya envanteri eslesmiyor");
  }
  for (let index = 0; index < actualFiles.length; index += 1) {
    const actual = actualFiles[index];
    const expected = manifest.files[index];
    if (
      actual.sizeBytes !== expected.sizeBytes ||
      actual.sha256 !== expected.sha256
    ) {
      throw new Error(`Handoff dosyasi SHA-256 eslesmiyor: ${actual.path}`);
    }
  }
  const totalBytes = actualFiles.reduce((sum, file) => sum + file.sizeBytes, 0);
  if (
    manifest.fileCount !== actualFiles.length ||
    manifest.totalBytes !== totalBytes
  ) {
    throw new Error("Handoff toplam dosya veya boyut bilgisi eslesmiyor");
  }

  const operatorPaths = actualPaths
    .filter((filePath) => filePath.startsWith("operator/"))
    .map((filePath) => filePath.slice("operator/".length));
  if (
    JSON.stringify(operatorPaths) !==
    JSON.stringify([...handoffOperatorFiles].sort(comparePortablePaths))
  ) {
    throw new Error("Handoff operator dosya envanteri eslesmiyor");
  }
  if (
    JSON.stringify(manifest.operator.files) !==
    JSON.stringify(handoffOperatorFiles)
  ) {
    throw new Error("Handoff operator manifest semasi eslesmiyor");
  }

  const nestedReleaseDir = path.join(
    absoluteBundle,
    "release",
    manifest.release.releaseId
  );
  const release = await verifyRelease({
    releaseDir: nestedReleaseDir,
    expectedManifestSha256: releaseHash
  });
  if (
    release.fileCount !== manifest.release.fileCount ||
    release.totalBytes !== manifest.release.totalBytes
  ) {
    throw new Error("Handoff release ozet bilgisi eslesmiyor");
  }

  return {
    ok: true,
    handoffId: manifest.handoffId,
    manifestSha256: actualManifestHash,
    releaseId: release.releaseId,
    releaseManifestSha256: release.manifestSha256,
    fileCount: actualFiles.length,
    totalBytes
  };
}

export async function verifyHandoffArchive({
  archivePath,
  expectedArchiveSha256,
  expectedHandoffId,
  expectedFilePaths,
  tarCommand = "tar",
  archiveOperations
} = {}) {
  const archiveHash = normalizeHash(
    expectedArchiveSha256,
    "Handoff archive SHA-256"
  );
  const absoluteArchive = path.resolve(String(archivePath || ""));
  await assertNormalFile(absoluteArchive, "Handoff arsivi");
  if (!absoluteArchive.endsWith(".tar.gz")) {
    throw new Error("Handoff arsivi .tar.gz uzantili olmali");
  }
  const actualHash = await fileHash(absoluteArchive);
  if (actualHash !== archiveHash) {
    throw new Error("Handoff archive SHA-256 guvenilir degerle eslesmiyor");
  }

  const archiveOps =
    archiveOperations || createTarArchiveOperations(tarCommand);
  const entries = await archiveOps.list(absoluteArchive);
  const archiveId =
    expectedHandoffId || path.basename(absoluteArchive, ".tar.gz");
  validateArchiveEntries(entries, {
    expectedHandoffId: archiveId,
    expectedFilePaths
  });

  return {
    ok: true,
    handoffId: archiveId,
    archiveSha256: actualHash,
    entryCount: entries.length,
    fileCount: entries.filter((entry) => entry.type === "-").length
  };
}

export function createTarArchiveOperations(tarCommand = "tar") {
  return {
    create: ({ archivePath, sourceParent, sourceName }) =>
      runTar(tarCommand, [
        "-czf",
        archivePath,
        "-C",
        sourceParent,
        sourceName
      ]),
    list: async (archivePath) => {
      const names = splitTarOutput(
        (await runTar(tarCommand, ["-tzf", archivePath])).stdout
      );
      const verbose = splitTarOutput(
        (await runTar(tarCommand, ["-tvzf", archivePath])).stdout
      );
      if (names.length !== verbose.length) {
        throw new Error("Handoff archive liste ve tip envanteri eslesmiyor");
      }
      return names.map((name, index) => ({
        name,
        type: verbose[index].trimStart()[0]
      }));
    }
  };
}

export function validateArchiveEntries(
  entries,
  { expectedHandoffId, expectedFilePaths } = {}
) {
  validateHandoffId(expectedHandoffId);
  if (!Array.isArray(entries) || !entries.length) {
    throw new Error("Handoff archive bos");
  }
  const seen = new Set();
  const files = [];
  for (const entry of entries) {
    const raw = String(entry?.name || "");
    if (
      !raw ||
      raw.includes("\0") ||
      raw.includes("\\") ||
      raw.startsWith("/") ||
      /^[a-zA-Z]:/.test(raw)
    ) {
      throw new Error(`Guvenli olmayan archive yolu: ${raw}`);
    }
    const normalized = raw.endsWith("/") ? raw.slice(0, -1) : raw;
    const segments = normalized.split("/");
    if (
      !normalized ||
      segments.some((segment) => !segment || segment === "." || segment === "..") ||
      segments[0] !== expectedHandoffId
    ) {
      throw new Error(`Archive yolu handoff koku disina cikiyor: ${raw}`);
    }
    if (!["-", "d"].includes(entry.type)) {
      throw new Error(`Archive link veya ozel nesne iceriyor: ${raw}`);
    }
    if (seen.has(normalized)) {
      throw new Error(`Archive yinelenen yol iceriyor: ${raw}`);
    }
    seen.add(normalized);
    if (entry.type === "-") files.push(segments.slice(1).join("/"));
  }
  if (!files.includes(manifestFileName)) {
    throw new Error("Archive handoff manifesti icermiyor");
  }
  if (
    !files.some((filePath) => filePath.startsWith("release/")) ||
    !files.some((filePath) => filePath.startsWith("operator/"))
  ) {
    throw new Error("Archive release ve operator agaclarini icermeli");
  }
  if (expectedFilePaths) {
    const expected = [...expectedFilePaths].sort(comparePortablePaths);
    const actual = [...files].sort(comparePortablePaths);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error("Archive dosya envanteri beklenen handoff ile eslesmiyor");
    }
  }
  return true;
}

export function createHandoffId(releaseId, now = new Date()) {
  const safeRelease = String(releaseId || "").replace(/[^a-zA-Z0-9._-]/g, "-");
  const timestamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const handoffId = `${safeRelease}-handoff-${timestamp}`;
  validateHandoffId(handoffId);
  return handoffId;
}

async function describeBundleFiles(rootDir, { skip = new Set() } = {}) {
  const relativePaths = await walkRegularFiles(rootDir);
  const files = [];
  for (const relativePath of relativePaths) {
    if (skip.has(relativePath)) continue;
    const absolutePath = resolveInside(rootDir, relativePath);
    const details = await lstat(absolutePath);
    files.push({
      path: relativePath,
      sizeBytes: details.size,
      sha256: await fileHash(absolutePath)
    });
  }
  return files.sort((left, right) => comparePortablePaths(left.path, right.path));
}

async function walkRegularFiles(rootDir, prefix = "") {
  await assertNormalDirectory(rootDir, prefix || "handoff root");
  const result = [];
  const entries = await readdir(rootDir, { withFileTypes: true });
  for (const entry of entries.sort((left, right) =>
    left.name.localeCompare(right.name, "en")
  )) {
    const absolutePath = path.join(rootDir, entry.name);
    const relativePath = toPortablePath(path.join(prefix, entry.name));
    if (entry.isSymbolicLink()) {
      throw new Error(`Handoff symlink iceremez: ${relativePath}`);
    }
    if (entry.isDirectory()) {
      result.push(...await walkRegularFiles(absolutePath, relativePath));
    } else if (entry.isFile()) {
      validateRelativePath(relativePath);
      result.push(relativePath);
    } else {
      throw new Error(`Handoff ozel dosya iceremez: ${relativePath}`);
    }
  }
  return result;
}

async function copyTreeStrict(sourceDir, destinationDir) {
  await assertNormalDirectory(sourceDir, "Kopya kaynak dizini");
  await mkdir(destinationDir, { recursive: true });
  const entries = await readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries.sort((left, right) =>
    left.name.localeCompare(right.name, "en")
  )) {
    const sourcePath = path.join(sourceDir, entry.name);
    const destinationPath = path.join(destinationDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Handoff kaynagi symlink iceriyor: ${sourcePath}`);
    }
    if (entry.isDirectory()) {
      await copyTreeStrict(sourcePath, destinationPath);
    } else if (entry.isFile()) {
      await copyRegularFile(sourcePath, destinationPath, entry.name);
    } else {
      throw new Error(`Handoff kaynagi ozel dosya iceriyor: ${sourcePath}`);
    }
  }
}

async function copyRegularFile(sourcePath, destinationPath, label) {
  await assertNormalFile(sourcePath, label);
  await mkdir(path.dirname(destinationPath), { recursive: true });
  await copyFile(sourcePath, destinationPath);
  await assertNormalFile(destinationPath, label);
  const [source, destination] = await Promise.all([
    describeFile(sourcePath),
    describeFile(destinationPath)
  ]);
  if (
    source.sizeBytes !== destination.sizeBytes ||
    source.sha256 !== destination.sha256
  ) {
    throw new Error(`Handoff kopyasi SHA-256 eslesmiyor: ${label}`);
  }
}

async function describeFile(target) {
  const details = await lstat(target);
  return {
    sizeBytes: details.size,
    sha256: await fileHash(target)
  };
}

function parseHandoffManifest(content) {
  let manifest;
  try {
    manifest = JSON.parse(content);
  } catch {
    throw new Error("Handoff manifest JSON gecersiz");
  }
  if (
    !manifest ||
    manifest.schemaVersion !== manifestSchemaVersion ||
    typeof manifest.handoffId !== "string" ||
    !manifest.release ||
    typeof manifest.release.releaseId !== "string" ||
    !manifest.operator ||
    !Array.isArray(manifest.operator.files) ||
    !Array.isArray(manifest.files)
  ) {
    throw new Error("Handoff manifest semasi gecersiz");
  }
  validateHandoffId(manifest.handoffId);
  normalizeHash(manifest.release.manifestSha256, "Manifest release SHA-256");
  return manifest;
}

function validateManifestFiles(files) {
  const paths = [];
  const seen = new Set();
  for (const file of files) {
    validateRelativePath(file?.path);
    if (
      !Number.isSafeInteger(file.sizeBytes) ||
      file.sizeBytes < 0 ||
      !hashPattern.test(String(file.sha256 || ""))
    ) {
      throw new Error(`Handoff manifest dosya kaydi gecersiz: ${file?.path || ""}`);
    }
    if (file.path === manifestFileName || seen.has(file.path)) {
      throw new Error(`Handoff manifest yinelenen veya ayrilmis yol iceriyor: ${file.path}`);
    }
    seen.add(file.path);
    paths.push(file.path);
  }
  const sorted = [...paths].sort(comparePortablePaths);
  if (JSON.stringify(paths) !== JSON.stringify(sorted)) {
    throw new Error("Handoff manifest dosyalari sirali olmali");
  }
  return paths;
}

function splitTarOutput(value) {
  return String(value || "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean);
}

function runTar(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(
      () => finish(new Error("Tar komutu zaman asimina ugradi")),
      120_000
    );
    child.stdout.on("data", (chunk) => {
      if (stdout.length < 1_000_000) stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 32_000) stderr += chunk.toString();
    });
    child.once("error", finish);
    child.once("exit", (code, signal) => {
      if (code === 0) finish(null, { stdout, stderr });
      else {
        finish(
          new Error(
            `Tar komutu basarisiz: ${cleanDetail(stderr) || code || signal || "unknown"}`
          )
        );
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

async function assertNormalDirectory(target, label) {
  const details = await lstat(target);
  if (!details.isDirectory() || details.isSymbolicLink()) {
    throw new Error(`${label} normal dizin olmali`);
  }
}

async function assertNormalFile(target, label) {
  const details = await lstat(target);
  if (!details.isFile() || details.isSymbolicLink()) {
    throw new Error(`${label} normal dosya olmali`);
  }
}

async function fileHash(target) {
  return createHash("sha256").update(await readFile(target)).digest("hex");
}

function normalizeHash(value, label) {
  const normalized = String(value || "").trim().toLowerCase();
  if (!hashPattern.test(normalized)) {
    throw new Error(`${label} 64 karakter hex olmali`);
  }
  return normalized;
}

function resolveInside(baseDir, relativePath) {
  validateRelativePath(relativePath);
  const absoluteBase = path.resolve(baseDir);
  const target = path.resolve(absoluteBase, relativePath);
  const difference = path.relative(absoluteBase, target);
  if (!difference || (!difference.startsWith("..") && !path.isAbsolute(difference))) {
    return target;
  }
  throw new Error(`Handoff yolu hedef dizinin disina cikiyor: ${relativePath}`);
}

function validateRelativePath(relativePath) {
  if (
    typeof relativePath !== "string" ||
    !relativePath ||
    path.isAbsolute(relativePath) ||
    relativePath.includes("\0") ||
    relativePath.includes("\\")
  ) {
    throw new Error("Gecersiz handoff yolu");
  }
  const segments = relativePath.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`Gecersiz handoff yolu: ${relativePath}`);
  }
}

function validateHandoffId(value) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,179}$/.test(String(value || ""))) {
    throw new Error("Handoff kimligi guvenli karakterlerden olusmali");
  }
}

function toPortablePath(value) {
  return String(value).split(path.sep).join("/");
}

function comparePortablePaths(left, right) {
  return String(left).localeCompare(String(right), "en");
}

async function assertMissing(target, message) {
  try {
    await lstat(target);
    throw new Error(`${message}: ${target}`);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
}

function cleanDetail(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, 500);
}

function readNamedArguments(args, names) {
  const values = {};
  const input = [...args];
  while (input.length) {
    const name = input.shift();
    if (!names.includes(name) || Object.hasOwn(values, name)) {
      throw new Error("Handoff komut argumanlari gecersiz");
    }
    const value = input.shift();
    if (!value || value.startsWith("--")) {
      throw new Error(`${name} icin deger zorunludur`);
    }
    values[name] = value;
  }
  return values;
}

export function parseHandoffArguments(args) {
  const [command, ...rest] = args;
  if (command === "build") {
    const values = readNamedArguments(rest, [
      "--release",
      "--release-manifest-sha256",
      "--output"
    ]);
    if (!values["--release"] || !values["--release-manifest-sha256"]) {
      throw new Error(
        "Kullanim: build --release <dizin> --release-manifest-sha256 <hash> [--output <dizin>]"
      );
    }
    return {
      command,
      releaseDir: path.resolve(values["--release"]),
      expectedReleaseManifestSha256: values["--release-manifest-sha256"],
      ...(values["--output"] ? { outputDir: path.resolve(values["--output"]) } : {})
    };
  }
  if (command === "verify") {
    const values = readNamedArguments(rest, [
      "--bundle",
      "--manifest-sha256",
      "--release-manifest-sha256"
    ]);
    if (
      !values["--bundle"] ||
      !values["--manifest-sha256"] ||
      !values["--release-manifest-sha256"]
    ) {
      throw new Error(
        "Kullanim: verify --bundle <dizin> --manifest-sha256 <hash> --release-manifest-sha256 <hash>"
      );
    }
    return {
      command,
      bundleDir: path.resolve(values["--bundle"]),
      expectedManifestSha256: values["--manifest-sha256"],
      expectedReleaseManifestSha256: values["--release-manifest-sha256"]
    };
  }
  if (command === "verify-archive") {
    const values = readNamedArguments(rest, [
      "--archive",
      "--archive-sha256"
    ]);
    if (!values["--archive"] || !values["--archive-sha256"]) {
      throw new Error(
        "Kullanim: verify-archive --archive <tar.gz> --archive-sha256 <hash>"
      );
    }
    return {
      command,
      archivePath: path.resolve(values["--archive"]),
      expectedArchiveSha256: values["--archive-sha256"]
    };
  }
  throw new Error("Handoff komutu build, verify veya verify-archive olmali");
}

async function runCli() {
  const options = parseHandoffArguments(process.argv.slice(2));
  const command = options.command;
  delete options.command;
  const result =
    command === "build"
      ? await buildHandoff(options)
      : command === "verify"
        ? await verifyHandoffDirectory(options)
        : await verifyHandoffArchive(options);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  runCli().catch((error) => {
    process.stderr.write(`${cleanDetail(error.message)}\n`);
    process.exitCode = 1;
  });
}
