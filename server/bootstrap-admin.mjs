// Ilk admin parolasini veya zorunlu parola yenilemesini guvenli kayda donusturur.

import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateAdminPassword, writeAdminPasswordRecord } from "../server/adminAuth.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const credentialsFile = path.join(rootDir, "storage", "admin-auth.json");
const force = process.argv.includes("--force");
const exists = await stat(credentialsFile).then(() => true).catch((error) => {
  if (error?.code === "ENOENT") return false;
  throw error;
});

if (exists && !force) {
  console.error("Admin sifresi zaten mevcut. Degistirmek icin `npm run admin:reset-password` kullan.");
  process.exit(1);
}

const password = process.env.ADMIN_BOOTSTRAP_PASSWORD || generateAdminPassword();
await writeAdminPasswordRecord(credentialsFile, password);

console.log(force ? "Admin sifresi yenilendi; mevcut oturumlar kapatilacak." : "Admin sifresi olusturuldu.");
console.log(`ADMIN_PASSWORD=${password}`);
console.log("Bu sifre diske duz metin olarak yazilmadi.");