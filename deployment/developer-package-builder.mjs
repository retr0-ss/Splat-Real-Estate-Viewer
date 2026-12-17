// Kod inceleme icin secretsiz ZIP, SHA-256 manifesti ve kurulum rehberi uretir.

import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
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
const defaultOutputDir = path.join(projectRoot, "developer-package-output");
const manifestName = "package-manifest.json";
const schemaVersion = 1;
const hashPattern = /^[a-f0-9]{64}$/;
const packageIdPattern = /^[a-z0-9][a-z0-9._-]{2,120}$/;

const rootFiles = Object.freeze([
  ".gitignore",
  "package.json",
  "package-lock.json",
  "README.md",
  "CHECKPOINT.md",
  "VIEWER-CHECKPOINT-20260730.md"
]);

const sourceTrees = Object.freeze([
  "app",
  "server",
  "scripts",
  "deployment",
  "viewer-runtime",
  "docs",
  "downloads/viewer",
  "downloads/supersplat-viewer"
]);

const requiredPackageFiles = Object.freeze([
  "KURULUM.md",
  "SETUP-LOCAL.cmd",
  "START-LOCAL.cmd",
  "VERIFY-PACKAGE.ps1",
  "package.json",
  "package-lock.json",
  "data/viewers.json",
  "app/index.html",
  "server/server.mjs",
  "downloads/viewer/viewer.js",
  "downloads/supersplat-viewer/LICENSE"
]);

const excludedSecurityClasses = Object.freeze([
  "admin credentials and sessions",
  "analytics events and access counters",
  "database dumps and backups",
  "machine-bound DPAPI secrets",
  "production environment secrets",
  "node_modules and generated deployment outputs",
  "unreferenced benchmark splat copies"
]);

