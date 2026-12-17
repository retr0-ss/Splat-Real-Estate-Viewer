// Local ve production ortam degiskenlerini guvenlik kosullariyla dogrular.

import { isIP } from "node:net";

const loopbackHosts = new Set(["127.0.0.1", "::1", "localhost"]);
const retentionDefaults = Object.freeze({
  ANALYTICS_CLEAN_RETENTION_DAYS: 730,
  ANALYTICS_SUSPICIOUS_RETENTION_DAYS: 90,
  ANALYTICS_AUDIT_RETENTION_DAYS: 180
});
const acceptedDatabaseSslModes = new Set(["disable", "false", "0", "require", "verify-full", "true", "1"]);

export function parsePublicOrigin(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("PUBLIC_ORIGIN gecerli bir http/https adresi olmali.");
  }

  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error("PUBLIC_ORIGIN yalnizca origin icermeli; path, query veya kimlik bilgisi kullanilamaz.");
  }
  return parsed;
}

export function parseTrustedProxyAddresses(value) {
  const addresses = new Set();
  for (const token of String(value || "").split(",").map((item) => item.trim()).filter(Boolean)) {
    if (token.toLowerCase() === "loopback") {
      addresses.add("127.0.0.1");
      addresses.add("::1");
      continue;
    }

    const address = normalizeIpAddress(token);
    if (!isIP(address)) throw new Error(`TRUST_PROXY gecersiz IP iceriyor: ${token}`);
    addresses.add(address);
  }
  return addresses;
}

export function normalizeIpAddress(value) {
  let address = String(value || "").trim().toLowerCase();
  if (address.startsWith("[") && address.endsWith("]")) address = address.slice(1, -1);
  const zoneIndex = address.indexOf("%");
  if (zoneIndex >= 0) address = address.slice(0, zoneIndex);
  if (address.startsWith("::ffff:") && isIP(address.slice(7)) === 4) address = address.slice(7);
  return address;
}

export function validateRuntimeSecurityConfig({
  environment = process.env,
  productionMode = String(environment.NODE_ENV || "").trim().toLowerCase() === "production",
  publicOrigin = parsePublicOrigin(environment.PUBLIC_ORIGIN),
  trustedProxyAddresses = parseTrustedProxyAddresses(environment.TRUST_PROXY),
  host = String(environment.HOST || "127.0.0.1").trim() || "127.0.0.1",
  dataBackend = String(environment.DATA_BACKEND || "file").trim().toLowerCase()
} = {}) {
  if (!productionMode) return { productionMode: false };

  if (!publicOrigin || publicOrigin.protocol !== "https:") {
    throw new Error("Production modunda HTTPS PUBLIC_ORIGIN zorunludur.");
  }
  if (!trustedProxyAddresses.size) {
    throw new Error("Production modunda TRUST_PROXY zorunludur.");
  }
  if (!loopbackHosts.has(host.toLowerCase()) && environment.ALLOW_NON_LOOPBACK_APP !== "1") {
    throw new Error("Production modunda Node localhost'a baglanmali. Gerekliyse ALLOW_NON_LOOPBACK_APP=1 ile bilincli olarak ac.");
  }
  if (dataBackend !== "postgres") {
    throw new Error("Production modunda DATA_BACKEND=postgres zorunludur.");
  }

  const database = parseProductionDatabase(environment);
  const analyticsHashSecret = String(environment.ANALYTICS_HASH_SECRET || "");
  if (!isStrongSecret(analyticsHashSecret)) {
    throw new Error("Production modunda ANALYTICS_HASH_SECRET en az 32 baytlik, benzersiz bir secret olmali.");
  }

  const retention = validateRetentionEnvironment(environment);
  return {
    productionMode: true,
    publicOrigin: publicOrigin.origin,
    host,
    dataBackend,
    database,
    retention
  };
}

export function validateRetentionEnvironment(environment = process.env) {
  return Object.fromEntries(
    Object.entries(retentionDefaults).map(([name, fallback]) => {
      const raw = String(environment[name] ?? "").trim();
      if (!raw) return [name, fallback];
      if (!/^\d+$/.test(raw)) {
        throw new Error(`${name} 7 ile 3650 arasinda tam sayi olmali.`);
      }
      const days = Number(raw);
      if (days < 7 || days > 3650) {
        throw new Error(`${name} 7 ile 3650 arasinda olmali.`);
      }
      return [name, days];
    })
  );
}

function parseProductionDatabase(environment) {
  const raw = String(environment.DATABASE_URL || "").trim();
  if (!raw) throw new Error("Production modunda DATABASE_URL zorunludur.");

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("DATABASE_URL gecerli bir PostgreSQL adresi olmali.");
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    throw new Error("DATABASE_URL postgres:// veya postgresql:// protokolu kullanmali.");
  }
  if (!parsed.username || !parsed.password || !parsed.hostname || parsed.pathname.length <= 1) {
    throw new Error("DATABASE_URL kullanici, parola, sunucu ve veritabani adini icermeli.");
  }
  const password = decodeUrlPart(parsed.password, "DATABASE_URL parolasi");
  if (Buffer.byteLength(password, "utf8") < 16 || isPlaceholder(password)) {
    throw new Error("Production PostgreSQL parolasi en az 16 baytlik ve placeholder olmayan bir deger olmali.");
  }

  const databaseHost = parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
    ? parsed.hostname.slice(1, -1).toLowerCase()
    : parsed.hostname.toLowerCase();
  const sslMode = String(environment.DATABASE_SSL || "").trim().toLowerCase() || "disable";
  if (sslMode === "no-verify") {
    throw new Error("Production modunda DATABASE_SSL=no-verify kullanilamaz.");
  }
  if (!acceptedDatabaseSslModes.has(sslMode)) {
    throw new Error("DATABASE_SSL disable, require veya verify-full degerlerinden biri olmali.");
  }
  if (!loopbackHosts.has(databaseHost) && ["disable", "false", "0"].includes(sslMode)) {
    throw new Error("Uzak production PostgreSQL baglantisinda DATABASE_SSL=require veya verify-full zorunludur.");
  }

  return {
    host: databaseHost,
    database: decodeUrlPart(parsed.pathname.slice(1), "DATABASE_URL veritabani adi"),
    sslMode
  };
}

function isStrongSecret(value) {
  const trimmed = String(value || "").trim();
  return Buffer.byteLength(trimmed, "utf8") >= 32 && !isPlaceholder(trimmed);
}

function isPlaceholder(value) {
  return /(change[-_ ]?me|replace(?:[-_ ]?with|[-_ ]?me)?|example|your[-_ ]?secret|<[^>]+>)/i.test(value);
}

function decodeUrlPart(value, label) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Error(`${label} gecerli URL encoding kullanmali.`);
  }
}
