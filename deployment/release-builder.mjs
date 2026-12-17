// Degismez uygulama dosyalarini SHA-256 manifestli production release dizinine kopyalar.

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

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultOutputDir = path.join(projectRoot, "release-output");
const manifestFileName = "release-manifest.json";
const manifestSchemaVersion = 1;
const rootFiles = ["package.json", "package-lock.json", "README.md"];
const sourceDirectories = ["app", "server", "scripts", "deployment", "viewer-runtime"];
const viewerRuntimeFiles = [
  "downloads/supersplat-viewer/bootstrap.js",
  "downloads/supersplat-viewer/index.css",
  "downloads/supersplat-viewer/index.html",
  "downloads/supersplat-viewer/index.js",
  "downloads/supersplat-viewer/LICENSE"
];
const excludedDirectoryNames = new Set([
  ".git",
  ".npm-cache",
  "deployment-backups",
  "node_modules",
  "output",
  "release-output",
  "storage",
  "data",
  "tools"
]);
const mutablePaths = [
  "data",
  "storage",
  "downloads/logos",
  "downloads/splats"
];
const deploymentArtifactPaths = new Set([
  "data",
  "storage",
  "downloads/logos",
  "downloads/splats",
  "node_modules"
]);

export async function buildRelease({
  rootDir = projectRoot,
  outputDir = defaultOutputDir,
  releaseId,
  now = new Date()
} = {}) {
  const absoluteRoot = path.resolve(rootDir);
  const absoluteOutput = path.resolve(outputDir);
  const packageMetadata = JSON.parse(await readFile(path.join(absoluteRoot, "package.json"), "utf8"));
  const resolvedReleaseId = releaseId || createReleaseId(packageMetadata.version, now);
  validateReleaseId(resolvedReleaseId);

  await mkdir(absoluteOutput, { recursive: true });
  const releaseDir = resolveInside(absoluteOutput, resolvedReleaseId);
  await assertMissing(releaseDir, "Release hedefi zaten var");

  const temporaryDir = resolveInside(
    absoluteOutput,
    `.${resolvedReleaseId}.${randomUUID()}.tmp`
  );
  const sourceFiles = await collectReleaseFiles(absoluteRoot);
  const manifestFiles = [];

  try {
    await mkdir(temporaryDir, { recursive: false });
    for (const relativePath of sourceFiles) {
      const sourcePath = resolveInside(absoluteRoot, relativePath);
      const destinationPath = resolveInside(temporaryDir, relativePath);
      await mkdir(path.dirname(destinationPath), { recursive: true });
      await copyFile(sourcePath, destinationPath);

      const sourceDescriptor = await describeFile(sourcePath, relativePath);
      const destinationDescriptor = await describeFile(destinationPath, relativePath);
      if (
        sourceDescriptor.sizeBytes !== destinationDescriptor.sizeBytes ||
        sourceDescriptor.sha256 !== destinationDescriptor.sha256
      ) {
        throw new Error(`Release kopya dogrulamasi basarisiz: ${relativePath}`);
      }
      manifestFiles.push(destinationDescriptor);
    }

    const manifest = {
      schemaVersion: manifestSchemaVersion,
      releaseId: resolvedReleaseId,
      packageName: String(packageMetadata.name || ""),
      packageVersion: String(packageMetadata.version || ""),
      createdAt: now.toISOString(),
      entrypoint: "server/server.mjs",
      nodeRequirement: String(packageMetadata.engines?.node || ""),
      mutablePaths,
      fileCount: manifestFiles.length,
      totalBytes: manifestFiles.reduce((sum, file) => sum + file.sizeBytes, 0),
      files: manifestFiles
    };
    const manifestPath = path.join(temporaryDir, manifestFileName);
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    const manifestSha256 = await fileHash(manifestPath);
    await verifyRelease({
      releaseDir: temporaryDir,
      expectedReleaseId: resolvedReleaseId,
      expectedManifestSha256: manifestSha256
    });
    await rename(temporaryDir, releaseDir);
    return {
      ...manifest,
      manifestSha256,
      releaseDir
    };
  } catch (error) {
    await rm(temporaryDir, { recursive: true, force: true });
    throw error;
  }
}