// Paket allowlist ile kurulur; mevcut runtime verisi ve secrets kaynak agacina hic alinmaz.
export async function buildDeveloperPackage({
  rootDir = projectRoot,
  outputDir = defaultOutputDir,
  packageId,
  now = new Date(),
  tarCommand = "tar"
} = {}) {
  const root = path.resolve(rootDir);
  const output = path.resolve(outputDir);
  const packageMetadata = JSON.parse(
    await readFile(path.join(root, "package.json"), "utf8")
  );
  const id = packageId || createPackageId(packageMetadata.version, now);
  validatePackageId(id);

  await mkdir(output, { recursive: true });
  const bundleDir = resolveInside(output, id);
  const archivePath = resolveInside(output, `${id}.zip`);
  const receiptPath = resolveInside(output, `${id}-CHECKSUMS.txt`);
  await assertMissing(bundleDir);
  await assertMissing(archivePath);
  await assertMissing(receiptPath);

  const temporaryDir = resolveInside(output, `.${id}.${randomUUID()}.tmp`);
  const temporaryArchive = resolveInside(output, `.${id}.${randomUUID()}.tmp.zip`);
  let committed = false;

  try {
    await mkdir(temporaryDir, { recursive: false });
    const configuredFiles = await collectConfiguredSourceFiles(root);
    for (const relativePath of configuredFiles) {
      await copyVerified(root, temporaryDir, relativePath);
    }

    const originalViewers = JSON.parse(
      await readFile(path.join(root, "data", "viewers.json"), "utf8")
    );
    const assetPaths = collectReferencedAssetPaths(originalViewers);
    for (const relativePath of assetPaths) {
      await copyVerified(root, temporaryDir, relativePath);
    }

    const sanitizedViewers = sanitizeViewers(originalViewers);
    await writeText(
      resolveInside(temporaryDir, "data/viewers.json"),
      `${JSON.stringify(sanitizedViewers, null, 2)}\n`
    );
    await writeText(resolveInside(temporaryDir, "storage/.gitkeep"), "");
    await writeText(resolveInside(temporaryDir, "downloads/logos/.gitkeep"), "");
    await writeText(
      resolveInside(temporaryDir, "KURULUM.md"),
      createInstallGuide({ id, nodeRequirement: packageMetadata.engines?.node || ">=18" })
    );
    await writeText(resolveInside(temporaryDir, "SETUP-LOCAL.cmd"), setupScript);
    await writeText(resolveInside(temporaryDir, "START-LOCAL.cmd"), startScript);
    await writeText(resolveInside(temporaryDir, "VERIFY-PACKAGE.ps1"), verifyScript);

    const files = await describeTree(temporaryDir);
    const manifest = {
      schemaVersion,
      packageId: id,
      packageName: String(packageMetadata.name || ""),
      packageVersion: String(packageMetadata.version || ""),
      createdAt: now.toISOString(),
      purpose: "local-development-and-code-review",
      nodeRequirement: String(packageMetadata.engines?.node || ""),
      dataBackend: "file",
      adminPasswordIncluded: false,
      analyticsIncluded: false,
      accessTokensRotated: true,
      referencedAssets: assetPaths,
      exclusions: [...excludedSecurityClasses],
      fileCount: files.length,
      totalBytes: files.reduce((sum, item) => sum + item.sizeBytes, 0),
      files
    };
    const manifestPath = resolveInside(temporaryDir, manifestName);
    await writeText(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const manifestSha256 = await fileHash(manifestPath);

    await verifyPackageDirectory({
      bundleDir: temporaryDir,
      expectedManifestSha256: manifestSha256,
      expectedPackageId: id
    });
    await rename(temporaryDir, bundleDir);
    committed = true;

    await run(tarCommand, [
      "-a",
      "-cf",
      temporaryArchive,
      "-C",
      output,
      id
    ]);
    await rename(temporaryArchive, archivePath);
    const archiveSha256 = await fileHash(archivePath);
    await verifyPackageArchive({
      archivePath,
      expectedArchiveSha256: archiveSha256,
      expectedManifestSha256: manifestSha256,
      tarCommand
    });

    await writeText(
      receiptPath,
      [
        `PACKAGE_ID=${id}`,
        `ARCHIVE_FILE=${path.basename(archivePath)}`,
        `ARCHIVE_SHA256=${archiveSha256}`,
        `MANIFEST_SHA256=${manifestSha256}`,
        `FILE_COUNT=${manifest.fileCount}`,
        `TOTAL_BYTES=${manifest.totalBytes}`,
        ""
      ].join("\n")
    );

    return {
      ok: true,
      packageId: id,
      bundleDir,
      archivePath,
      receiptPath,
      archiveSha256,
      manifestSha256,
      fileCount: manifest.fileCount,
      totalBytes: manifest.totalBytes,
      referencedAssets: assetPaths
    };
  } catch (error) {
    if (committed) await rm(bundleDir, { recursive: true, force: true });
    await rm(archivePath, { force: true });
    await rm(receiptPath, { force: true });
    throw error;
  } finally {
    await rm(temporaryDir, { recursive: true, force: true });
    await rm(temporaryArchive, { force: true });
  }
}

// Manifestteki her dosyanin yolu, boyutu ve SHA-256 degeri dizindeki gercek dosyayla karsilastirilir.
export async function verifyPackageDirectory({
  bundleDir,
  expectedManifestSha256,
  expectedPackageId
} = {}) {
  const bundle = path.resolve(String(bundleDir || ""));
  await assertNormalDirectory(bundle, "Package directory");
  const manifestPath = resolveInside(bundle, manifestName);
  await assertNormalFile(manifestPath, manifestName);
  const manifestSha256 = await fileHash(manifestPath);

  if (expectedManifestSha256) {
    const expected = normalizeHash(expectedManifestSha256, "Manifest SHA-256");
    if (manifestSha256 !== expected) throw new Error("Manifest SHA-256 mismatch.");
  }

  const manifest = parseManifest(await readFile(manifestPath, "utf8"));
  if (manifest.packageId !== (expectedPackageId || path.basename(bundle))) {
    throw new Error("Package id does not match its directory name.");
  }

  const actualFiles = await describeTree(bundle, { skip: new Set([manifestName]) });
  const expectedFiles = validateManifestFiles(manifest.files);
  const actualPaths = actualFiles.map((item) => item.path);
  const expectedPaths = expectedFiles.map((item) => item.path);
  if (JSON.stringify(actualPaths) !== JSON.stringify(expectedPaths)) {
    throw new Error("Package file inventory mismatch.");
  }

  for (let index = 0; index < actualFiles.length; index += 1) {
    const actual = actualFiles[index];
    const expected = expectedFiles[index];
    if (
      actual.sizeBytes !== expected.sizeBytes ||
      actual.sha256 !== expected.sha256
    ) {
      throw new Error(`Package file verification failed: ${actual.path}`);
    }
  }

  const totalBytes = actualFiles.reduce((sum, item) => sum + item.sizeBytes, 0);
  if (manifest.fileCount !== actualFiles.length || manifest.totalBytes !== totalBytes) {
    throw new Error("Package totals do not match its manifest.");
  }
  for (const requiredPath of requiredPackageFiles) {
    if (!actualPaths.includes(requiredPath)) {
      throw new Error(`Required package file is missing: ${requiredPath}`);
    }
  }
  if (actualPaths.some(isForbiddenPackagePath)) {
    throw new Error("Package includes a forbidden security-sensitive path.");
  }

  const viewers = JSON.parse(
    await readFile(resolveInside(bundle, "data/viewers.json"), "utf8")
  );
  validateSanitizedViewers(viewers);

  return {
    ok: true,
    packageId: manifest.packageId,
    bundleDir: bundle,
    manifestSha256,
    fileCount: actualFiles.length,
    totalBytes
  };
}

// ZIP acilmadan once hash ve traversal denetimi, acildiktan sonra tam manifest dogrulamasi yapilir.
export async function verifyPackageArchive({
  archivePath,
  expectedArchiveSha256,
  expectedManifestSha256,
  tarCommand = "tar"
} = {}) {
  const archive = path.resolve(String(archivePath || ""));
  await assertNormalFile(archive, "Package archive");
  if (!archive.toLowerCase().endsWith(".zip")) {
    throw new Error("Package archive must use the .zip extension.");
  }
  const expectedArchive = normalizeHash(expectedArchiveSha256, "Archive SHA-256");
  const archiveSha256 = await fileHash(archive);
  if (archiveSha256 !== expectedArchive) throw new Error("Archive SHA-256 mismatch.");

  const listing = (await run(tarCommand, ["-tf", archive])).stdout
    .split(/\r?\n/u)
    .map((item) => item.trim())
    .filter(Boolean);
  validateArchiveEntries(listing);
  const rootName = listing[0].replace(/\/$/u, "").split("/")[0];
  validatePackageId(rootName);

  const extractionDir = path.join(
    path.dirname(archive),
    `.verify-${rootName}-${randomUUID()}`
  );
  try {
    await mkdir(extractionDir, { recursive: false });
    await run(tarCommand, ["-xf", archive, "-C", extractionDir]);
    const verified = await verifyPackageDirectory({
      bundleDir: path.join(extractionDir, rootName),
      expectedManifestSha256
    });
    return { ...verified, archivePath: archive, archiveSha256 };
  } finally {
    await rm(extractionDir, { recursive: true, force: true });
  }
}

// Paylasilan kopya mevcut erisim tokenlarini tasimaz; her portfoy icin yeni local token uretilir.
export function sanitizeViewers(input) {
  if (!Array.isArray(input)) throw new Error("data/viewers.json must contain an array.");
  return structuredClone(input).map((viewer) => ({
    ...viewer,
    access: {
      ...(viewer.access || {}),
      expiresAt: null,
      maxVisits: null,
      shareToken: randomBytes(18).toString("base64url"),
      tokenRequired: true
    }
  }));
}

export function collectReferencedAssetPaths(input) {
  const found = new Set();
  walkValues(input, (value) => {
    if (typeof value !== "string") return;
    const pathOnly = value.split(/[?#]/u, 1)[0];
    if (
      !pathOnly.startsWith("/downloads/splats/") &&
      !pathOnly.startsWith("/downloads/logos/")
    ) return;
    let decoded;
    try {
      decoded = decodeURIComponent(pathOnly);
    } catch {
      throw new Error(`Invalid encoded asset path: ${pathOnly}`);
    }
    const relativePath = decoded.slice(1);
    validateRelativePath(relativePath);
    found.add(relativePath);
  });
  return [...found].sort(comparePaths);
}

export function isForbiddenPackagePath(relativePath) {
  const normalized = String(relativePath || "").replace(/\\/gu, "/").toLowerCase();
  const segments = normalized.split("/");
  if (
    segments.some((segment) => [
      ".git",
      "node_modules",
      "deployment-backups",
      "handoff-output",
      "migration-output",
      "release-output",
      "developer-package-output",
      "ready-to-transfer"
    ].includes(segment))
  ) return true;
  if (normalized === "storage/admin-auth.json") return true;
  if (normalized === "storage/access.json") return true;
  if (normalized === "storage/events.jsonl") return true;
  if (normalized.startsWith("storage/backups/")) return true;
  if (normalized.endsWith(".dpapi.json")) return true;
  if (normalized.endsWith(".secret.env")) return true;
  if (normalized.endsWith(".dump")) return true;
  if (normalized.endsWith(".log")) return true;
  if (/(^|\/)\.(env)(\.|$)/u.test(normalized) && !normalized.endsWith(".env.example")) {
    return true;
  }
  return false;
}

async function collectConfiguredSourceFiles(root) {
  const files = [];
  for (const relativePath of rootFiles) {
    const target = resolveInside(root, relativePath);
    const exists = await lstat(target).then(() => true).catch((error) => {
      if (error?.code === "ENOENT") return false;
      throw error;
    });
    if (exists) files.push(relativePath);
  }
  for (const relativeDir of sourceTrees) {
    files.push(...await collectTreeFiles(root, relativeDir));
  }
  const unique = [...new Set(files)].sort(comparePaths);
  const forbidden = unique.find(isForbiddenPackagePath);
  if (forbidden) throw new Error(`Forbidden source path selected: ${forbidden}`);
  return unique;
}

async function collectTreeFiles(root, relativeDir) {
  const absoluteDir = resolveInside(root, relativeDir);
  await assertNormalDirectory(absoluteDir, relativeDir);
  const result = [];
  const entries = await readdir(absoluteDir, { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name, "en"))) {
    const relativePath = portablePath(path.posix.join(relativeDir, entry.name));
    const absolutePath = resolveInside(root, relativePath);
    const details = await lstat(absolutePath);
    if (details.isSymbolicLink()) throw new Error(`Symbolic links are not allowed: ${relativePath}`);
    if (details.isDirectory()) {
      result.push(...await collectTreeFiles(root, relativePath));
    } else if (details.isFile()) {
      result.push(relativePath);
    } else {
      throw new Error(`Unsupported source item: ${relativePath}`);
    }
  }
  return result;
}

async function copyVerified(sourceRoot, destinationRoot, relativePath) {
  validateRelativePath(relativePath);
  const source = resolveInside(sourceRoot, relativePath);
  const destination = resolveInside(destinationRoot, relativePath);
  await assertNormalFile(source, relativePath);
  await mkdir(path.dirname(destination), { recursive: true });
  await copyFile(source, destination);
  const [sourceInfo, destinationInfo] = await Promise.all([
    describeFile(source, relativePath),
    describeFile(destination, relativePath)
  ]);
  if (
    sourceInfo.sizeBytes !== destinationInfo.sizeBytes ||
    sourceInfo.sha256 !== destinationInfo.sha256
  ) throw new Error(`Copy verification failed: ${relativePath}`);
}

async function describeTree(root, { skip = new Set() } = {}) {
  const files = await collectAllFiles(root);
  const descriptions = [];
  for (const relativePath of files) {
    if (skip.has(relativePath)) continue;
    descriptions.push(await describeFile(resolveInside(root, relativePath), relativePath));
  }
  return descriptions.sort((left, right) => comparePaths(left.path, right.path));
}

async function collectAllFiles(root, relativeDir = "") {
  const current = relativeDir ? resolveInside(root, relativeDir) : root;
  const entries = await readdir(current, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name, "en"))) {
    const relativePath = portablePath(path.posix.join(relativeDir, entry.name));
    const absolutePath = resolveInside(root, relativePath);
    const details = await lstat(absolutePath);
    if (details.isSymbolicLink()) throw new Error(`Symbolic links are not allowed: ${relativePath}`);
    if (details.isDirectory()) files.push(...await collectAllFiles(root, relativePath));
    else if (details.isFile()) files.push(relativePath);
    else throw new Error(`Unsupported package item: ${relativePath}`);
  }
  return files.sort(comparePaths);
}

