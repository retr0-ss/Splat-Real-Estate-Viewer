// Bu test scripti, windows migration akisinin basari ve hata kosullarini otomatik olarak dogrular.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createSecretEnvelope,
  decryptSecretEnvelope
} from "../deployment/windows/secret-envelope.mjs";
import {
  windowsMigrationInternals
} from "../deployment/windows-migration-builder.mjs";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const migrationId = "splat-windows-migration-20260729T000000Z";
const secret = randomBytes(48);
const protectedSecret = createSecretEnvelope(secret, migrationId);
const restored = decryptSecretEnvelope(
  protectedSecret.envelope,
  protectedSecret.keyRecord
);
assert.deepEqual(restored, secret);

const wrongKey = {
  ...protectedSecret.keyRecord,
  keyBase64: randomBytes(32).toString("base64")
};
assert.throws(
  () => decryptSecretEnvelope(protectedSecret.envelope, wrongKey),
  /authenticate|zarfi|butunluk/i
);

const tamperedEnvelope = {
  ...protectedSecret.envelope,
  ciphertextBase64: Buffer.from("tampered").toString("base64")
};
assert.throws(
  () => decryptSecretEnvelope(tamperedEnvelope, protectedSecret.keyRecord),
  /authenticate|butunluk/i
);

assert.equal(
  windowsMigrationInternals.createMigrationId(
    new Date("2026-07-29T12:34:56.000Z")
  ),
  "splat-windows-migration-20260729T123456Z"
);
assert.doesNotThrow(() =>
  windowsMigrationInternals.validateRelativePath(
    "mutable/downloads/splats/demo.sog"
  )
);
for (const unsafePath of [
  "../secret",
  "/absolute",
  "folder\\file",
  "folder//file"
]) {
  assert.throws(
    () => windowsMigrationInternals.validateRelativePath(unsafePath),
    /Gecersiz migration yolu/
  );
}

const readme = windowsMigrationInternals.migrationReadme({
  migrationId,
  releaseId: "v0.1.0-test",
  backupId: "backup-test",
  keyFileName: "transfer-key.json"
});
assert.match(readme, /Transfer anahtari archive icinde degildir/);
assert.match(readme, /Eski makineyi.*silme/);

const windowsDir = path.join(root, "deployment", "windows");
const powershellFiles = [
  "export-analytics-secret.ps1",
  "install-server.ps1",
  "protect-sensitive-file.ps1",
  "runtime-backup.ps1",
  "runtime-caddy.ps1",
  "runtime-common.ps1",
  "runtime-viewer.ps1"
].map((name) => path.join(windowsDir, name));
const powershellSources = await Promise.all(
  powershellFiles.map((file) => readFile(file, "utf8"))
);
assert.ok(powershellSources.every((source) => source.length > 100));

const installer = await readFile(
  path.join(windowsDir, "install-server.ps1"),
  "utf8"
);
assert.match(installer, /windows-dpapi-local-machine/);
assert.match(installer, /New-ScheduledTaskTrigger -AtStartup/);
assert.match(installer, /-UserId "SYSTEM"/);
assert.doesNotMatch(installer, /Remove-Item.+splat_viewer.+Recurse/);

secret.fill(0);
restored.fill(0);
Buffer.from(protectedSecret.keyRecord.keyBase64, "base64").fill(0);

console.log(
  "Windows migration checks passed: encryption, paths, scripts, service tasks."
);