export async function verifyRelease({
  releaseDir,
  expectedReleaseId,
  expectedManifestSha256,
  allowDeploymentArtifacts = false
} = {}) {
  if (!releaseDir) throw new Error("Release dizini zorunludur.");
  const absoluteRelease = path.resolve(releaseDir);
  const releaseDetails = await lstat(absoluteRelease);
  if (!releaseDetails.isDirectory() || releaseDetails.isSymbolicLink()) {
    throw new Error("Release koku normal bir dizin olmalidir.");
  }
  const manifestPath = path.join(absoluteRelease, manifestFileName);
  const manifestDetails = await lstat(manifestPath);
  if (!manifestDetails.isFile() || manifestDetails.isSymbolicLink()) {
    throw new Error("Release manifesti normal bir dosya olmalidir.");
  }
  const manifestContent = await readFile(manifestPath, "utf8");
  const manifestSha256 = createHash("sha256").update(manifestContent).digest("hex");
  if (expectedManifestSha256) {
    const expected = String(expectedManifestSha256).trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expected) || expected !== manifestSha256) {
      throw new Error("Release manifest SHA-256 beklenen degerle eslesmiyor.");
    }
  }
  const manifest = parseManifest(manifestContent);

  if (expectedReleaseId && manifest.releaseId !== expectedReleaseId) {
    throw new Error("Release kimligi beklenen degerle eslesmiyor.");
  }

  const expectedPaths = new Set();
  let totalBytes = 0;
  for (const descriptor of manifest.files) {
    validateRelativePath(descriptor.path);
    if (isSensitiveReleasePath(descriptor.path)) {
      throw new Error(`Manifest hassas veya mutable dosya iceriyor: ${descriptor.path}`);
    }
    if (expectedPaths.has(descriptor.path)) {
      throw new Error(`Manifest tekrarli dosya iceriyor: ${descriptor.path}`);
    }
    expectedPaths.add(descriptor.path);

    await assertNoSymbolicPath(absoluteRelease, descriptor.path);
    const actual = await describeFile(
      resolveInside(absoluteRelease, descriptor.path),
      descriptor.path
    );
    if (actual.sizeBytes !== descriptor.sizeBytes) {
      throw new Error(`Release dosya boyutu eslesmiyor: ${descriptor.path}`);
    }
    if (actual.sha256 !== descriptor.sha256) {
      throw new Error(`Release SHA-256 eslesmiyor: ${descriptor.path}`);
    }
    totalBytes += actual.sizeBytes;
  }

  if (manifest.fileCount !== manifest.files.length || manifest.totalBytes !== totalBytes) {
    throw new Error("Release manifest toplam bilgileri eslesmiyor.");
  }

  const actualPaths = (await walkRegularFiles(absoluteRelease, {
    skipPaths: allowDeploymentArtifacts ? deploymentArtifactPaths : new Set(),
    excludeDirectoryNames: false
  }))
    .filter((relativePath) => relativePath !== manifestFileName);
  const unlisted = actualPaths.filter((relativePath) => !expectedPaths.has(relativePath));
  const missing = [...expectedPaths].filter((relativePath) => !actualPaths.includes(relativePath));
  if (unlisted.length || missing.length) {
    throw new Error(
      `Release dosya envanteri eslesmiyor. Listesiz: ${unlisted.join(", ") || "-"}; eksik: ${missing.join(", ") || "-"}`
    );
  }

  return {
    ok: true,
    releaseId: manifest.releaseId,
    packageVersion: manifest.packageVersion,
    fileCount: manifest.fileCount,
    totalBytes: manifest.totalBytes,
    manifestSha256,
    releaseDir: absoluteRelease
  };
}

export async function collectReleaseFiles(rootDir = projectRoot) {
  const absoluteRoot = path.resolve(rootDir);
  const candidates = [...rootFiles, ...viewerRuntimeFiles];
  for (const directory of sourceDirectories) {
    const directoryPath = resolveInside(absoluteRoot, directory);
    for (const relativePath of await walkRegularFiles(directoryPath)) {
      candidates.push(toPortablePath(path.join(directory, relativePath)));
    }
  }

  const files = [...new Set(candidates.map(toPortablePath))]
    .filter((relativePath) => !isSensitiveReleasePath(relativePath))
    .sort((left, right) => left.localeCompare(right, "en"));

  for (const relativePath of files) {
    const details = await lstat(resolveInside(absoluteRoot, relativePath));
    if (!details.isFile() || details.isSymbolicLink()) {
      throw new Error(`Release kaynagi normal dosya degil: ${relativePath}`);
    }
  }
  return files;
}

export function createReleaseId(version, now = new Date()) {
  const safeVersion = String(version || "0.0.0").replace(/[^a-zA-Z0-9._-]/g, "-");
  const timestamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `v${safeVersion}-${timestamp}`;
}

function parseManifest(content) {
  let manifest;
  try {
    manifest = JSON.parse(content);
  } catch {
    throw new Error("Release manifest JSON gecersiz.");
  }
  if (
    !manifest ||
    manifest.schemaVersion !== manifestSchemaVersion ||
    typeof manifest.releaseId !== "string" ||
    !Array.isArray(manifest.files) ||
    !Array.isArray(manifest.mutablePaths)
  ) {
    throw new Error("Release manifest semasi gecersiz.");
  }
  validateReleaseId(manifest.releaseId);
  return manifest;
}

