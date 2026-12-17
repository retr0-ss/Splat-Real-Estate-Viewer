// Atomik yazma, checksum manifesti, yedek rotasyonu ve guvenli restore islemlerini uygular.

import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";

const backupSchemaVersion = 1;
const backupIdPattern = /^[a-zA-Z0-9-]{1,100}$/;
const validReasons = new Set(["automatic", "manual", "pre-restore", "pre-privacy", "pre-retention"]);

// Veri once ayni dizindeki gecici dosyaya yazilir, sonra atomik olarak hedefin yerini alir.
export async function atomicWriteFile(filePath, data, encoding = "utf8") {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = temporaryFilePath(filePath);

  try {
    await writeFile(temporaryPath, data, encoding);
    await replaceFile(temporaryPath, filePath);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

// Her yedek checksum manifestiyle dogrulanir; tamamlanmamis yedek hicbir zaman restore listesine girmez.
export function createBackupManager({ viewersFile, accessFile, eventsFile, backupsDir, maxBackups = 12 }) {
  const runtimeFiles = [
    { key: "viewers", name: "viewers.json", source: viewersFile },
    { key: "access", name: "access.json", source: accessFile },
    { key: "events", name: "events.jsonl", source: eventsFile }
  ];

  async function ensure() {
    await mkdir(backupsDir, { recursive: true });
  }

  async function list() {
    await ensure();
    const entries = await readdir(backupsDir, { withFileTypes: true });
    const backups = [];

    for (const entry of entries) {
      if (!entry.isDirectory() || !backupIdPattern.test(entry.name)) continue;
      try {
        const manifest = await readManifest(path.join(backupsDir, entry.name));
        backups.push(backupDescriptor(manifest));
      } catch {
        // Incomplete or invalid backup directories are not exposed to the admin UI.
      }
    }

    return backups.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  async function create(reason = "manual", options = {}) {
    await ensure();
    const normalizedReason = validReasons.has(reason) ? reason : "manual";
    const createdAt = new Date().toISOString();
    const id = `${compactTimestamp(createdAt)}-${normalizedReason}-${randomBytes(3).toString("hex")}`;
    const temporaryDir = path.join(backupsDir, `.${id}.tmp`);
    const finalDir = path.join(backupsDir, id);
    const files = {};

    await mkdir(temporaryDir, { recursive: true });
    try {
      for (const file of runtimeFiles) {
        const target = path.join(temporaryDir, file.name);
        await copyFile(file.source, target);
        const fileStat = await stat(target);
        files[file.key] = {
          name: file.name,
          sizeBytes: fileStat.size,
          sha256: await fileHash(target)
        };
      }

      const manifest = {
        schemaVersion: backupSchemaVersion,
        id,
        createdAt,
        reason: normalizedReason,
        files
      };
      await atomicWriteFile(path.join(temporaryDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
      await validateBackup(temporaryDir, id);
      await rename(temporaryDir, finalDir);
      await pruneBackups(maxBackups, new Set(options.preserveIds || []));
      return backupDescriptor(manifest);
    } catch (error) {
      await rm(temporaryDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  async function ensureAutomatic(intervalMs = 24 * 60 * 60 * 1000) {
    const backups = await list();
    const latest = backups.find((backup) => backup.reason === "automatic");
    if (latest && Date.now() - Date.parse(latest.createdAt) < intervalMs) return latest;
    return create("automatic");
  }

  async function restore(id) {
    const backupDir = resolveBackupDir(id);
    await validateBackup(backupDir, id);
    const pending = [];

    try {
      for (const file of runtimeFiles) {
        const temporaryPath = temporaryFilePath(file.source);
        await copyFile(path.join(backupDir, file.name), temporaryPath);
        pending.push({ temporaryPath, destination: file.source });
      }

      for (const file of pending) {
        await replaceFile(file.temporaryPath, file.destination);
      }
    } catch (error) {
      await Promise.all(pending.map((file) => rm(file.temporaryPath, { force: true }).catch(() => undefined)));
      throw error;
    }
  }

  async function validateBackup(backupDir, id) {
    const manifest = await readManifest(backupDir);
    if (manifest.id !== id) throw new Error("Yedek kimligi dogrulanamadi.");

    for (const file of runtimeFiles) {
      const metadata = manifest.files?.[file.key];
      const backupFile = path.join(backupDir, file.name);
      if (!metadata || metadata.name !== file.name) throw new Error("Yedek manifesti eksik.");
      const fileStat = await stat(backupFile);
      if (fileStat.size !== metadata.sizeBytes || await fileHash(backupFile) !== metadata.sha256) {
        throw new Error("Yedek dosyasi butunluk kontrolunden gecemedi.");
      }
    }

    await validateViewers(path.join(backupDir, "viewers.json"));
    await validateAccess(path.join(backupDir, "access.json"));
    await validateEvents(path.join(backupDir, "events.jsonl"));
    return manifest;
  }

  async function pruneBackups(limit, preserveIds = new Set()) {
    const backups = await list();
    const keep = new Set(backups.filter((backup) => preserveIds.has(backup.id)).map((backup) => backup.id));
    for (const backup of backups) {
      if (keep.size >= Math.max(1, limit)) break;
      keep.add(backup.id);
    }
    const expired = backups.filter((backup) => !keep.has(backup.id));
    await Promise.all(expired.map((backup) => rm(resolveBackupDir(backup.id), { recursive: true, force: true })));
  }

  function resolveBackupDir(id) {
    if (!backupIdPattern.test(String(id || ""))) throw new Error("Gecersiz yedek kimligi.");
    return path.join(backupsDir, id);
  }

  return { create, ensure, ensureAutomatic, list, restore, validate: (id) => validateBackup(resolveBackupDir(id), id) };
}

async function readManifest(backupDir) {
  const raw = await readFile(path.join(backupDir, "manifest.json"), "utf8");
  const manifest = JSON.parse(stripBom(raw));
  if (manifest?.schemaVersion !== backupSchemaVersion || !backupIdPattern.test(manifest?.id || "")) {
    throw new Error("Desteklenmeyen yedek manifesti.");
  }
  if (!Number.isFinite(Date.parse(manifest.createdAt)) || !validReasons.has(manifest.reason)) {
    throw new Error("Gecersiz yedek bilgisi.");
  }
  return manifest;
}

function backupDescriptor(manifest) {
  return {
    id: manifest.id,
    createdAt: manifest.createdAt,
    reason: manifest.reason,
    sizeBytes: Object.values(manifest.files || {}).reduce((sum, file) => sum + (Number(file.sizeBytes) || 0), 0)
  };
}

async function validateViewers(filePath) {
  const parsed = JSON.parse(stripBom(await readFile(filePath, "utf8")));
  if (!Array.isArray(parsed)) throw new Error("Yedekteki portfoy verisi gecersiz.");
  const slugs = new Set();
  for (const viewer of parsed) {
    if (!viewer || typeof viewer !== "object" || !/^[a-z0-9-]{1,80}$/.test(viewer.slug || "") || slugs.has(viewer.slug)) {
      throw new Error("Yedekteki portfoy kimlikleri gecersiz.");
    }
    slugs.add(viewer.slug);
  }
}

async function validateAccess(filePath) {
  const parsed = JSON.parse(stripBom(await readFile(filePath, "utf8")));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !parsed.viewers || typeof parsed.viewers !== "object" || Array.isArray(parsed.viewers)) {
    throw new Error("Yedekteki erisim verisi gecersiz.");
  }
}

async function validateEvents(filePath) {
  const lines = createInterface({ input: createReadStream(filePath, { encoding: "utf8" }), crlfDelay: Infinity });
  let lineNumber = 0;
  for await (const line of lines) {
    lineNumber += 1;
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(lineNumber === 1 ? stripBom(line) : line);
    } catch {
      throw new Error(`Yedekteki event verisi ${lineNumber}. satirda gecersiz.`);
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      throw new Error(`Yedekteki event verisi ${lineNumber}. satirda gecersiz.`);
    }
  }
}

async function fileHash(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

async function replaceFile(temporaryPath, destination) {
  try {
    await rename(temporaryPath, destination);
    return;
  } catch (error) {
    if (!["EEXIST", "EPERM", "ENOTEMPTY"].includes(error.code)) throw error;
  }

  const displacedPath = `${destination}.${randomBytes(4).toString("hex")}.previous`;
  let displaced = false;
  try {
    await rename(destination, displacedPath);
    displaced = true;
    await rename(temporaryPath, destination);
    await rm(displacedPath, { force: true });
  } catch (error) {
    if (displaced) {
      await unlink(destination).catch(() => undefined);
      await rename(displacedPath, destination).catch(() => undefined);
    }
    throw error;
  }
}

function temporaryFilePath(filePath) {
  return `${filePath}.${process.pid}.${randomBytes(5).toString("hex")}.tmp`;
}

function compactTimestamp(value) {
  return value.replace(/[-:.]/g, "");
}

function stripBom(value) {
  return String(value).replace(/^\uFEFF/, "");
}