async function describeFile(target, relativePath) {
  const details = await lstat(target);
  if (!details.isFile() || details.isSymbolicLink()) {
    throw new Error(`Expected a regular file: ${relativePath}`);
  }
  return {
    path: portablePath(relativePath),
    sizeBytes: details.size,
    sha256: await fileHash(target)
  };
}

function parseManifest(content) {
  let manifest;
  try {
    manifest = JSON.parse(content);
  } catch {
    throw new Error("Package manifest is not valid JSON.");
  }
  if (
    manifest?.schemaVersion !== schemaVersion ||
    typeof manifest.packageId !== "string" ||
    !Array.isArray(manifest.files) ||
    !Number.isSafeInteger(manifest.fileCount) ||
    !Number.isSafeInteger(manifest.totalBytes) ||
    manifest.adminPasswordIncluded !== false ||
    manifest.analyticsIncluded !== false ||
    manifest.accessTokensRotated !== true
  ) throw new Error("Package manifest schema is invalid.");
  validatePackageId(manifest.packageId);
  return manifest;
}

function validateManifestFiles(files) {
  const seen = new Set();
  const validated = files.map((item) => {
    validateRelativePath(item?.path);
    if (
      seen.has(item.path) ||
      item.path === manifestName ||
      !Number.isSafeInteger(item.sizeBytes) ||
      item.sizeBytes < 0 ||
      !hashPattern.test(String(item.sha256 || ""))
    ) throw new Error(`Invalid manifest file entry: ${item?.path || ""}`);
    seen.add(item.path);
    return item;
  });
  const sorted = [...validated].sort((left, right) => comparePaths(left.path, right.path));
  if (JSON.stringify(validated) !== JSON.stringify(sorted)) {
    throw new Error("Manifest file entries must be sorted.");
  }
  return validated;
}

