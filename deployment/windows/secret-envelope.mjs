// Transfer secretlarini AES-GCM ile sifreleyip dogrulanmis zarf formatinda tasir.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes
} from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const algorithm = "aes-256-gcm";
const aadPrefix = "splat-viewer-windows-migration:";

export function createSecretEnvelope(secret, migrationId, key = randomBytes(32)) {
  const value = Buffer.from(secret);
  validateMigrationId(migrationId);
  if (value.length < 32) throw new Error("Secret en az 32 bayt olmali.");
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error("Transfer anahtari 32 bayt olmali.");
  }

  const iv = randomBytes(12);
  const cipher = createCipheriv(algorithm, key, iv);
  cipher.setAAD(Buffer.from(`${aadPrefix}${migrationId}`, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(value), cipher.final()]);
  const envelope = {
    schemaVersion: 1,
    migrationId,
    algorithm,
    ivBase64: iv.toString("base64"),
    tagBase64: cipher.getAuthTag().toString("base64"),
    ciphertextBase64: ciphertext.toString("base64"),
    fingerprint: fingerprint(value)
  };
  return {
    envelope,
    keyRecord: {
      schemaVersion: 1,
      migrationId,
      algorithm,
      keyBase64: key.toString("base64")
    }
  };
}

export function decryptSecretEnvelope(envelope, keyRecord) {
  validateEnvelope(envelope, keyRecord);
  const key = decodeBase64(keyRecord.keyBase64, 32, "Transfer anahtari");
  const iv = decodeBase64(envelope.ivBase64, 12, "Secret IV");
  const tag = decodeBase64(envelope.tagBase64, 16, "Secret etiketi");
  const ciphertext = decodeBase64(
    envelope.ciphertextBase64,
    null,
    "Secret ciphertext"
  );

  const decipher = createDecipheriv(algorithm, key, iv);
  decipher.setAAD(Buffer.from(`${aadPrefix}${envelope.migrationId}`, "utf8"));
  decipher.setAuthTag(tag);
  const secret = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final()
  ]);
  if (secret.length < 32 || fingerprint(secret) !== envelope.fingerprint) {
    secret.fill(0);
    throw new Error("Secret butunluk kontrolu basarisiz.");
  }
  return secret;
}

function validateEnvelope(envelope, keyRecord) {
  validateMigrationId(envelope?.migrationId);
  if (
    envelope.schemaVersion !== 1 ||
    keyRecord?.schemaVersion !== 1 ||
    envelope.algorithm !== algorithm ||
    keyRecord.algorithm !== algorithm ||
    envelope.migrationId !== keyRecord.migrationId ||
    !/^[a-f0-9]{16}$/.test(String(envelope.fingerprint || ""))
  ) {
    throw new Error("Secret zarfi veya transfer anahtari gecersiz.");
  }
}

function validateMigrationId(value) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,179}$/.test(String(value || ""))) {
    throw new Error("Migration kimligi gecersiz.");
  }
}

function decodeBase64(value, expectedLength, label) {
  const normalized = String(value || "");
  if (!normalized || !/^[a-zA-Z0-9+/]+={0,2}$/.test(normalized)) {
    throw new Error(`${label} base64 olmali.`);
  }
  const decoded = Buffer.from(normalized, "base64");
  if (expectedLength !== null && decoded.length !== expectedLength) {
    throw new Error(`${label} uzunlugu gecersiz.`);
  }
  return decoded;
}

function fingerprint(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

async function runCli() {
  const [command, ...args] = process.argv.slice(2);
  if (command !== "decrypt") {
    throw new Error(
      "Kullanim: decrypt --envelope <json> --key <json>"
    );
  }
  const envelopePath = readArgument(args, "--envelope");
  const keyPath = readArgument(args, "--key");
  const envelope = JSON.parse(await readFile(envelopePath, "utf8"));
  const keyRecord = JSON.parse(await readFile(keyPath, "utf8"));
  const secret = decryptSecretEnvelope(envelope, keyRecord);
  try {
    process.stdout.write(JSON.stringify({
      schemaVersion: 1,
      migrationId: envelope.migrationId,
      fingerprint: envelope.fingerprint,
      secretBase64: secret.toString("base64")
    }));
  } finally {
    secret.fill(0);
  }
}

function readArgument(args, name) {
  const index = args.indexOf(name);
  const value = index >= 0 ? args[index + 1] : "";
  if (!value || value.startsWith("--")) {
    throw new Error(`${name} zorunludur.`);
  }
  return path.resolve(value);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  runCli().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
