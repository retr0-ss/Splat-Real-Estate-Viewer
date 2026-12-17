// Mevcut bir portfoyun splat kaynagini dogrulanmis dosyayla degistiren CLI aracidir.

import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDataStore } from "./dataStore.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [command, slug, requestedSource, expectedSource = ""] = process.argv.slice(2);

if (command !== "activate-sog" || !/^[a-z0-9-]{1,80}$/.test(slug || "")) {
  fail("Kullanim: node server/splat-source-cli.mjs activate-sog <slug> <sog-source> [expected-source]");
}

const source = normalizeSogSource(requestedSource, slug);
const sourceFile = localDownloadPath(source);
const sourceStat = await stat(sourceFile).catch(() => null);
if (!sourceStat?.isFile() || sourceStat.size < 1) fail("SOG dosyasi bulunamadi veya bos.");

const backend = String(process.env.DATA_BACKEND || "file").trim().toLowerCase();
const store = await createDataStore({
  backend,
  connectionString: process.env.DATABASE_URL,
  schemaFile: path.join(rootDir, "server", "database-schema.sql"),
  files: {
    viewersFile: path.join(rootDir, "data", "viewers.json"),
    accessFile: path.join(rootDir, "storage", "access.json"),
    eventsFile: path.join(rootDir, "storage", "events.jsonl")
  },
  poolMax: process.env.DATABASE_POOL_MAX,
  connectionTimeoutMs: process.env.DATABASE_CONNECT_TIMEOUT_MS,
  ssl: databaseSslConfig()
});

try {
  await store.initialize();
  const viewers = await store.readViewers();
  const index = viewers.findIndex((viewer) => viewer.slug === slug);
  if (index === -1) fail("Viewer bulunamadi.");

  const viewer = viewers[index];
  const previousSource = String(viewer.viewer?.source || "");
  if (expectedSource && previousSource !== expectedSource) {
    fail(`Kaynak degismis; beklenen ${expectedSource}, bulunan ${previousSource || "(bos)"}.`);
  }

  const original = originalAsset(viewer);
  const sourceBytes = Math.max(0, Number(original?.sizeBytes) || 0);
  const ratio = sourceBytes ? sourceStat.size / sourceBytes : 0;
  const now = new Date().toISOString();

  viewers[index] = {
    ...viewer,
    viewer: {
      ...(viewer.viewer || {}),
      type: "script",
      source,
      scriptUrl: viewer.viewer?.scriptUrl || "/downloads/viewer/viewer.js",
      settings: {
        ...(viewer.viewer?.settings || {}),
        showNativeBranding: false
      }
    },
    asset: {
      type: "splat",
      fileName: path.basename(sourceFile),
      source,
      sizeBytes: sourceStat.size,
      uploadedAt: viewer.asset?.uploadedAt || now,
      ...(original ? { original } : {}),
      optimization: {
        status: "optimized",
        format: "sog",
        sourceFormat: "ply",
        tool: "@playcanvas/splat-transform",
        toolVersion: "2.7.1",
        sourceBytes,
        outputBytes: sourceStat.size,
        savedBytes: Math.max(0, sourceBytes - sourceStat.size),
        ratio: round(ratio, 4),
        reductionPercent: sourceBytes ? round((1 - ratio) * 100, 1) : 0,
        reason: "existing_asset_migration"
      }
    }
  };

  await store.writeViewers(viewers);
  console.log(JSON.stringify({
    ok: true,
    backend,
    slug,
    previousSource,
    source,
    sourceBytes,
    outputBytes: sourceStat.size,
    reductionPercent: sourceBytes ? round((1 - ratio) * 100, 1) : 0
  }, null, 2));
} finally {
  await store.close();
}

function originalAsset(viewer) {
  const asset = viewer.asset?.original || viewer.asset;
  if (!asset?.source || !String(asset.source).toLowerCase().endsWith(".ply")) return null;
  return {
    type: "splat",
    fileName: String(asset.fileName || path.basename(asset.source)),
    source: String(asset.source),
    sizeBytes: Math.max(0, Number(asset.sizeBytes) || 0),
    uploadedAt: String(asset.uploadedAt || new Date().toISOString())
  };
}

function normalizeSogSource(value, viewerSlug) {
  const source = String(value || "").trim();
  let url;
  try {
    url = new URL(source, "http://viewer.local");
  } catch {
    fail("Gecersiz SOG kaynak yolu.");
  }
  const expectedPrefix = `/downloads/splats/${viewerSlug}/`;
  if (
    url.origin !== "http://viewer.local" ||
    url.search ||
    url.hash ||
    !url.pathname.startsWith(expectedPrefix) ||
    !url.pathname.toLowerCase().endsWith(".sog")
  ) {
    fail(`SOG yolu ${expectedPrefix} altinda yerel bir .sog dosyasi olmali.`);
  }
  return url.pathname;
}

function localDownloadPath(source) {
  const relative = decodeURIComponent(source).replace(/^\/downloads\//, "");
  const target = path.resolve(rootDir, "downloads", relative);
  const base = path.resolve(rootDir, "downloads");
  if (target !== base && !target.startsWith(`${base}${path.sep}`)) fail("Dosya yolu reddedildi.");
  return target;
}

function databaseSslConfig() {
  const mode = String(process.env.DATABASE_SSL || "").trim().toLowerCase();
  if (!mode || mode === "disable" || mode === "false" || mode === "0") return false;
  return { rejectUnauthorized: mode !== "no-verify" };
}

function round(value, decimals) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