function validateSanitizedViewers(viewers) {
  if (!Array.isArray(viewers) || viewers.length === 0) {
    throw new Error("Sanitized viewer data is empty or invalid.");
  }
  const tokens = new Set();
  for (const viewer of viewers) {
    const token = String(viewer?.access?.shareToken || "");
    if (!/^[A-Za-z0-9_-]{20,64}$/u.test(token) || tokens.has(token)) {
      throw new Error("Sanitized viewer token is invalid or duplicated.");
    }
    if (
      viewer.access.tokenRequired !== true ||
      viewer.access.expiresAt !== null ||
      viewer.access.maxVisits !== null
    ) throw new Error("Sanitized viewer access policy is invalid.");
    tokens.add(token);
  }
}

function validateArchiveEntries(entries) {
  if (!entries.length) throw new Error("Package archive is empty.");
  let rootName = "";
  for (const raw of entries) {
    const value = raw.replace(/\\/gu, "/");
    if (
      value.includes("\0") ||
      value.startsWith("/") ||
      /^[A-Za-z]:/u.test(value) ||
      value.split("/").includes("..")
    ) throw new Error(`Unsafe archive entry: ${raw}`);
    const currentRoot = value.replace(/\/$/u, "").split("/")[0];
    if (!rootName) rootName = currentRoot;
    if (currentRoot !== rootName) throw new Error("Archive has more than one root directory.");
  }
}

