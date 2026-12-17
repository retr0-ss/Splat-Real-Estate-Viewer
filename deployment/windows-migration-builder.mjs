// Windows sunucu tasimasi icin uygulama, veri, yedek ve secret zarflarini paketler.

import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildRelease, verifyRelease } from "./release-builder.mjs";
import {
  createSecretEnvelope,
  decryptSecretEnvelope
} from "./windows/secret-envelope.mjs";

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const defaultOutputDir = path.join(projectRoot, "migration-output");
const manifestName = "migration-manifest.json";
const schemaVersion = 1;

const mutableSources = Object.freeze([
  ["downloads/splats", "mutable/downloads/splats", true],
  ["downloads/logos", "mutable/downloads/logos", false],
  ["data/viewers.json", "mutable/data/viewers.json", true],
  ["storage/admin-auth.json", "mutable/storage/admin-auth.json", true],
  ["storage/access.json", "mutable/storage/access.json", false],
  ["storage/events.jsonl", "mutable/storage/events.jsonl", false],
  ["storage/backups", "mutable/storage/backups", false]
]);

const caddySources = Object.freeze([
  [
    "tools/caddy/windows-amd64/caddy_2.11.4_windows_amd64.zip",
    "prerequisites/caddy/caddy_2.11.4_windows_amd64.zip"
  ],
  [
    "tools/caddy/windows-amd64/caddy_2.11.4_checksums.txt",
    "prerequisites/caddy/caddy_2.11.4_checksums.txt"
  ],
  [
    "tools/caddy/windows-amd64/LICENSE",
    "prerequisites/caddy/LICENSE"
  ]
]);

