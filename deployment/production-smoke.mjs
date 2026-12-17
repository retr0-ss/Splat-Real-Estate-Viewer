// Yayindaki HTTPS servisinin health, ready, admin ve viewer rotalarini uctan uca sinar.

import path from "node:path";
import { fileURLToPath } from "node:url";

const defaultTimeoutMs = 10_000;

export async function runProductionSmoke({
  origin,
  fetchImpl = globalThis.fetch,
  timeoutMs = defaultTimeoutMs
} = {}) {
  if (typeof fetchImpl !== "function") throw new Error("Fetch uygulamasi bulunamadi.");
  const publicOrigin = parseSmokeOrigin(origin);
  const results = [];

  const redirectResponse = await request(fetchImpl, toHttpUrl(publicOrigin, "/api/ready"), {
    timeoutMs,
    redirect: "manual"
  });
  if (![301, 302, 307, 308].includes(redirectResponse.status)) {
    throw new Error(`HTTP -> HTTPS yonlendirmesi bekleniyordu; durum ${redirectResponse.status}.`);
  }
  const redirectLocation = redirectResponse.headers.get("location") || "";
  const expectedRedirect = new URL("/api/ready", publicOrigin).toString();
  if (new URL(redirectLocation, publicOrigin).toString() !== expectedRedirect) {
    throw new Error("HTTP -> HTTPS yonlendirme hedefi public origin ile eslesmiyor.");
  }
  results.push({ path: "http:/api/ready", status: redirectResponse.status });

  const health = await requestJson(fetchImpl, new URL("/api/health", publicOrigin), timeoutMs);
  if (!health.body?.ok || health.body?.dataBackend !== "postgres") {
    throw new Error("Public /api/health PostgreSQL modunda saglikli degil.");
  }
  validateSecurityHeaders(health.response);
  results.push({ path: "/api/health", status: health.response.status });

  const readiness = await requestJson(fetchImpl, new URL("/api/ready", publicOrigin), timeoutMs);
  if (!readiness.body?.ok || readiness.body?.dataBackend !== "postgres") {
    throw new Error("Public /api/ready trafik icin hazir degil.");
  }
  validateSecurityHeaders(readiness.response);
  results.push({ path: "/api/ready", status: readiness.response.status });

  const admin = await request(fetchImpl, new URL("/admin", publicOrigin), { timeoutMs });
  expectStatus(admin, 200, "/admin");
  if (!String(admin.headers.get("content-type") || "").toLowerCase().includes("text/html")) {
    throw new Error("/admin HTML yaniti vermedi.");
  }
  validateSecurityHeaders(admin);
  results.push({ path: "/admin", status: admin.status });

  const favicon = await request(fetchImpl, new URL("/favicon.ico", publicOrigin), { timeoutMs });
  expectStatus(favicon, 200, "/favicon.ico");
  validateSecurityHeaders(favicon);
  results.push({ path: "/favicon.ico", status: favicon.status });

  return {
    ok: true,
    origin: publicOrigin.origin,
    results
  };
}

export function formatSmokeSummary(result) {
  return [
    "Production HTTPS smoke basarili.",
    `Origin: ${result.origin}`,
    ...result.results.map((item) => `${item.path}: ${item.status}`)
  ].join("\n");
}

function parseSmokeOrigin(value) {
  let parsed;
  try {
    parsed = new URL(String(value || ""));
  } catch {
    throw new Error("Smoke origin gecerli bir HTTPS URL olmali.");
  }
  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.port ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error("Smoke origin yalnizca https://domain biciminde olmali.");
  }
  return parsed;
}

function toHttpUrl(publicOrigin, pathname) {
  const url = new URL(pathname, publicOrigin);
  url.protocol = "http:";
  return url;
}

async function requestJson(fetchImpl, url, timeoutMs) {
  const response = await request(fetchImpl, url, { timeoutMs });
  expectStatus(response, 200, url.pathname);
  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error(`${url.pathname} gecerli JSON vermedi.`);
  }
  return { response, body };
}

async function request(fetchImpl, url, { timeoutMs, redirect = "follow" }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), normalizeTimeout(timeoutMs));
  try {
    return await fetchImpl(url, {
      method: "GET",
      redirect,
      signal: controller.signal,
      headers: {
        accept: "application/json, text/html;q=0.9, */*;q=0.8",
        "user-agent": "SplatViewerProductionSmoke/1"
      }
    });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`${url} ${normalizeTimeout(timeoutMs)} ms icinde yanit vermedi.`);
    }
    throw new Error(`${url} istegi basarisiz: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }
}

function normalizeTimeout(value) {
  const timeout = Number(value);
  if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 120_000) {
    throw new Error("Smoke timeout 1000-120000 ms arasi tam sayi olmali.");
  }
  return timeout;
}

function expectStatus(response, expected, label) {
  if (response.status !== expected) {
    throw new Error(`${label} durum ${expected} yerine ${response.status} dondu.`);
  }
}

function validateSecurityHeaders(response) {
  const hsts = String(response.headers.get("strict-transport-security") || "");
  const maxAge = Number(hsts.match(/(?:^|;)\s*max-age=(\d+)/i)?.[1] || 0);
  if (maxAge < 31_536_000) {
    throw new Error("Public yanitta en az bir yillik HSTS bulunmuyor.");
  }
  if (String(response.headers.get("x-content-type-options") || "").toLowerCase() !== "nosniff") {
    throw new Error("Public yanitta X-Content-Type-Options nosniff bulunmuyor.");
  }
  if (
    String(response.headers.get("referrer-policy") || "").toLowerCase() !==
    "strict-origin-when-cross-origin"
  ) {
    throw new Error("Public yanitta beklenen Referrer-Policy bulunmuyor.");
  }
  if (response.headers.get("server")) {
    throw new Error("Public yanit Server header'i sizdiriyor.");
  }
}

function readArgument(args, name) {
  const index = args.indexOf(name);
  if (index < 0) return "";
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} icin deger zorunludur.`);
  return value;
}

async function runCli() {
  const args = process.argv.slice(2);
  const origin = readArgument(args, "--origin");
  if (!origin) throw new Error("--origin https://domain degeri zorunludur.");
  const timeoutValue = readArgument(args, "--timeout-ms");
  const result = await runProductionSmoke({
    origin,
    timeoutMs: timeoutValue ? Number(timeoutValue) : defaultTimeoutMs
  });
  console.log(formatSmokeSummary(result));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().catch((error) => {
    console.error(`Production smoke basarisiz: ${error.message}`);
    process.exitCode = 1;
  });
}