function validateRelativePath(relativePath) {
  const value = String(relativePath || "");
  if (
    !value ||
    value.includes("\0") ||
    value.includes("\\") ||
    value.startsWith("/") ||
    path.posix.isAbsolute(value) ||
    value.split("/").some((segment) => !segment || segment === "." || segment === "..")
  ) throw new Error(`Unsafe relative path: ${value}`);
}

function validatePackageId(value) {
  if (!packageIdPattern.test(String(value || ""))) {
    throw new Error("Package id contains unsupported characters.");
  }
}

function createPackageId(version, now) {
  const timestamp = now.toISOString().replace(/[-:]/gu, "").replace(/\.\d{3}Z$/u, "Z");
  return `splat-developer-package-${String(version || "0.0.0")}-${timestamp.toLowerCase()}`;
}

function walkValues(value, visitor) {
  visitor(value);
  if (Array.isArray(value)) {
    for (const item of value) walkValues(item, visitor);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) walkValues(item, visitor);
  }
}

async function writeText(target, content) {
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, { encoding: "utf8", flag: "wx" });
}

async function fileHash(target) {
  return createHash("sha256").update(await readFile(target)).digest("hex");
}

function normalizeHash(value, label) {
  const normalized = String(value || "").trim().toLowerCase();
  if (!hashPattern.test(normalized)) throw new Error(`${label} is invalid.`);
  return normalized;
}

function resolveInside(base, relativePath) {
  const root = path.resolve(base);
  const target = path.resolve(root, relativePath);
  const difference = path.relative(root, target);
  if (difference && !difference.startsWith("..") && !path.isAbsolute(difference)) return target;
  throw new Error(`Path escapes package root: ${relativePath}`);
}

function portablePath(value) {
  return String(value).replace(/\\/gu, "/");
}

function comparePaths(left, right) {
  return String(left).localeCompare(String(right), "en");
}

async function assertMissing(target) {
  const exists = await lstat(target).then(() => true).catch((error) => {
    if (error?.code === "ENOENT") return false;
    throw error;
  });
  if (exists) throw new Error(`Package target already exists: ${target}`);
}

async function assertNormalFile(target, label) {
  const details = await lstat(target);
  if (!details.isFile() || details.isSymbolicLink()) {
    throw new Error(`${label} must be a regular file.`);
  }
}