export async function buildWindowsMigration({
  rootDir = projectRoot,
  outputDir = defaultOutputDir,
  backupManifestPath,
  migrationId,
  now = new Date(),
  readAnalyticsSecret = readSourceAnalyticsSecret,
  archiveOperations = createTarOperations()
} = {}) {
  const root = path.resolve(rootDir);
  const output = path.resolve(outputDir);
  const backup = await readBackup(root, backupManifestPath);
  const id = migrationId || createMigrationId(now);
  validateMigrationId(id);

  await mkdir(output, { recursive: true });
  const bundleDir = path.join(output, id);
  const archivePath = path.join(output, `${id}.tar.gz`);
  const keyPath = path.join(output, `${id}.analytics-transfer-key.json`);
  const receiptPath = path.join(output, `${id}.TRANSFER-CHECKSUMS.txt`);
  for (const target of [bundleDir, archivePath, keyPath, receiptPath]) {
    await assertMissing(target);
  }

  const temporary = path.join(output, `.${id}.${randomUUID()}.tmp`);
  const temporaryArchive = `${archivePath}.${randomUUID()}.tmp`;
  let analyticsSecret;
  let transferKey;
  let committed = false;

  try {
    await mkdir(temporary);
    const release = await buildRelease({
      rootDir: root,
      outputDir: path.join(temporary, "application"),
      now
    });

    for (const [source, destination, required] of mutableSources) {
      await copyOptionalTree(
        path.join(root, source),
        path.join(temporary, destination),
        { required, label: source }
      );
    }

    const databaseDir = path.join(temporary, "database");
    await mkdir(databaseDir, { recursive: true });
    const dumpDestination = path.join(databaseDir, backup.dumpName);
    const backupManifestDestination = path.join(
      databaseDir,
      backup.manifestName
    );
    await copyFile(backup.dumpPath, dumpDestination);
    await copyFile(backup.manifestPath, backupManifestDestination);

    for (const [source, destination] of caddySources) {
      await copyRegularFile(
        path.join(root, source),
        path.join(temporary, destination),
        source
      );
    }
    const caddyArchivePath = path.join(root, caddySources[0][0]);
    const caddyArchiveSha512 = await fileHash(caddyArchivePath, "sha512");
    await verifyCaddyArchiveChecksum(
      caddyArchiveSha512,
      path.join(root, caddySources[1][0]),
      path.basename(caddyArchivePath)
    );

    await copyRegularFile(
      path.join(root, "deployment/windows/install-server.ps1"),
      path.join(temporary, "INSTALL-SERVER.ps1"),
      "deployment/windows/install-server.ps1"
    );
    await copyRegularFile(
      path.join(root, "deployment/windows/secret-envelope.mjs"),
      path.join(temporary, "migration-tools/secret-envelope.mjs"),
      "deployment/windows/secret-envelope.mjs"
    );

    const exported = await readAnalyticsSecret(root);
    analyticsSecret = Buffer.from(exported.secretBase64, "base64");
    if (
      analyticsSecret.length < 32 ||
      secretFingerprint(analyticsSecret) !== exported.fingerprint
    ) {
      throw new Error("Kaynak analytics secret fingerprint eslesmiyor.");
    }
    transferKey = randomBytes(32);
    const protectedSecret = createSecretEnvelope(
      analyticsSecret,
      id,
      transferKey
    );
    await mkdir(path.join(temporary, "secrets"), { recursive: true });
    await writeJson(
      path.join(temporary, "secrets/analytics-secret.envelope.json"),
      protectedSecret.envelope
    );
    await writeJson(keyPath, protectedSecret.keyRecord, { exclusive: true });
    await run("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      path.join(root, "deployment/windows/protect-sensitive-file.ps1"),
      "-Path",
      keyPath
    ]);

    const readme = migrationReadme({
      migrationId: id,
      releaseId: release.releaseId,
      backupId: backup.manifest.id,
      keyFileName: path.basename(keyPath)
    });
    await writeFile(
      path.join(temporary, "README-MIGRATION.txt"),
      readme,
      "utf8"
    );

    const files = await describeFiles(temporary);
    const manifest = {
      schemaVersion,
      migrationId: id,
      createdAt: now.toISOString(),
      target: {
        os: "Windows 10/11 or Windows Server x64",
        node: ">=20",
        postgres: ">=17"
      },
      release: {
        releaseId: release.releaseId,
        path: portablePath(
          path.relative(temporary, release.releaseDir)
        ),
        manifestSha256: release.manifestSha256,
        fileCount: release.fileCount,
        totalBytes: release.totalBytes
      },
      database: {
        backupId: backup.manifest.id,
        dumpFile: portablePath(path.relative(temporary, dumpDestination)),
        manifestFile: portablePath(
          path.relative(temporary, backupManifestDestination)
        ),
        sha256: backup.manifest.sha256,
        sizeBytes: backup.manifest.sizeBytes,
        objectCount: backup.manifest.objectCount
      },
      analytics: {
        envelopeFile: "secrets/analytics-secret.envelope.json",
        decryptHelper: "migration-tools/secret-envelope.mjs",
        fingerprint: exported.fingerprint,
        keyFileName: path.basename(keyPath),
        keyStoredOutsideArchive: true
      },
      caddy: {
        version: "2.11.4",
        archiveFile: caddySources[0][1],
        archiveSha512: caddyArchiveSha512
      },
      mutable: {
        included: mutableSources.map(([source]) => source),
        excludedMachineBoundSecrets: [
          "storage/postgres-app.dpapi.json",
          "storage/postgres-admin.dpapi.json",
          "storage/analytics-hash.dpapi.json"
        ]
      },
      fileCount: files.length,
      totalBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0),
      files
    };
    const manifestPath = path.join(temporary, manifestName);
    await writeJson(manifestPath, manifest);
    const manifestSha256 = await fileHash(manifestPath);

    await rename(temporary, bundleDir);
    committed = true;
    await verifyWindowsMigration({
      bundleDir,
      expectedManifestSha256: manifestSha256
    });

    await archiveOperations.create({
      archivePath: temporaryArchive,
      sourceParent: output,
      sourceName: id
    });
    await rename(temporaryArchive, archivePath);
    const archiveSha256 = await fileHash(archivePath);
    const keySha256 = await fileHash(keyPath);
    await verifyWindowsMigrationArchive({
      archivePath,
      expectedArchiveSha256: archiveSha256,
      expectedManifestSha256: manifestSha256,
      expectedMigrationId: id,
      archiveOperations
    });

    await writeFile(
      receiptPath,
      [
        `MIGRATION_ID=${id}`,
        `ARCHIVE_FILE=${path.basename(archivePath)}`,
        `ARCHIVE_SHA256=${archiveSha256}`,
        `MANIFEST_SHA256=${manifestSha256}`,
        `TRANSFER_KEY_FILE=${path.basename(keyPath)}`,
        `TRANSFER_KEY_SHA256=${keySha256}`,
        `DATABASE_BACKUP_ID=${backup.manifest.id}`,
        `DATABASE_DUMP_SHA256=${backup.manifest.sha256}`,
        ""
      ].join("\n"),
      { encoding: "utf8", flag: "wx" }
    );

    return {
      ok: true,
      migrationId: id,
      bundleDir,
      archivePath,
      archiveSha256,
      manifestSha256,
      keyPath,
      keySha256,
      receiptPath,
      releaseId: release.releaseId,
      backupId: backup.manifest.id,
      backupSha256: backup.manifest.sha256,
      fileCount: files.length,
      totalBytes: manifest.totalBytes
    };
  } catch (error) {
    if (committed) await rm(bundleDir, { recursive: true, force: true });
    await rm(archivePath, { force: true });
    await rm(keyPath, { force: true });
    await rm(receiptPath, { force: true });
    throw error;
  } finally {
    if (analyticsSecret) analyticsSecret.fill(0);
    if (transferKey) transferKey.fill(0);
    await rm(temporary, { recursive: true, force: true });
    await rm(temporaryArchive, { force: true });
  }
}

