// Production ortam degiskenleri ve altyapi kosullarini servis baslamadan once kontrol eder.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parsePublicOrigin,
  parseTrustedProxyAddresses,
  validateRuntimeSecurityConfig
} from "../server/runtimeConfig.mjs";

const deploymentDir = path.dirname(fileURLToPath(import.meta.url));
const defaultCaddyfile = path.join(deploymentDir, "Caddyfile");

export async function loadEnvironmentFile(filePath) {
  const content = await readFile(filePath, "utf8");
  const environment = {};

  for (const [index, sourceLine] of content.split(/\r?\n/).entries()) {
    const line = sourceLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Z][A-Z0-9_]*)=(.*)$/);
    if (!match) throw new Error(`${filePath}:${index + 1} gecerli KEY=value formunda degil.`);
    environment[match[1]] = unquote(match[2].trim());
  }
  return environment;
}

export async function runProductionPreflight({
  environment = process.env,
  caddyfilePath = defaultCaddyfile
} = {}) {
  if (String(environment.NODE_ENV || "").trim().toLowerCase() !== "production") {
    throw new Error("Preflight icin NODE_ENV=production zorunludur.");
  }

  const publicOrigin = parsePublicOrigin(environment.PUBLIC_ORIGIN);
  const trustedProxyAddresses = parseTrustedProxyAddresses(environment.TRUST_PROXY);
  const runtime = validateRuntimeSecurityConfig({
    environment,
    productionMode: true,
    publicOrigin,
    trustedProxyAddresses
  });
  const caddy = validateCaddyEnvironment(environment, publicOrigin);
  validateRuntimePort(environment);
  validateCaddyfile(await readFile(caddyfilePath, "utf8"));

  return {
    ok: true,
    origin: runtime.publicOrigin,
    nodeHost: runtime.host,
    nodePort: Number(environment.PORT || 4173),
    dataBackend: runtime.dataBackend,
    databaseHost: runtime.database.host,
    databaseName: runtime.database.database,
    databaseSsl: runtime.database.sslMode,
    domain: caddy.domain,
    retention: runtime.retention
  };
}

export function formatPreflightSummary(result) {
  return [
    "Production preflight basarili.",
    `Origin: ${result.origin}`,
    `Node: ${result.nodeHost}:${result.nodePort}`,
    `Data backend: ${result.dataBackend}`,
    `PostgreSQL: ${result.databaseHost}/${result.databaseName} (SSL: ${result.databaseSsl})`,
    `Caddy domain: ${result.domain}`,
    `Retention: clean ${result.retention.ANALYTICS_CLEAN_RETENTION_DAYS}d, suspicious ${result.retention.ANALYTICS_SUSPICIOUS_RETENTION_DAYS}d, audit ${result.retention.ANALYTICS_AUDIT_RETENTION_DAYS}d`
  ].join("\n");
}

function validateCaddyEnvironment(environment, publicOrigin) {
  const domain = String(environment.SPLAT_DOMAIN || "").trim().toLowerCase();
  if (
    !domain ||
    domain.includes("://") ||
    domain.includes("/") ||
    domain.includes(":") ||
    !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) ||
    /(?:^|\.)example\.(?:com|net|org)$/.test(domain)
  ) {
    throw new Error("SPLAT_DOMAIN gercek public alan adi olmali; scheme, path ve placeholder kullanilamaz.");
  }
  if (publicOrigin.hostname.toLowerCase() !== domain) {
    throw new Error("SPLAT_DOMAIN ile PUBLIC_ORIGIN hostname ayni olmali.");
  }

  const email = String(environment.ACME_EMAIL || "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || /@example\.(?:com|net|org)$/i.test(email)) {
    throw new Error("ACME_EMAIL gercek ve gecerli bir operasyon adresi olmali.");
  }
  return { domain, email };
}

function validateRuntimePort(environment) {
  const port = Number(environment.PORT || 4173);
  if (!Number.isInteger(port) || port !== 4173) {
    throw new Error("Mevcut Caddyfile ile production PORT=4173 olmali.");
  }
}

function validateCaddyfile(content) {
  const requirements = [
    ["domain degiskeni", /\{\$SPLAT_DOMAIN\}/],
    ["ACME e-posta degiskeni", /email\s+\{\$ACME_EMAIL\}/],
    ["localhost reverse proxy", /reverse_proxy\s+127\.0\.0\.1:4173/],
    ["readiness health check", /health_uri\s+\/api\/ready/],
    ["HSTS header", /Strict-Transport-Security/],
    ["access log rotation", /roll_size\s+25MiB/]
  ];
  const missing = requirements.filter(([, pattern]) => !pattern.test(content)).map(([label]) => label);
  if (missing.length) throw new Error(`Caddyfile production gereksinimleri eksik: ${missing.join(", ")}.`);
}

function unquote(value) {
  if (value.length < 2) return value;
  const quote = value[0];
  if (!["\"", "'"].includes(quote) || value.at(-1) !== quote) return value;
  const inner = value.slice(1, -1);
  return quote === "\"" ? inner.replace(/\\n/g, "\n").replace(/\\\"/g, "\"").replace(/\\\\/g, "\\") : inner;
}

async function runCli() {
  const args = process.argv.slice(2);
  const envIndex = args.indexOf("--env");
  const caddyIndex = args.indexOf("--caddyfile");
  const environment = {
    ...process.env,
    ...(envIndex >= 0 ? await loadEnvironmentFile(resolveArgument(args, envIndex, "--env")) : {})
  };
  const result = await runProductionPreflight({
    environment,
    caddyfilePath: caddyIndex >= 0
      ? resolveArgument(args, caddyIndex, "--caddyfile")
      : defaultCaddyfile
  });
  console.log(formatPreflightSummary(result));
}

function resolveArgument(args, index, name) {
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} icin dosya yolu zorunludur.`);
  return path.resolve(value);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().catch((error) => {
    console.error(`Production preflight basarisiz: ${error.message}`);
    process.exitCode = 1;
  });
}