async function assertNormalDirectory(target, label) {
  const details = await lstat(target);
  if (!details.isDirectory() || details.isSymbolicLink()) {
    throw new Error(`${label} must be a regular directory.`);
  }
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${command} failed with exit code ${code}: ${stderr || stdout}`));
    });
  });
}

function createInstallGuide({ id, nodeRequirement }) {
  return `# Splat Viewer - Yerel Kurulum Rehberi

Bu paket, projenin kaynak kodunu bir IDE ile incelemek ve Windows uzerinde yerel olarak calistirmak icindir. Mevcut makinenin admin sifresi, oturumlari, analiz kayitlari, PostgreSQL verisi ve production secret dosyalari pakete dahil edilmemistir.

Paket kimligi: \`${id}\`
Node.js gereksinimi: \`${nodeRequirement}\`

## 1. Gereksinimler

- Windows 10/11 64-bit
- Node.js 18 veya daha yeni bir surum
- En az 4 GB bos disk alani
- Ilk \`npm ci\` islemi icin internet baglantisi
- Kod incelemek icin VS Code veya benzeri bir IDE

PostgreSQL yerel inceleme icin zorunlu degildir. Paket varsayilan olarak dosya tabanli veri katmaniyla calisir.

## 2. ZIP Butunlugunu Kontrol Et

ZIP ile ayni yerdeki \`-CHECKSUMS.txt\` dosyasinda beklenen SHA-256 bulunur:

\`\`\`powershell
Get-FileHash .\\${id}.zip -Algorithm SHA256
Get-Content .\\${id}-CHECKSUMS.txt
\`\`\`

Iki \`ARCHIVE_SHA256\` degeri ayni olmadan paketi kullanma.

## 3. Paketi Cikar ve Dosyalari Dogrula

ZIP'i ornegin \`C:\\SplatViewer\` altina cikar. Cikarilan paket klasorunde PowerShell ac ve sunu calistir:

\`\`\`powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\\VERIFY-PACKAGE.ps1
\`\`\`

\`PACKAGE_OK\` yazisi gelirse kaynak dosyalari manifest ile eslesiyor demektir. Bu kontrolu \`npm ci\` ve ilk calistirmadan once yap.

## 4. Ilk Kurulum

En kolay yol:

\`\`\`powershell
.\\SETUP-LOCAL.cmd
\`\`\`

Bu komut Node.js surumunu kontrol eder, \`npm.cmd ci\` ile kilitli bagimliliklari kurar ve ilk admin sifresini uretir. Terminalde gorunen \`ADMIN_PASSWORD=...\` satirindaki degeri guvenli bir yerde tut. Sifrenin duz metni proje dosyasina yazilmaz.

Elle kurulum yapmak istersen:

\`\`\`powershell
npm.cmd ci
npm.cmd run admin:bootstrap
\`\`\`

PowerShell \`npm.ps1 cannot be loaded\` hatasi verirse \`npm\` yerine bu rehberdeki gibi \`npm.cmd\` kullan.

## 5. Projeyi Baslat

\`\`\`powershell
.\\START-LOCAL.cmd
\`\`\`

veya:

\`\`\`powershell
npm.cmd start
\`\`\`

Terminal acik kalmalidir. Durdurmak icin \`Ctrl+C\` kullan.

- Admin paneli: http://localhost:4173/admin
- Viewer linki: Admin panelinde portfoy satirindaki \`Kopyala\` butonundan alinir
- Saglik kontrolu: http://localhost:4173/api/health

Viewer linkleri token zorunlu oldugu icin paylasilabilir tam linki admin panelindeki \`Kopyala\` butonuyla al.

## 6. Admin Sifresi Unutulursa

Sunucu kapaliyken paket klasorunde:

\`\`\`powershell
npm.cmd run admin:reset-password
\`\`\`

Yeni \`ADMIN_PASSWORD\` uretilir. Bu PostgreSQL sifresi degildir; yalnizca web admin paneli sifresidir.

## 7. Kodlari IDE'de Ac

VS Code icin paket klasorunde:

\`\`\`powershell
code .
\`\`\`

Ana kod bolumleri:

- \`app/\`: admin paneli ve viewer arayuzu
- \`app/src/\`: UI, analiz, heatmap ve viewer adapter kodu
- \`server/\`: Node.js API, guvenlik ve veri katmani
- \`viewer-runtime/\`: PlayCanvas/SuperSplat viewer baglantisi
- \`downloads/viewer/\`: tarayiciya sunulan yerel viewer build'i
- \`data/viewers.json\`: paket icin tokenlari yenilenmis portfoy ayarlari
- \`docs/\`, \`README.md\`, \`CHECKPOINT.md\`: teknik dokumantasyon

## 8. Kod ve Test Kontrolleri

\`\`\`powershell
npm.cmd run check
npm.cmd test
\`\`\`

Tam test birkac dakika surebilir. \`npm warn allow-scripts\` tek basina kurulum hatasi degildir; komutun cikis kodu ve son satiri esas alinir.

## 9. Sik Karsilasilan Sorunlar

### 4173 portu kullanimda

\`\`\`powershell
$env:PORT=4174
npm.cmd start
\`\`\`

Bu durumda adres \`http://localhost:4174/admin\` olur.

### Node bulunamiyor

Yeni bir terminal ac ve \`node -v\` calistir. Surum 18 veya uzeri olmali. Node.js kurulumundan sonra Windows'u yeniden baslatmak gerekebilir.

### Admin sifresi kabul edilmiyor

Dogru makinedeki paket klasorunde \`npm.cmd run admin:reset-password\` calistir. Her proje kopyasinin admin kimlik dosyasi ayridir.

### Viewer bos veya siyah gorunuyor

- \`npm.cmd start\` terminalindeki hatayi kontrol et.
- Linki admin panelinden tekrar kopyala; token eksik link 403 verir.
- Tarayicida donanim hizlandirmanin acik oldugunu kontrol et.
- \`http://localhost:4173/api/health\` adresinin cevap verdigini dogrula.

### Splat dosyasi acilmiyor

Paket aktif portfoyun referans verdigi SOG ve kaynak PLY dosyalarini icerir. Dosya butunlugunu tekrar kontrol etmek icin temiz bir cikarma yapip \`VERIFY-PACKAGE.ps1\` calistir.

## 10. Guvenlik Sinirlari

- Bu paket local gelistirme ve kod inceleme icindir.
- \`HOST=0.0.0.0\` ile internete dogrudan acma.
- Production icin HTTPS reverse proxy, PostgreSQL, yedekleme, secret yonetimi ve domain ayarlari ayrica tamamlanmalidir.
- \`storage/admin-auth.json\`, \`storage/events.jsonl\`, \`storage/access.json\` ve production \`.env\` dosyalarini yeniden paylasma.
- Paket icindeki portfoy tokenlari yalnizca bu paket kopyasi icin yenilenmistir.

## 11. Pakete Dahil Edilmeyenler

- \`node_modules\` (\`npm.cmd ci\` ile yeniden kurulur)
- Eski admin sifresi ve oturumlar
- Ziyaret/heatmap analiz kayitlari ve sayaclar
- PostgreSQL dump/yedekleri
- Makineye bagli DPAPI secretlari
- Production ortam degiskenleri
- Kullanilmayan benchmark splat kopyalari

Teknik mimari ve production notlari icin \`README.md\`, \`server/POSTGRESQL.md\` ve \`deployment/PRODUCTION.md\` dosyalarini incele.
`;
}