export async function verifyWindowsMigration({
  bundleDir,
  expectedManifestSha256
} = {}) {
  const bundle = path.resolve(String(bundleDir || ""));
  await assertNormalDirectory(bundle, "Migration bundle");
  const manifestPath = path.join(bundle, manifestName);
  const actualManifestSha256 = await fileHash(manifestPath);
  if (
    expectedManifestSha256 &&
    normalizeHash(expectedManifestSha256, "Manifest SHA-256") !==
      actualManifestSha256
  ) {
    throw new Error("Migration manifest SHA-256 eslesmiyor.");
  }
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  validateManifest(manifest, path.basename(bundle));

  const actual = await describeFiles(bundle, {
    skip: new Set([manifestName])
  });
  const expected = manifest.files;
  if (
    actual.length !== expected.length ||
    actual.length !== manifest.fileCount
  ) {
    throw new Error("Migration dosya sayisi eslesmiyor.");
  }
  for (let index = 0; index < actual.length; index += 1) {
    if (
      actual[index].path !== expected[index].path ||
      actual[index].sizeBytes !== expected[index].sizeBytes ||
      actual[index].sha256 !== expected[index].sha256
    ) {
      throw new Error(
        `Migration dosya butunlugu eslesmiyor: ${expected[index]?.path || index}`
      );
    }
  }
  const totalBytes = actual.reduce((sum, file) => sum + file.sizeBytes, 0);
  if (totalBytes !== manifest.totalBytes) {
    throw new Error("Migration toplam boyutu eslesmiyor.");
  }

  const release = await verifyRelease({
    releaseDir: path.join(bundle, manifest.release.path),
    expectedManifestSha256: manifest.release.manifestSha256
  });
  const dump = path.join(bundle, manifest.database.dumpFile);
  const dumpInfo = await stat(dump);
  if (
    dumpInfo.size !== manifest.database.sizeBytes ||
    await fileHash(dump) !== manifest.database.sha256
  ) {
    throw new Error("Migration PostgreSQL dump butunlugu eslesmiyor.");
  }

  return {
    ok: true,
    migrationId: manifest.migrationId,
    manifestSha256: actualManifestSha256,
    releaseId: release.releaseId,
    backupId: manifest.database.backupId,
    fileCount: actual.length,
    totalBytes
  };
}

