// PostgreSQL sema, migration, dogrulama ve dosya aynalama komutlarini sunar.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDataStore } from "./dataStore.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const command = String(process.argv[2] || "status").toLowerCase();
const force = process.argv.includes("--force");
const connectionString = String(process.env.DATABASE_URL || "").trim();

if (!connectionString) {
  console.error("DATABASE_URL tanimli degil.");
  process.exit(1);
}

const store = await createDataStore({
  backend: "postgres",
  connectionString,
  applySchema: command === "schema" || command === "migrate",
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

  switch (command) {
    case "schema":
      print("PostgreSQL semasi hazir.", await store.status());
      break;
    case "migrate":
      print("JSON/JSONL verileri PostgreSQL'e aktarildi.", await store.importFromFiles({ force }));
      break;
    case "verify": {
      const verification = await store.verifyAgainstFiles();
      print(verification.matches ? "Veri esitligi dogrulandi." : "Veri esitligi BASARISIZ.", verification);
      if (!verification.matches) process.exitCode = 2;
      break;
    }
    case "mirror":
      await store.syncMirrors();
      print("PostgreSQL verileri uyumluluk dosyalarina yazildi.", await store.status());
      break;
    case "status":
      print("PostgreSQL durumu.", await store.status());
      break;
    default:
      throw new Error("Komut desteklenmiyor. Kullan: schema, migrate, verify, mirror veya status.");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await store.close();
}

function print(message, payload) {
  console.log(message);
  console.log(JSON.stringify(payload, null, 2));
}

function databaseSslConfig() {
  const mode = String(process.env.DATABASE_SSL || "").trim().toLowerCase();
  if (!mode || mode === "disable" || mode === "false" || mode === "0") return false;
  return { rejectUnauthorized: mode !== "no-verify" };
}