const setupScript = `@echo off\r
setlocal\r
cd /d "%~dp0"\r
where node >nul 2>nul\r
if errorlevel 1 (\r
  echo HATA: Node.js bulunamadi. Node.js 18 veya daha yeni bir surum kur.\r
  pause\r
  exit /b 1\r
)\r
for /f "tokens=1 delims=." %%V in ('node -p "process.versions.node"') do set NODE_MAJOR=%%V\r
if %NODE_MAJOR% LSS 18 (\r
  echo HATA: Node.js 18 veya daha yeni bir surum gerekli.\r
  pause\r
  exit /b 1\r
)\r
echo [1/2] Kilitli npm bagimliliklari kuruluyor...\r
call npm.cmd ci\r
if errorlevel 1 (\r
  echo HATA: npm ci tamamlanamadi. Interneti ve terminal cikisini kontrol et.\r
  pause\r
  exit /b 1\r
)\r
if not exist "storage\\admin-auth.json" (\r
  echo [2/2] Ilk admin sifresi olusturuluyor...\r
  call npm.cmd run admin:bootstrap\r
  if errorlevel 1 (\r
    echo HATA: Admin sifresi olusturulamadi.\r
    pause\r
    exit /b 1\r
  )\r
) else (\r
  echo [2/2] Admin sifresi zaten hazir; degistirilmedi.\r
)\r
echo.\r
echo KURULUM TAMAM. Yukaridaki ADMIN_PASSWORD degerini guvenli yerde tut.\r
echo Projeyi baslatmak icin START-LOCAL.cmd calistir.\r
pause\r
`;