export async function verifyWindowsMigrationArchive({
  archivePath,
  expectedArchiveSha256,
  expectedManifestSha256,
  expectedMigrationId,
  archiveOperations = createTarOperations()
} = {}) {
  const archive = path.resolve(String(archivePath || ""));
  const expectedArchive = normalizeHash(
    expectedArchiveSha256,
    "Archive SHA-256"
  );
  if (await fileHash(archive) !== expectedArchive) {
    throw new Error("Migration archive SHA-256 eslesmiyor.");
  }
  validateMigrationId(expectedMigrationId);

  const temporary = path.join(
    path.dirname(archive),
    `.verify-${expectedMigrationId}-${randomUUID()}`
  );
  try {
    await mkdir(temporary);
    await archiveOperations.extract({
      archivePath: archive,
      destination: temporary
    });
    const entries = await readdir(temporary);
    if (
      entries.length !== 1 ||
      entries[0] !== expectedMigrationId
    ) {
      throw new Error("Migration archive kok dizini gecersiz.");
    }
    return await verifyWindowsMigration({
      bundleDir: path.join(temporary, expectedMigrationId),
      expectedManifestSha256
    });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export function createTarOperations(command = "tar") {
  return {
    async create({ archivePath, sourceParent, sourceName }) {
      await run(command, [
        "-czf",
        archivePath,
        "-C",
        sourceParent,
        sourceName
      ]);
    },
    async extract({ archivePath, destination }) {
      await run(command, ["-xzf", archivePath, "-C", destination]);
    }
  };
}

async function readSourceAnalyticsSecret(rootDir) {
  const script = path.join(
    rootDir,
    "deployment/windows/export-analytics-secret.ps1"
  );
  const record = path.join(
    rootDir,
    "storage/analytics-hash.dpapi.json"
  );
  const result = await run(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      script,
      "-RecordPath",
      record
    ],
    { capture: true }
  );
  const parsed = JSON.parse(result.stdout);
  if (
    parsed.schemaVersion !== 1 ||
    !/^[a-f0-9]{16}$/.test(String(parsed.fingerprint || "")) ||
    !parsed.secretBase64
  ) {
    throw new Error("Analytics secret export sonucu gecersiz.");
  }
  return parsed;
}

async function readBackup(root, requestedManifestPath) {
  let manifestPath = requestedManifestPath
    ? path.resolve(requestedManifestPath)
    : "";
  if (!manifestPath) {
    const backupDir = path.join(root, "storage/postgres-backups");
    const candidates = (await readdir(backupDir))
      .filter((name) => name.endsWith(".json"))
      .sort()
      .reverse();
    if (!candidates.length) {
      throw new Error("PostgreSQL backup manifesti bulunamadi.");
    }
    manifestPath = path.join(backupDir, candidates[0]);
  }
  await assertNormalFile(manifestPath, "PostgreSQL backup manifesti");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (
    manifest.schemaVersion !== 1 ||
    !/^[a-zA-Z0-9-]{1,100}$/.test(String(manifest.id || "")) ||
    manifest.dumpFile !== `${manifest.id}.dump` ||
    !Number.isSafeInteger(Number(manifest.sizeBytes)) ||
    !Number.isSafeInteger(Number(manifest.objectCount)) ||
    !/^[a-f0-9]{64}$/.test(String(manifest.sha256 || ""))
  ) {
    throw new Error("PostgreSQL backup manifest semasi gecersiz.");
  }
  const dumpPath = path.join(path.dirname(manifestPath), manifest.dumpFile);
  await assertNormalFile(dumpPath, "PostgreSQL dump");
  const details = await stat(dumpPath);
  if (
    details.size !== Number(manifest.sizeBytes) ||
    await fileHash(dumpPath) !== manifest.sha256
  ) {
    throw new Error("PostgreSQL backup SHA-256 eslesmiyor.");
  }
  return {
    manifest,
    manifestPath,
    manifestName: path.basename(manifestPath),
    dumpPath,
    dumpName: path.basename(dumpPath)
  };
}

async function copyOptionalTree(source, destination, { required, label }) {
  let details;
  try {
    details = await lstat(source);
  } catch (error) {
    if (error?.code === "ENOENT" && !required) return;
    throw new Error(`Migration kaynagi bulunamadi: ${label}`);
  }
  if (details.isSymbolicLink()) {
    throw new Error(`Migration kaynagi symlink olamaz: ${label}`);
  }
  if (details.isFile()) {
    await copyRegularFile(source, destination, label);
    return;
  }
  if (!details.isDirectory()) {
    throw new Error(`Migration kaynagi dosya veya dizin olmali: ${label}`);
  }
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      throw new Error(`Migration kaynagi symlink iceriyor: ${label}`);
    }
    await copyOptionalTree(
      path.join(source, entry.name),
      path.join(destination, entry.name),
      { required: true, label: `${label}/${entry.name}` }
    );
  }
}

async function copyRegularFile(source, destination, label) {
  await assertNormalFile(source, label);
  await mkdir(path.dirname(destination), { recursive: true });
  await copyFile(source, destination);
}

