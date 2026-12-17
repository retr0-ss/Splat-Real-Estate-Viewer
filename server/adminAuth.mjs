// Admin parolasi, guvenli oturum, CSRF ve basarisiz giris sinirlarini yonetir.

import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { atomicWriteFile } from "./dataSafety.mjs";

const scrypt = promisify(scryptCallback);
const passwordRecordVersion = 1;
const keyLength = 64;
const scryptOptions = Object.freeze({
  N: 16_384,
  r: 8,
  p: 1,
  maxmem: 64 * 1024 * 1024
});
const secureCookieName = "__Host-splat_admin_session";
const localCookieName = "splat_admin_session";

export function generateAdminPassword() {
  return randomBytes(18).toString("base64url");
}

// Duz parola saklanmaz; rastgele salt ve scrypt turevi kayda yazilir.
export async function createAdminPasswordRecord(password, now = Date.now()) {
  validateNewPassword(password);
  const salt = randomBytes(16);
  const passwordHash = await derivePassword(password, salt);

  return {
    version: passwordRecordVersion,
    algorithm: "scrypt",
    salt: salt.toString("base64"),
    passwordHash: passwordHash.toString("base64"),
    createdAt: new Date(now).toISOString()
  };
}

export async function writeAdminPasswordRecord(filePath, password, now = Date.now()) {
  const record = await createAdminPasswordRecord(password, now);
  await atomicWriteFile(filePath, `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

export async function readAdminPasswordRecord(filePath) {
  let raw;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      const missingError = new Error("Admin sifresi hazir degil. Once `npm run admin:bootstrap` komutunu calistir.");
      missingError.code = "ADMIN_CREDENTIALS_MISSING";
      throw missingError;
    }
    throw error;
  }

  const record = JSON.parse(raw);
  validatePasswordRecord(record);
  return record;
}

export async function verifyAdminPassword(password, record) {
  if (typeof password !== "string" || !record) return false;

  try {
    const expected = Buffer.from(record.passwordHash, "base64");
    const actual = await derivePassword(password, Buffer.from(record.salt, "base64"));
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export async function loadAdminAuthManager(options) {
  const passwordRecord = await readAdminPasswordRecord(options.credentialsFile);
  const credentialsFingerprint = await fileFingerprint(options.credentialsFile);
  return createAdminAuthManager({ ...options, passwordRecord, credentialsFingerprint });
}

// Oturum, CSRF ve giris denemesi sinirlari ayni bellek-ici yonetici tarafindan uygulanir.
export function createAdminAuthManager({
  passwordRecord,
  credentialsFile = "",
  credentialsFingerprint = "",
  now = () => Date.now(),
  sessionTtlMs = 12 * 60 * 60 * 1000,
  idleTtlMs = 60 * 60 * 1000,
  loginWindowMs = 15 * 60 * 1000,
  loginBlockMs = 15 * 60 * 1000,
  maxLoginFailures = 5,
  maxSessions = 20
}) {
  validatePasswordRecord(passwordRecord);

  let activePasswordRecord = passwordRecord;
  let activeCredentialsFingerprint = credentialsFingerprint;
  let refreshPromise = null;
  const sessions = new Map();
  const loginAttempts = new Map();

  async function refreshCredentials() {
    if (!credentialsFile) return false;
    if (refreshPromise) return refreshPromise;

    refreshPromise = (async () => {
      const nextFingerprint = await fileFingerprint(credentialsFile);
      if (nextFingerprint === activeCredentialsFingerprint) return false;

      activePasswordRecord = await readAdminPasswordRecord(credentialsFile);
      activeCredentialsFingerprint = nextFingerprint;
      sessions.clear();
      loginAttempts.clear();
      return true;
    })();

    try {
      return await refreshPromise;
    } finally {
      refreshPromise = null;
    }
  }

  async function login(password, clientIp = "unknown") {
    await refreshCredentials();
    const timestamp = now();
    cleanup(timestamp);
    const attemptKey = normalizeAttemptKey(clientIp);
    const attempts = currentAttempts(attemptKey, timestamp);

    if (attempts.blockedUntil > timestamp) {
      return blockedLogin(attempts.blockedUntil, timestamp);
    }

    if (!await verifyAdminPassword(password, activePasswordRecord)) {
      attempts.failures.push(timestamp);
      if (attempts.failures.length >= maxLoginFailures) {
        attempts.blockedUntil = timestamp + loginBlockMs;
      }
      loginAttempts.set(attemptKey, attempts);
      return attempts.blockedUntil > timestamp
        ? blockedLogin(attempts.blockedUntil, timestamp)
        : { ok: false, status: 401, code: "invalid_credentials" };
    }

    loginAttempts.delete(attemptKey);
    const token = randomBytes(32).toString("base64url");
    const csrfToken = randomBytes(32).toString("base64url");
    const tokenHash = digest(token);
    const session = {
      csrfToken,
      createdAt: timestamp,
      lastSeenAt: timestamp,
      expiresAt: timestamp + sessionTtlMs
    };

    sessions.set(tokenHash, session);
    while (sessions.size > maxSessions) {
      sessions.delete(sessions.keys().next().value);
    }

    return {
      ok: true,
      token,
      csrfToken,
      expiresAt: new Date(session.expiresAt).toISOString()
    };
  }

  async function authenticate(cookieHeader) {
    await refreshCredentials();
    const timestamp = now();
    cleanup(timestamp);
    const token = readSessionToken(cookieHeader);
    if (!token) return null;

    const tokenHash = digest(token);
    const session = sessions.get(tokenHash);
    if (!session || isExpired(session, timestamp)) {
      if (session) sessions.delete(tokenHash);
      return null;
    }

    session.lastSeenAt = timestamp;
    return {
      csrfToken: session.csrfToken,
      expiresAt: new Date(session.expiresAt).toISOString()
    };
  }

  async function logout(cookieHeader) {
    await refreshCredentials();
    const token = readSessionToken(cookieHeader);
    if (token) sessions.delete(digest(token));
  }

  function verifyCsrf(session, csrfToken) {
    return Boolean(session) && fixedTimeTextEqual(session.csrfToken, csrfToken);
  }

  function currentAttempts(key, timestamp) {
    const attempts = loginAttempts.get(key) || { failures: [], blockedUntil: 0 };
    attempts.failures = attempts.failures.filter((failureAt) => timestamp - failureAt <= loginWindowMs);
    if (attempts.blockedUntil <= timestamp && attempts.failures.length < maxLoginFailures) {
      attempts.blockedUntil = 0;
    }
    return attempts;
  }

  function cleanup(timestamp) {
    for (const [tokenHash, session] of sessions) {
      if (isExpired(session, timestamp)) sessions.delete(tokenHash);
    }
    for (const [key, attempts] of loginAttempts) {
      const current = currentAttempts(key, timestamp);
      if (!current.failures.length && current.blockedUntil <= timestamp) loginAttempts.delete(key);
      else loginAttempts.set(key, current);
    }
  }

  function isExpired(session, timestamp) {
    return timestamp >= session.expiresAt || timestamp - session.lastSeenAt >= idleTtlMs;
  }

  return {
    authenticate,
    login,
    logout,
    refreshCredentials,
    verifyCsrf
  };
}

export function adminSessionCookie(token, { secure = false, maxAgeSeconds = 12 * 60 * 60 } = {}) {
  const name = secure ? secureCookieName : localCookieName;
  const secureAttribute = secure ? "; Secure" : "";
  return `${name}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secureAttribute}`;
}

export function clearAdminSessionCookies() {
  const expires = "Expires=Thu, 01 Jan 1970 00:00:00 GMT";
  return [
    `${localCookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; ${expires}`,
    `${secureCookieName}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0; ${expires}`
  ];
}

function validateNewPassword(password) {
  const bytes = typeof password === "string" ? Buffer.byteLength(password, "utf8") : 0;
  if (bytes < 12 || bytes > 256) {
    throw new Error("Admin sifresi 12-256 bayt uzunlugunda olmali.");
  }
}

function validatePasswordRecord(record) {
  const salt = Buffer.from(String(record?.salt || ""), "base64");
  const passwordHash = Buffer.from(String(record?.passwordHash || ""), "base64");
  if (
    record?.version !== passwordRecordVersion ||
    record?.algorithm !== "scrypt" ||
    salt.length < 16 ||
    passwordHash.length !== keyLength ||
    !Number.isFinite(Date.parse(record.createdAt))
  ) {
    throw new Error("Admin sifre kaydi gecersiz.");
  }
}

function derivePassword(password, salt) {
  return scrypt(password, salt, keyLength, scryptOptions);
}

function readSessionToken(cookieHeader) {
  for (const part of String(cookieHeader || "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 1) continue;
    const name = part.slice(0, separator).trim();
    if (name !== secureCookieName && name !== localCookieName) continue;
    return safeDecode(part.slice(separator + 1).trim());
  }
  return "";
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return "";
  }
}

// Kimlik degerleri zamanlama farki sizdirmamak icin sabit sureli karsilastirilir.
function fixedTimeTextEqual(left, right) {
  const leftHash = Buffer.from(digest(String(left || "")), "hex");
  const rightHash = Buffer.from(digest(String(right || "")), "hex");
  return timingSafeEqual(leftHash, rightHash);
}

function blockedLogin(blockedUntil, timestamp) {
  return {
    ok: false,
    status: 429,
    code: "login_rate_limited",
    retryAfterSeconds: Math.max(1, Math.ceil((blockedUntil - timestamp) / 1000))
  };
}

function normalizeAttemptKey(clientIp) {
  return digest(String(clientIp || "unknown"));
}

function digest(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

async function fileFingerprint(filePath) {
  const fileStat = await stat(filePath);
  return `${fileStat.mtimeMs}:${fileStat.size}`;
}