const startScript = `@echo off\r
setlocal\r
cd /d "%~dp0"\r
if not exist "node_modules" (\r
  echo HATA: Once SETUP-LOCAL.cmd calistir.\r
  pause\r
  exit /b 1\r
)\r
if not exist "storage\\admin-auth.json" (\r
  echo HATA: Admin sifresi hazir degil. Once SETUP-LOCAL.cmd calistir.\r
  pause\r
  exit /b 1\r
)\r
call npm.cmd start\r
if errorlevel 1 pause\r
`;

const verifyScript = `$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$ManifestPath = Join-Path $Root "package-manifest.json"
if (-not (Test-Path -LiteralPath $ManifestPath -PathType Leaf)) {
  throw "package-manifest.json bulunamadi."
}
$Manifest = Get-Content -LiteralPath $ManifestPath -Raw | ConvertFrom-Json
$Expected = @{}
foreach ($File in $Manifest.files) {
  $Relative = [string]$File.path
  if ($Relative.Contains("..") -or $Relative.StartsWith("/") -or $Relative.Contains("\\")) {
    throw "Guvenli olmayan manifest yolu: $Relative"
  }
  $Target = Join-Path $Root ($Relative.Replace("/", [IO.Path]::DirectorySeparatorChar))
  if (-not (Test-Path -LiteralPath $Target -PathType Leaf)) {
    throw "Eksik dosya: $Relative"
  }
  $Info = Get-Item -LiteralPath $Target
  if ($Info.Length -ne [long]$File.sizeBytes) {
    throw "Boyut eslesmiyor: $Relative"
  }
  $Hash = (Get-FileHash -LiteralPath $Target -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($Hash -ne ([string]$File.sha256).ToLowerInvariant()) {
    throw "SHA-256 eslesmiyor: $Relative"
  }
  $Expected[$Relative.ToLowerInvariant()] = $true
}
$Actual = Get-ChildItem -LiteralPath $Root -Recurse -File | ForEach-Object {
  $_.FullName.Substring($Root.Length + 1).Replace("\\", "/")
} | Where-Object { $_ -ne "package-manifest.json" }
foreach ($Relative in $Actual) {
  if (-not $Expected.ContainsKey($Relative.ToLowerInvariant())) {
    throw "Manifest disi dosya bulundu: $Relative"
  }
}
if ($Actual.Count -ne [int]$Manifest.fileCount) {
  throw "Dosya sayisi manifest ile eslesmiyor."
}
Write-Host "PACKAGE_OK" -ForegroundColor Green
Write-Host ("Package: " + $Manifest.packageId)
Write-Host ("Files: " + $Manifest.fileCount)
`;

function parseArguments(argv) {
  const [command = "build", ...rest] = argv;
  const allowed = command === "build"
    ? ["--output", "--id"]
    : command === "verify"
      ? ["--bundle", "--manifest-sha256"]
      : command === "verify-archive"
        ? ["--archive", "--archive-sha256", "--manifest-sha256"]
        : [];
  if (!allowed.length) throw new Error("Command must be build, verify, or verify-archive.");
  const values = {};
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index];
    const value = rest[index + 1];
    if (!allowed.includes(name) || !value || value.startsWith("--") || Object.hasOwn(values, name)) {
      throw new Error(`Invalid argument: ${name || ""}`);
    }
    values[name] = value;
  }
  return { command, values };
}

async function main() {
  const { command, values } = parseArguments(process.argv.slice(2));
  let result;
  if (command === "build") {
    result = await buildDeveloperPackage({
      outputDir: values["--output"] ? path.resolve(values["--output"]) : undefined,
      packageId: values["--id"]
    });
  } else if (command === "verify") {
    if (!values["--bundle"]) throw new Error("--bundle is required.");
    result = await verifyPackageDirectory({
      bundleDir: values["--bundle"],
      expectedManifestSha256: values["--manifest-sha256"]
    });
  } else {
    if (!values["--archive"] || !values["--archive-sha256"]) {
      throw new Error("--archive and --archive-sha256 are required.");
    }
    result = await verifyPackageArchive({
      archivePath: values["--archive"],
      expectedArchiveSha256: values["--archive-sha256"],
      expectedManifestSha256: values["--manifest-sha256"]
    });
  }
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