async function describeFiles(root, { skip = new Set() } = {}) {
  const files = [];
  await walk(root, "");
  return files.sort((left, right) =>
    left.path.localeCompare(right.path, "en")
  );

  async function walk(directory, prefix) {
    for (const entry of (await readdir(directory, {
      withFileTypes: true
    })).sort((left, right) => left.name.localeCompare(right.name, "en"))) {
      const absolute = path.join(directory, entry.name);
      const relative = portablePath(path.join(prefix, entry.name));
      if (skip.has(relative)) continue;
      if (entry.isSymbolicLink()) {
        throw new Error(`Migration paketi symlink iceriyor: ${relative}`);
      }
      if (entry.isDirectory()) {
        await walk(absolute, relative);
      } else if (entry.isFile()) {
        const details = await stat(absolute);
        files.push({
          path: relative,
          sizeBytes: details.size,
          sha256: await fileHash(absolute)
        });
      }
    }
  }
}

async function fileHash(filePath, algorithm = "sha256") {
  const hash = createHash(algorithm);
  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.once("error", reject);
    stream.once("end", resolve);
  });
  return hash.digest("hex");
}

async function verifyCaddyArchiveChecksum(
  actualSha512,
  checksumFile,
  archiveName
) {
  const line = (await readFile(checksumFile, "utf8"))
    .split(/\r?\n/)
    .find((item) => item.trim().endsWith(`  ${archiveName}`));
  if (!line || line.trim().split(/\s+/)[0] !== actualSha512) {
    throw new Error("Caddy resmi SHA-512 checksum eslesmiyor.");
  }
}

function validateManifest(manifest, directoryName) {
  if (
    manifest?.schemaVersion !== schemaVersion ||
    manifest.migrationId !== directoryName ||
    !Array.isArray(manifest.files) ||
    !Number.isSafeInteger(manifest.fileCount) ||
    !Number.isSafeInteger(manifest.totalBytes) ||
    !/^[a-f0-9]{64}$/.test(String(manifest.database?.sha256 || "")) ||
    !/^[a-f0-9]{64}$/.test(
      String(manifest.release?.manifestSha256 || "")
    )
  ) {
    throw new Error("Migration manifest semasi gecersiz.");
  }
  validateMigrationId(manifest.migrationId);
  const seen = new Set();
  for (const file of manifest.files) {
    validateRelativePath(file.path);
    if (
      seen.has(file.path) ||
      !Number.isSafeInteger(file.sizeBytes) ||
      file.sizeBytes < 0 ||
      !/^[a-f0-9]{64}$/.test(String(file.sha256 || ""))
    ) {
      throw new Error("Migration manifest dosya kaydi gecersiz.");
    }
    seen.add(file.path);
  }
}

function validateRelativePath(value) {
  if (
    typeof value !== "string" ||
    !value ||
    path.isAbsolute(value) ||
    value.includes("\\") ||
    value.includes("\0") ||
    value.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw new Error(`Gecersiz migration yolu: ${value}`);
  }
}

function createMigrationId(now) {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  return `splat-windows-migration-${stamp}`;
}

function validateMigrationId(value) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,179}$/.test(String(value || ""))) {
    throw new Error("Migration kimligi gecersiz.");
  }
}

function secretFingerprint(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function normalizeHash(value, label) {
  const normalized = String(value || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    throw new Error(`${label} 64 karakter hex olmali.`);
  }
  return normalized;
}

function portablePath(value) {
  return String(value).split(path.sep).join("/");
}

async function assertMissing(target) {
  try {
    await lstat(target);
    throw new Error(`Migration hedefi zaten var: ${target}`);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
}

async function assertNormalFile(target, label) {
  const details = await lstat(target);
  if (!details.isFile() || details.isSymbolicLink()) {
    throw new Error(`${label} normal dosya olmali.`);
  }
}

async function assertNormalDirectory(target, label) {
  const details = await lstat(target);
  if (!details.isDirectory() || details.isSymbolicLink()) {
    throw new Error(`${label} normal dizin olmali.`);
  }
}

async function writeJson(target, value, { exclusive = false } = {}) {
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    ...(exclusive ? { flag: "wx" } : {})
  });
}

