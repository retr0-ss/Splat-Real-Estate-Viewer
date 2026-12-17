// IP ve user-agent verilerini kalici kimlik uretmeden ozetleyen gizlilik katmanini saglar.

import { createHash, createHmac, randomBytes } from "node:crypto";

const deviceTypes = new Set(["desktop", "mobile", "tablet", "other"]);
const browsers = new Set(["edge", "opera", "samsung", "firefox", "chrome", "safari", "other"]);
const operatingSystems = new Set(["windows", "android", "ios", "macos", "linux", "other"]);

export function createIpHasher(secret = "") {
  const key = secret
    ? createHash("sha256").update(String(secret)).digest()
    : randomBytes(32);

  return (ip, now = Date.now()) => {
    const date = new Date(now);
    const day = Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : "unknown";
    const digest = createHmac("sha256", key)
      .update(`${day}\0${String(ip || "unknown")}`)
      .digest("hex")
      .slice(0, 32);
    return `ip_v2_${digest}`;
  };
}

export function createClientProfile(userAgent, viewport) {
  return {
    deviceType: classifyDeviceType(userAgent, viewport),
    browser: classifyBrowser(userAgent),
    operatingSystem: classifyOperatingSystem(userAgent)
  };
}

export function normalizeClientProfile(value, fallback = null) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const profile = {
    deviceType: deviceTypes.has(source.deviceType) ? source.deviceType : fallback?.deviceType,
    browser: browsers.has(source.browser) ? source.browser : fallback?.browser,
    operatingSystem: operatingSystems.has(source.operatingSystem)
      ? source.operatingSystem
      : fallback?.operatingSystem
  };
  return {
    deviceType: deviceTypes.has(profile.deviceType) ? profile.deviceType : "other",
    browser: browsers.has(profile.browser) ? profile.browser : "other",
    operatingSystem: operatingSystems.has(profile.operatingSystem) ? profile.operatingSystem : "other"
  };
}

export function sanitizeStoredAnalyticsEvent(event) {
  const clean = { ...event };
  if (clean.type === "view_start") {
    const fallback = createClientProfile(clean.userAgent, clean.payload?.viewport);
    clean.clientProfile = normalizeClientProfile(clean.clientProfile, fallback);
  }
  delete clean.userAgent;
  return clean;
}

export function analyticsEventNeedsPrivacyMigration(event) {
  return Boolean(
    event &&
    typeof event === "object" &&
    Object.prototype.hasOwnProperty.call(event, "userAgent")
  );
}

function classifyDeviceType(userAgent, viewport) {
  const value = String(userAgent || "").toLowerCase();
  if (/ipad|tablet|kindle|silk|playbook|android(?!.*mobile)/.test(value)) return "tablet";
  if (/mobi|iphone|ipod|android/.test(value)) return "mobile";
  if (!value && Number(viewport?.width) > 0 && Number(viewport.width) < 768) return "mobile";
  return value || Number(viewport?.width) ? "desktop" : "other";
}

function classifyBrowser(userAgent) {
  const value = String(userAgent || "").toLowerCase();
  if (/edg\//.test(value)) return "edge";
  if (/opr\/|opera/.test(value)) return "opera";
  if (/samsungbrowser\//.test(value)) return "samsung";
  if (/firefox\/|fxios\//.test(value)) return "firefox";
  if (/chrome\/|crios\//.test(value)) return "chrome";
  if (/safari\//.test(value) && /version\//.test(value)) return "safari";
  return "other";
}

function classifyOperatingSystem(userAgent) {
  const value = String(userAgent || "").toLowerCase();
  if (/iphone|ipad|ipod/.test(value)) return "ios";
  if (/android/.test(value)) return "android";
  if (/windows/.test(value)) return "windows";
  if (/macintosh|mac os x/.test(value)) return "macos";
  if (/linux/.test(value)) return "linux";
  return "other";
}