function isSensitiveReleasePath(relativePath) {
  const portable = toPortablePath(relativePath);
  const segments = portable.toLowerCase().split("/");
  const basename = segments.at(-1);
  if (segments.some((segment) => excludedDirectoryNames.has(segment))) return true;
  if (portable.startsWith("downloads/splats/") || portable.startsWith("downloads/logos/")) return true;
  if (
    basename === "production.env" ||
    basename === "caddy.env" ||
    basename.endsWith(".secret.env") ||
    basename.endsWith(".dpapi.json") ||
    basename === "admin-auth.json"
  ) {
    return true;
  }
  return basename.endsWith(".log") || basename.endsWith(".tmp");
}

async function walkRegularFiles(directory, options = {}, prefix = "") {
  const files = [];
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name, "en"))) {
    const absolutePath = path.join(directory, entry.name);
    const relativePath = toPortablePath(path.join(prefix, entry.name));
    if (options.skipPaths?.has(relativePath)) continue;
    if (entry.isSymbolicLink()) {
      throw new Error(`Release kaynak agacinda symlink desteklenmiyor: ${absolutePath}`);
    }
    if (entry.isDirectory()) {
      if (
        options.excludeDirectoryNames !== false &&
        excludedDirectoryNames.has(entry.name.toLowerCase())
      ) {
        continue;
      }
      files.push(...await walkRegularFiles(absolutePath, options, relativePath));
      continue;
    }
    if (entry.isFile()) files.push(relativePath);
  }
  return files;
}

async function describeFile(filePath, relativePath) {
  const details = await lstat(filePath);
  if (!details.isFile() || details.isSymbolicLink()) {
    throw new Error(`Release dosyasi normal dosya degil: ${relativePath}`);
  }
  return {
    path: toPortablePath(relativePath),
    sizeBytes: details.size,
    sha256: await fileHash(filePath)
  };
}

async function assertNoSymbolicPath(baseDir, relativePath) {
  let current = path.resolve(baseDir);
  for (const segment of toPortablePath(relativePath).split("/")) {
    current = path.join(current, segment);
    if ((await lstat(current)).isSymbolicLink()) {
      throw new Error(`Release yolu symlink iceriyor: ${relativePath}`);
    }
  }
}

async function fileHash(filePath) {
  const hash = createHash("sha256");
  const content = await readFile(filePath);
  hash.update(content);
  return hash.digest("hex");
}

function resolveInside(baseDir, relativePath) {
  validateRelativePath(relativePath);
  const absoluteBase = path.resolve(baseDir);
  const target = path.resolve(absoluteBase, relativePath);
  const difference = path.relative(absoluteBase, target);
  if (!difference || (!difference.startsWith("..") && !path.isAbsolute(difference))) {
    return target;
  }
  throw new Error(`Release yolu hedef dizinin disina cikiyor: ${relativePath}`);
}

function validateRelativePath(relativePath) {
  if (
    typeof relativePath !== "string" ||
    !relativePath ||
    path.isAbsolute(relativePath) ||
    relativePath.includes("\0")
  ) {
    throw new Error("Gecersiz release yolu.");
  }
  const portable = toPortablePath(relativePath);
  if (portable.split("/").some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`Gecersiz release yolu: ${relativePath}`);
  }
}

function validateReleaseId(releaseId) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(String(releaseId || ""))) {
    throw new Error("Release kimligi yalnizca harf, rakam, nokta, tire ve alt cizgi icerebilir.");
  }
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

function toPortablePath(value) {
  return String(value).split(path.sep).join("/");
}

function readArgument(args, name) {
  const index = args.indexOf(name);
  if (index < 0) return "";
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} icin deger zorunludur.`);
  return value;
}

async function runCli() {
  const args = process.argv.slice(2);
  const command = args[0] || "build";
  if (command === "build") {
    const result = await buildRelease({
      outputDir: readArgument(args, "--output") || defaultOutputDir,
      releaseId: readArgument(args, "--id") || undefined
    });
    console.log([
      "Production release hazirlandi.",
      `Release: ${result.releaseId}`,
      `Dizin: ${result.releaseDir}`,
      `Dosya: ${result.fileCount}`,
      `Boyut: ${result.totalBytes} bayt`,
      `Manifest SHA-256: ${result.manifestSha256}`,
      "Mutable veri ve secret dosyalari pakete dahil edilmedi."
    ].join("\n"));
    return;
  }
  if (command === "verify") {
    const result = await verifyRelease({
      releaseDir: readArgument(args, "--release"),
      expectedManifestSha256: readArgument(args, "--manifest-sha256") || undefined
    });
    console.log([
      "Production release dogrulandi.",
      `Release: ${result.releaseId}`,
      `Dosya: ${result.fileCount}`,
      `Boyut: ${result.totalBytes} bayt`,
      `Manifest SHA-256: ${result.manifestSha256}`
    ].join("\n"));
    return;
  }
  throw new Error("Komut build veya verify olmali.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().catch((error) => {
    console.error(`Production release islemi basarisiz: ${error.message}`);
    process.exitCode = 1;
  });
}