function migrationReadme({
  migrationId,
  releaseId,
  backupId,
  keyFileName
}) {
  return [
    "SPLAT VIEWER - WINDOWS SUNUCU MIGRATION PAKETI",
    "",
    `Migration: ${migrationId}`,
    `Release: ${releaseId}`,
    `PostgreSQL backup: ${backupId}`,
    "",
    "GEREKENLER",
    "- Windows x64 ve tum guncel guvenlik yamalari",
    "- Node.js 20 LTS x64",
    "- PostgreSQL 17 x64",
    "- Alan adinin sunucunun public IP adresine yonlenmesi",
    "- Router uzerinde TCP 80 ve 443 port yonlendirmesi",
    "",
    "KURULUM",
    "1. Archive SHA-256 degerini TRANSFER-CHECKSUMS dosyasiyla dogrula.",
    "2. Bu klasoru sunucuya cikart.",
    `3. ${keyFileName} dosyasini archive disindan sunucuya aktar.`,
    "4. PowerShell'i Yonetici olarak ac.",
    "5. On kontrol:",
    "   powershell -ExecutionPolicy Bypass -File .\\INSTALL-SERVER.ps1 -Command preflight",
    "6. Kurulum:",
    "   powershell -ExecutionPolicy Bypass -File .\\INSTALL-SERVER.ps1 -Command install -Domain viewer.example.com -AcmeEmail admin@example.com -MigrationKeyPath C:\\Transfer\\analytics-transfer-key.json",
    "7. Durum:",
    "   powershell -ExecutionPolicy Bypass -File .\\INSTALL-SERVER.ps1 -Command status",
    "",
    "Transfer anahtari archive icinde degildir. Herkese acik bir yerde tutma.",
    "Eski makineyi DNS, HTTPS, viewer, admin, upload ve analiz testleri bitmeden silme.",
    ""
  ].join("\n");
}

function run(command, args, { capture = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", capture ? "pipe" : "ignore", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${command} zaman asimina ugradi.`));
    }, 300_000);
    if (capture) {
      child.stdout.on("data", (chunk) => {
        if (stdout.length < 1_000_000) stdout += chunk.toString();
      });
    }
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 32_000) stderr += chunk.toString();
    });
    child.once("error", finish);
    child.once("exit", (code, signal) => {
      if (code === 0) finish(null, { stdout, stderr });
      else {
        finish(new Error(
          `${command} basarisiz: ${clean(stderr) || code || signal}`
        ));
      }
    });

    function finish(error, result) {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    }
  });
}

function clean(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, 500);
}

function readNamedArguments(args, allowed) {
  const values = {};
  const input = [...args];
  while (input.length) {
    const name = input.shift();
    const value = input.shift();
    if (
      !allowed.includes(name) ||
      Object.hasOwn(values, name) ||
      !value ||
      value.startsWith("--")
    ) {
      throw new Error("Windows migration argumanlari gecersiz.");
    }
    values[name] = value;
  }
  return values;
}

async function runCli() {
  const [command, ...args] = process.argv.slice(2);
  if (command === "build") {
    const values = readNamedArguments(args, [
      "--backup-manifest",
      "--output"
    ]);
    const result = await buildWindowsMigration({
      backupManifestPath: values["--backup-manifest"],
      outputDir: values["--output"] || defaultOutputDir
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (command === "verify") {
    const values = readNamedArguments(args, [
      "--bundle",
      "--manifest-sha256"
    ]);
    const result = await verifyWindowsMigration({
      bundleDir: values["--bundle"],
      expectedManifestSha256: values["--manifest-sha256"]
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (command === "verify-archive") {
    const values = readNamedArguments(args, [
      "--archive",
      "--archive-sha256",
      "--manifest-sha256",
      "--migration-id"
    ]);
    const result = await verifyWindowsMigrationArchive({
      archivePath: values["--archive"],
      expectedArchiveSha256: values["--archive-sha256"],
      expectedManifestSha256: values["--manifest-sha256"],
      expectedMigrationId: values["--migration-id"]
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  throw new Error("Komut build, verify veya verify-archive olmali.");
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  runCli().catch((error) => {
    process.stderr.write(`${clean(error.message)}\n`);
    process.exitCode = 1;
  });
}

export const windowsMigrationInternals = Object.freeze({
  createMigrationId,
  migrationReadme,
  secretFingerprint,
  validateRelativePath
});
