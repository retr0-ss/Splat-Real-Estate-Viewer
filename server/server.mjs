// HTTP API, statik viewer, admin islemleri, analiz ve erisim denetimini bir araya getirir.

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";

import { readFile, writeFile, mkdir, unlink, stat } from "node:fs/promises";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { fileURLToPath } from "node:url";
import { createAdminExport } from "./adminExport.mjs";
import { createAnalyticsRetentionPolicy } from "./analyticsRetention.mjs";
import {
  createClientProfile,
  createIpHasher,
  normalizeClientProfile
} from "./analyticsPrivacy.mjs";
import {
  adminSessionCookie,
  clearAdminSessionCookies,
  loadAdminAuthManager
} from "./adminAuth.mjs";
import { atomicWriteFile, createBackupManager } from "./dataSafety.mjs";
import { createDataStore } from "./dataStore.mjs";
import { createGracefulShutdown, registerShutdownSignals } from "./gracefulShutdown.mjs";
import {
  normalizeIpAddress,
  parsePublicOrigin,
  parseTrustedProxyAddresses,
  validateRuntimeSecurityConfig
} from "./runtimeConfig.mjs";
import { createSplatOptimizer } from "./splatOptimization.mjs";
import { createTrafficGuard, trafficSuspiciousScore } from "./trafficGuard.mjs";
import { createSpatialHeatmapReport, normalizeSpatialDwellPayload } from "./spatialHeatmap.mjs";
import {
  applyViewerExperimentBaseline,
  createExperimentSummary,
  createSalesMetrics,
  needsViewerExperimentBaseline,
  normalizeStoredSalesPipeline,
  parseSalesPipelineInput
} from "./experiment.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const appDir = path.join(rootDir, "app");
const dataDir = path.join(rootDir, "data");
const storageDir = path.join(rootDir, "storage");
const downloadsDir = path.join(rootDir, "downloads");
const splatUploadsDir = path.join(downloadsDir, "splats");
const logoUploadsDir = path.join(downloadsDir, "logos");
const eventsFile = path.join(storageDir, "events.jsonl");
const accessFile = path.join(storageDir, "access.json");
const viewersFile = path.join(dataDir, "viewers.json");
const backupsDir = path.join(storageDir, "backups");
const adminCredentialsFile = path.resolve(process.env.ADMIN_CREDENTIALS_FILE || path.join(storageDir, "admin-auth.json"));
const databaseSchemaFile = path.join(rootDir, "server", "database-schema.sql");
const dataBackend = String(process.env.DATA_BACKEND || "file").trim().toLowerCase();
const port = Number(process.env.PORT || 4173);
const host = String(process.env.HOST || "127.0.0.1").trim() || "127.0.0.1";
const publicOrigin = parsePublicOrigin(process.env.PUBLIC_ORIGIN);
const trustedProxyAddresses = parseTrustedProxyAddresses(process.env.TRUST_PROXY);
const productionMode = String(process.env.NODE_ENV || "").trim().toLowerCase() === "production";
const maxSplatUploadBytes = 1024 * 1024 * 1024;
const maxLogoUploadBytes = 5 * 1024 * 1024;
const allowedSplatExtensions = new Set([".ply", ".sog"]);
const allowedLogoExtensions = new Set([".png"]);
const maxAnalyticsElapsedMs = 6 * 60 * 60 * 1000;
const minNavigationDwellMs = 250;
const maxNavigationDwellSegmentMs = 30 * 60 * 1000;
const maxRecentDwellViewIds = 20_000;
const maxRecentVisitIds = 2000;
const maxAnalyticsRangeMs = 5 * 366 * 24 * 60 * 60 * 1000;
const maxCachedAnalyticsRanges = 12;
const maxRuntimeBackups = 12;
const analyticsRetentionCacheMs = 60_000;
const analyticsRetentionPolicy = createAnalyticsRetentionPolicy();
const analyticsIpHasher = createIpHasher(process.env.ANALYTICS_HASH_SECRET);
const trafficGuard = createTrafficGuard();
const apiWriteMethods = new Set(["POST", "PATCH", "PUT", "DELETE"]);
const allowedAnalyticsEventTypes = new Set([
  "view_start",
  "viewer_ready",
  "viewer_embed_loaded",
  "viewer_script_load_failed",
  "viewer_script_missing_mount",
  "heartbeat",
  "view_end",
  "hotspot_focus",
  "info_panel_toggle",
  "navigation_step",
  "navigation_point_dwell",
  "spatial_dwell",
  "navigation_mode_change",
  "fullscreen_open",
  "fullscreen_close",
  "share_click",
  "contact_options_toggle",
  "contact_click",
  "visibility_change",
  "navigation_point_capture",
  "viewer_pointer_down",
  "viewer_orbit",
  "viewer_zoom"
]);
const securityHeaders = Object.freeze({
  "content-security-policy": [
    "default-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "frame-src 'self' https:",
    "form-action 'self'"
  ].join("; "),
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-content-type-options": "nosniff"
});

let accessMutationQueue = Promise.resolve();
let eventMutationQueue = Promise.resolve();
let viewerMutationQueue = Promise.resolve();
let restoreInProgress = false;
let retentionStatusCache = null;
const analyticsBucketsCache = new Map();
const analyticsEventHistory = [];
const analyticsRangeCache = new Map();
const compressibleExtensions = new Set([".html", ".css", ".js", ".json", ".svg"]);
const contentTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".ico", "image/x-icon"],
  [".ply", "application/octet-stream"],
  [".sog", "application/octet-stream"]
]);
const splatOptimizer = createSplatOptimizer({
  rootDir,
  enabled: process.env.SPLAT_OPTIMIZE_UPLOADS !== "0",
  gpu: process.env.SPLAT_TRANSFORM_GPU,
  maxWorkers: process.env.SPLAT_TRANSFORM_MAX_WORKERS,
  timeoutMs: process.env.SPLAT_TRANSFORM_TIMEOUT_MS
});

validateRuntimeSecurityConfig({
  environment: process.env,
  productionMode,
  publicOrigin,
  trustedProxyAddresses,
  host,
  dataBackend
});

const backupManager = createBackupManager({
  viewersFile,
  accessFile,
  eventsFile,
  backupsDir,
  maxBackups: maxRuntimeBackups
});

// Sunucu istek kabul etmeden once mutable dizinleri ve bos erisim/event dosyalarini hazirlar.
await ensureStorage();
const dataStore = await createDataStore({
  backend: dataBackend,
  connectionString: process.env.DATABASE_URL,
  applySchema: process.env.DATABASE_AUTO_SCHEMA === "1",
  schemaFile: databaseSchemaFile,
  files: { viewersFile, accessFile, eventsFile },
  poolMax: process.env.DATABASE_POOL_MAX,
  connectionTimeoutMs: process.env.DATABASE_CONNECT_TIMEOUT_MS,
  ssl: databaseSslConfig()
});
await dataStore.initialize();
if (dataBackend === "postgres") {
  const databaseStatus = await dataStore.status();
  if (!databaseStatus.migrationRuns && process.env.DATABASE_ALLOW_UNMIGRATED !== "1") {
    throw new Error("PostgreSQL verileri aktarilmamis. Once `npm run db:migrate` calistir.");
  }
  await dataStore.syncMirrors();
}
await migrateStoredEventPrivacy();
const adminAuth = await loadAdminAuthManager({ credentialsFile: adminCredentialsFile });
await loadAnalyticsCache();
await ensureViewerTokens();
await backupManager.ensureAutomatic();

// Tum HTTP rotalari bu sinirda toplanir; admin rotalari oturum ve CSRF denetiminden sonra calisir.
export const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url || "/", "http://localhost");
    const apiGuard = guardApiMutation(request, url);
    if (apiGuard) {
      return sendJson(response, apiGuard.status, { message: apiGuard.message, code: apiGuard.code });
    }

    if (request.method === "GET" && url.pathname === "/api/admin/auth/status") {
      return handleAdminAuthStatus(request, response);
    }

    if (request.method === "POST" && url.pathname === "/api/admin/auth/login") {
      return handleAdminLogin(request, response);
    }

    if (request.method === "POST" && url.pathname === "/api/admin/auth/logout") {
      const adminGuard = await guardAdminRequest(request);
      if (adminGuard) {
        return sendJson(response, adminGuard.status, { message: adminGuard.message, code: adminGuard.code }, {
          "set-cookie": clearAdminSessionCookies()
        });
      }
      await adminAuth.logout(request.headers.cookie);
      return sendJson(response, 200, { ok: true }, { "set-cookie": clearAdminSessionCookies() });
    }

    if (url.pathname.startsWith("/api/admin/")) {
      const adminGuard = await guardAdminRequest(request);
      if (adminGuard) {
        return sendJson(response, adminGuard.status, { message: adminGuard.message, code: adminGuard.code });
      }
    }

    if (
      restoreInProgress &&
      url.pathname.startsWith("/api/") &&
      !["/api/health", "/api/ready"].includes(url.pathname)
    ) {
      return sendJson(response, 503, { message: "Veri bakimi suruyor; kisa sure sonra tekrar dene." });
    }

    if (request.method === "GET" && url.pathname === "/api/health") {
      return sendJson(response, 200, { ok: true, time: new Date().toISOString(), dataBackend });
    }

    if (request.method === "GET" && url.pathname === "/api/ready") {
      return handleReadiness(response);
    }

    if (request.method === "GET" && url.pathname.startsWith("/api/viewer-settings/")) {
      return handleViewerSettings(request, response, url);
    }

    if (request.method === "GET" && url.pathname.startsWith("/api/viewers/")) {
      return handleViewerConfig(request, response, url);
    }

    if (request.method === "POST" && url.pathname === "/api/events") {
      return handleEvent(request, response);
    }


    if (request.method === "GET" && url.pathname.startsWith("/api/admin/heatmaps/")) {
      return handleAdminSpatialHeatmap(response, url);
    }

    if (request.method === "GET" && url.pathname === "/api/admin/summary") {
      const parsedRange = parseAnalyticsRange(url.searchParams);
      if (!parsedRange.ok) {
        return sendJson(response, 400, { message: parsedRange.message });
      }
      return handleAdminSummary(response, parsedRange.range);
    }

    if (request.method === "GET" && /^\/api\/admin\/export\.(csv|json)$/.test(url.pathname)) {
      const parsedRange = parseAnalyticsRange(url.searchParams);
      if (!parsedRange.ok) return sendJson(response, 400, { message: parsedRange.message });
      return handleAdminExport(response, url.pathname.endsWith(".json") ? "json" : "csv", parsedRange.range);
    }

    if (request.method === "GET" && url.pathname === "/api/admin/database/status") {
      return sendJson(response, 200, await dataStore.status());
    }

    if (request.method === "GET" && url.pathname === "/api/admin/backups") {
      return sendJson(response, 200, await getBackupStatus());
    }

    if (request.method === "POST" && url.pathname === "/api/admin/backups") {
      return handleCreateBackup(response);
    }

    if (request.method === "POST" && url.pathname === "/api/admin/analytics/retention") {
      return handleApplyAnalyticsRetention(response);
    }

    if (request.method === "POST" && /^\/api\/admin\/backups\/[a-zA-Z0-9-]+\/restore$/.test(url.pathname)) {
      return handleRestoreBackup(response, url);
    }

    if (request.method === "POST" && url.pathname.startsWith("/api/admin/source-files/")) {
      return handleUploadSourceFile(request, response, url);
    }

    if (request.method === "POST" && url.pathname === "/api/admin/viewers") {
      return handleCreateViewer(request, response);
    }

    if (request.method === "PATCH" && url.pathname.startsWith("/api/admin/viewers/")) {
      return handleUpdateViewer(request, response, url);
    }

    if (request.method === "POST" && url.pathname.endsWith("/upload-splat")) {
      return handleUploadSplat(request, response, url);
    }

    if (request.method === "POST" && url.pathname.endsWith("/upload-logo")) {
      return handleUploadLogo(request, response, url);
    }

    if (request.method === "POST" && url.pathname.endsWith("/reset-access")) {
      return handleResetViewerAccess(request, response, url);
    }

    if (request.method === "GET" && url.pathname === "/") {
      const viewers = await readViewers();
      const viewer =
        viewers.find((item) => item.active && hasRenderableViewerSource(item)) ||
        viewers.find((item) => item.active) ||
        viewers[0];
      response.writeHead(302, { ...securityHeaders, location: viewer ? createSharePath(viewer) : "/admin" });
      return response.end();
    }

    if (request.method === "GET" && (url.pathname.startsWith("/v/") || url.pathname === "/admin")) {
      return serveFile(request, response, path.join(appDir, "index.html"));
    }

    if (request.method === "GET") {
      return serveStatic(request, response, url);
    }

    return sendJson(response, 405, { message: "Method desteklenmiyor." });
  } catch (error) {
    console.error(error);
    if (response.headersSent) return response.destroy();
    return sendJson(response, 500, { message: "Beklenmeyen sunucu hatasi." });
  }
});

export const shutdownServer = createGracefulShutdown({
  server,
  drain: async () => {
    await Promise.all([accessMutationQueue, eventMutationQueue, viewerMutationQueue]);
    await dataStore.syncMirrors();
  },
  closeResources: () => dataStore.close()
});
registerShutdownSignals({ server, shutdown: shutdownServer });

server.listen(port, host, () => {
  console.log(`Splat viewer server running: http://localhost:${port}`);
  console.log(`Data backend: ${dataBackend}`);
  console.log(`Demo viewer: http://localhost:${port}/v/demo-2plus1`);
  console.log(`Admin: http://localhost:${port}/admin`);
});

async function handleReadiness(response) {
  if (restoreInProgress) {
    return sendJson(response, 503, {
      ok: false,
      time: new Date().toISOString(),
      dataBackend,
      reason: "maintenance"
    });
  }

  try {
    await dataStore.ready();
    return sendJson(response, 200, { ok: true, time: new Date().toISOString(), dataBackend });
  } catch (error) {
    console.error(`Readiness kontrolu basarisiz: ${error.message}`);
    return sendJson(response, 503, {
      ok: false,
      time: new Date().toISOString(),
      dataBackend,
      reason: "data_backend_unavailable"
    });
  }
}

async function handleViewerConfig(request, response, url) {
  const slug = sanitizeSlug(decodeURIComponent(url.pathname.replace("/api/viewers/", "")));
  const viewer = await findViewer(slug);

  if (!viewer) {
    return sendJson(response, 404, { message: "Viewer bulunamadi." });
  }

  const accessState = await getAccessState();
  const viewerToken = getViewerToken(request, url);
  const status = getViewerAccessStatus(viewer, accessState, viewerToken);

  if (!status.allowed) {
    await appendAuditEvent({
      slug,
      type: "access_denied",
      reason: status.reason,
      ipHash: hashIp(getClientIp(request)),
      sessionId: sanitizeSessionId(request.headers["x-session-id"]) || null
    });
    return sendJson(response, status.httpStatus, { message: status.message });
  }

  return sendJson(response, 200, {
    viewer: redactViewerForClient(viewer, viewerToken),
    access: {
      visits: accessState.viewers[slug]?.visits || 0,
      maxVisits: viewer.access?.maxVisits ?? null,
      expiresAt: viewer.access?.expiresAt ?? null
    }
  });
}

async function handleViewerSettings(request, response, url) {
  const slug = sanitizeSlug(decodeURIComponent(url.pathname.replace("/api/viewer-settings/", "")));
  const viewer = await findViewer(slug);

  if (!viewer) {
    return sendJson(response, 404, { message: "Viewer bulunamadi." });
  }

  const accessState = await getAccessState();
  const status = getViewerAccessStatus(viewer, accessState, getViewerToken(request, url));
  if (!status.allowed) {
    return sendJson(response, status.httpStatus, { message: status.message });
  }

  return sendJson(response, 200, createViewerExperience(viewer));
}

// Viewer eventi boyut, tip ve gizlilik kurallarindan gecirilip kalici depoya ve rapor onbellegine yazilir.
async function handleEvent(request, response) {
  const ip = getClientIp(request);
  const userAgent = request.headers["user-agent"] || "";
  const rate = trafficGuard.inspectRequest(ip);

  if (rate.blocked) {
    return sendJson(response, 429, {
      message: "Cok fazla analitik istegi gonderildi.",
      code: "analytics_rate_limited"
    });
  }

  const body = await readJsonBody(request, 48_000);
  const slug = sanitizeSlug(body.slug);
  const sessionId = sanitizeSessionId(body.sessionId);
  const visitId = sanitizeSessionId(body.visitId);
  const type = sanitizeEventType(body.type);

  if (!sessionId) {
    return sendJson(response, 400, {
      message: "Analitik event icin gecerli session gerekli.",
      code: "analytics_session_required"
    });
  }

  if (!visitId) {
    return sendJson(response, 400, {
      message: "Analitik event icin gecerli visit kimligi gerekli.",
      code: "analytics_visit_required"
    });
  }
  if (!allowedAnalyticsEventTypes.has(type)) {
    return sendJson(response, 400, {
      message: "Taninmayan analitik event reddedildi.",
      code: "analytics_event_invalid"
    });
  }

  const viewer = await findViewer(slug);
  if (!viewer) {
    return sendJson(response, 404, { message: "Viewer bulunamadi." });
  }

  const payload = type === "spatial_dwell"
    ? normalizeSpatialDwellPayload(body.payload)
    : sanitizePayload(body.payload);
  if (type === "spatial_dwell" && !payload) {
    return sendJson(response, 400, {
      message: "Gecersiz mekansal sure paketi.",
      code: "analytics_spatial_payload_invalid"
    });
  }
  const elapsedMs = Number.isFinite(body.elapsedMs)
    ? Math.min(maxAnalyticsElapsedMs, Math.max(0, Math.round(body.elapsedMs)))
    : null;
  const traffic = trafficGuard.inspectEvent({
    ip,
    userAgent,
    rate,
    event: { slug, sessionId, visitId, type, elapsedMs }
  });
  const event = {
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    serverTime: new Date().toISOString(),
    slug,
    sessionId,
    visitId,
    type,
    payload,
    clientTime: typeof body.clientTime === "string" ? body.clientTime.slice(0, 64) : null,
    elapsedMs,
    ipHash: hashIp(ip),
    ...(type === "view_start" ? { clientProfile: createClientProfile(userAgent, payload.viewport) } : {}),
    botScore: traffic.score,
    botReasons: traffic.reasons,
    noiseCategory: traffic.category,
    rateLimited: rate.limited,
    audit: body.audit === true
  };
  const sampled = !event.audit && !event.rateLimited && event.botScore < trafficSuspiciousScore;
  const eligibleVisit = event.type === "view_start" && !event.rateLimited && event.botScore < trafficSuspiciousScore;
  const countedVisit = eligibleVisit
    ? await registerVisit(viewer.slug, event.visitId, event.sessionId)
    : false;

  await appendAnalyticsEvent(event);

  return sendJson(response, 202, {
    ok: true,
    sampled,
    rateLimited: rate.limited,
    countedVisit
  });
}
async function createAdminSummary(analyticsRange = null) {
  await Promise.all([accessMutationQueue, eventMutationQueue, viewerMutationQueue]);
  const viewers = await readViewers();
  const accessState = await getAccessState();
  const analyticsBySlug = readEventAnalytics(analyticsRange);
  const lifetimeAnalyticsBySlug = analyticsRange ? readEventAnalytics() : analyticsBySlug;
  const viewerSummaries = viewers.map((viewer) => {
    const analytics = analyticsBySlug.get(viewer.slug) || createEmptyAnalytics();
    const lifetimeAnalytics = lifetimeAnalyticsBySlug.get(viewer.slug) || createEmptyAnalytics();
    const salesPipeline = normalizeStoredSalesPipeline(viewer.salesPipeline);
    const salesMetrics = createSalesMetrics(salesPipeline, {
      onlineSessions: lifetimeAnalytics.funnel.sessions,
      contactedSessions: lifetimeAnalytics.funnel.contacted
    });

    return {
      slug: viewer.slug,
      title: viewer.title,
      rooms: viewer.rooms,
      size: viewer.size,
      district: viewer.district,
      priceLabel: viewer.priceLabel,
      description: viewer.description,
      active: viewer.active,
      agency: viewer.agency || {},
      productBrand: viewer.productBrand || {},
      contact: viewer.contact || {},
      viewer: viewer.viewer || {},
      asset: cleanAsset(viewer.asset),
      navigationPoints: navigationPointsForAdmin(viewer),
      salesPipeline,
      salesMetrics,
      metrics: {
        visits: accessState.viewers[viewer.slug]?.visits || 0,
        events: analytics.sampledEvents,
        lastVisitAt: accessState.viewers[viewer.slug]?.lastVisitAt || null,
        uniqueSessions: analytics.uniqueSessions,
        contactClicks: analytics.sampledTypes.contact_click || 0,
        shareClicks: analytics.sampledTypes.share_click || 0,
        suspiciousEvents: analytics.suspiciousEvents,
        avgEngagedSeconds: analytics.avgEngagedSeconds
      },
      analytics,
      access: viewer.access || {},
      sharePath: createSharePath(viewer),
      accessStatus: getViewerAccessStatus(viewer, accessState, viewer.access?.shareToken || "")
    };
  });
  const totalVisits = viewerSummaries.reduce(
    (sum, viewer) => sum + Math.max(0, Number(viewer.metrics.visits) || 0),
    0
  );
  const [backupStatus, retentionStatus] = await Promise.all([
    getBackupStatus(),
    getAnalyticsRetentionStatus()
  ]);

  return {
    generatedAt: new Date().toISOString(),
    analyticsRange: analyticsRange
      ? { from: analyticsRange.from, to: analyticsRange.to }
      : null,
    totalVisits,
    experimentSummary: createExperimentSummary(viewerSummaries),
    backupStatus,
    retentionStatus,
    trafficStatus: trafficGuard.status(),
    viewers: viewerSummaries
  };
}


async function handleAdminSpatialHeatmap(response, url) {
  await eventMutationQueue;
  const slug = sanitizeSlug(decodeURIComponent(url.pathname.replace("/api/admin/heatmaps/", "")));
  if (!slug || !(await findViewer(slug))) {
    return sendJson(response, 404, { message: "Viewer bulunamadi." });
  }

  const parsedRange = parseAnalyticsRange(url.searchParams);
  if (!parsedRange.ok) return sendJson(response, 400, { message: parsedRange.message });
  const requestedVisitId = url.searchParams.get("visitId") || "";
  const visitId = sanitizeSessionId(requestedVisitId);
  if (requestedVisitId && !visitId) {
    return sendJson(response, 400, { message: "Gecersiz ziyaret kimligi." });
  }

  return sendJson(response, 200, createSpatialHeatmapReport(analyticsEventHistory, {
    slug,
    visitId,
    range: parsedRange.range
  }));
}

async function handleAdminSummary(response, analyticsRange = null) {
  return sendJson(response, 200, await createAdminSummary(analyticsRange));
}

async function handleAdminExport(response, format, analyticsRange = null) {
  const report = createAdminExport(await createAdminSummary(analyticsRange), format);
  return sendDownload(response, report.body, report.contentType, report.fileName);
}

async function handleCreateBackup(response) {
  await Promise.all([accessMutationQueue, eventMutationQueue, viewerMutationQueue]);
  await dataStore.syncMirrors();
  const backup = await backupManager.create("manual");
  return sendJson(response, 201, { ok: true, backup, backupStatus: await getBackupStatus() });
}

async function handleApplyAnalyticsRetention(response) {
  restoreInProgress = true;
  try {
    await Promise.all([accessMutationQueue, eventMutationQueue, viewerMutationQueue]);
    const preview = await getAnalyticsRetentionStatus(true);
    if (!preview.removableEvents) {
      return sendJson(response, 200, { ok: true, deletedEvents: 0, retentionStatus: preview });
    }

    await dataStore.syncMirrors();
    const backup = await backupManager.create("pre-retention");
    const result = await dataStore.pruneEvents(analyticsRetentionPolicy);
    await reloadAnalyticsCache();
    retentionStatusCache = null;
    await appendAuditEvent({
      slug: "system",
      type: "retention_apply",
      reason: JSON.stringify(result.deleted),
      ipHash: null,
      sessionId: null
    });

    return sendJson(response, 200, {
      ok: true,
      backup,
      ...result,
      retentionStatus: await getAnalyticsRetentionStatus(true)
    });
  } finally {
    restoreInProgress = false;
  }
}

async function handleRestoreBackup(response, url) {
  const id = url.pathname.match(/^\/api\/admin\/backups\/([a-zA-Z0-9-]+)\/restore$/)?.[1];
  if (!id) return sendJson(response, 400, { message: "Gecersiz yedek kimligi." });

  restoreInProgress = true;
  let safetyBackup = null;
  try {
    await Promise.all([accessMutationQueue, eventMutationQueue, viewerMutationQueue]);
    await backupManager.validate(id);
    safetyBackup = await backupManager.create("pre-restore", { preserveIds: [id] });

    try {
      await backupManager.restore(id);
      await dataStore.importFromFiles({ force: true });
      await dataStore.sanitizeEventPrivacy();
      await reloadAnalyticsCache();
      retentionStatusCache = null;
      await ensureViewerTokens();
    } catch (error) {
      await backupManager.restore(safetyBackup.id);
      await dataStore.importFromFiles({ force: true });
      await dataStore.sanitizeEventPrivacy();
      await reloadAnalyticsCache();
      retentionStatusCache = null;
      throw error;
    }

    await appendAuditEvent({
      slug: "system",
      type: "backup_restore",
      reason: id,
      ipHash: null,
      sessionId: null
    });
    return sendJson(response, 200, {
      ok: true,
      restoredBackupId: id,
      safetyBackup,
      backupStatus: await getBackupStatus()
    });
  } finally {
    restoreInProgress = false;
  }
}

async function getBackupStatus() {
  const backups = await backupManager.list();
  return {
    maxBackups: maxRuntimeBackups,
    lastBackupAt: backups[0]?.createdAt || null,
    backups
  };
}

async function getAnalyticsRetentionStatus(force = false) {
  const now = Date.now();
  if (!force && retentionStatusCache && now - retentionStatusCache.cachedAt < analyticsRetentionCacheMs) {
    return retentionStatusCache.value;
  }
  const value = await dataStore.getEventRetentionStatus(analyticsRetentionPolicy, now);
  retentionStatusCache = { cachedAt: now, value };
  return value;
}

async function migrateStoredEventPrivacy() {
  const status = await dataStore.eventPrivacyStatus();
  if (!status.rawUserAgentEvents) return;

  await dataStore.syncMirrors();
  const backup = await backupManager.create("pre-privacy");
  const result = await dataStore.sanitizeEventPrivacy();
  retentionStatusCache = null;
  console.log(`Analytics privacy migration: ${result.migratedEvents} event sanitized, backup ${backup.id}`);
}
function experimentBaselineAtStart(slug, trackingStartedAt) {
  const toMs = Date.parse(`${trackingStartedAt || ""}T00:00:00.000Z`);
  if (!Number.isFinite(toMs) || toMs <= 0) return { sessions: 0, contacts: 0 };
  const analytics = readEventAnalytics({
    fromMs: 0,
    toMs,
    from: new Date(0).toISOString(),
    to: new Date(toMs).toISOString()
  }).get(slug) || createEmptyAnalytics();
  return {
    sessions: analytics.funnel.sessions,
    contacts: analytics.funnel.contacted
  };
}
function parseAnalyticsRange(searchParams) {
  const fromValue = searchParams.get("from");
  const toValue = searchParams.get("to");
  if (!fromValue && !toValue) return { ok: true, range: null };
  if (!fromValue || !toValue) {
    return { ok: false, message: "Baslangic ve bitis tarihi birlikte gonderilmeli." };
  }

  const fromMs = Date.parse(fromValue);
  const toMs = Date.parse(toValue);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
    return { ok: false, message: "Gecersiz analitik tarih araligi." };
  }
  if (toMs - fromMs > maxAnalyticsRangeMs) {
    return { ok: false, message: "Analitik tarih araligi en fazla 5 yil olabilir." };
  }

  return {
    ok: true,
    range: {
      fromMs,
      toMs,
      from: new Date(fromMs).toISOString(),
      to: new Date(toMs).toISOString()
    }
  };
}

async function handleUploadSourceFile(request, response, url) {
  const slug = sanitizeSlug(decodeURIComponent(url.pathname.replace("/api/admin/source-files/", "")));

  if (!slug) {
    return sendJson(response, 400, { message: "Kaynak dosya icin gecerli slug gerekli." });
  }

  const viewers = await readViewers();
  if (viewers.some((viewer) => viewer.slug === slug)) {
    return sendJson(response, 409, { message: "Bu slug ile zaten bir viewer var; kaynak dosya icin yeni slug sec." });
  }

  const result = await storeSplatUpload(request, slug);
  if (result.error) {
    return sendJson(response, result.error.status, { message: result.error.message });
  }

  return sendJson(response, 201, {
    ok: true,
    asset: result.asset
  });
}

async function handleCreateViewer(request, response) {
  const body = await readJsonBody(request, 96_000);
  const viewers = await readViewers();
  const slug = sanitizeSlug(body.slug || body.title);

  if (!slug) {
    return sendJson(response, 400, { message: "Gecerli bir slug veya baslik gerekli." });
  }

  if (viewers.some((viewer) => viewer.slug === slug)) {
    return sendJson(response, 409, { message: "Bu slug ile zaten bir viewer var." });
  }

  const parsedSales = parseSalesPipelineInput(body.salesPipeline);
  if (!parsedSales.ok) return sendJson(response, 400, { message: parsedSales.message });

  const viewer = normalizeViewerInput({ ...body, salesPipeline: parsedSales.value }, { slug });
  viewers.push(viewer);
  await writeViewers(viewers);

  return sendJson(response, 201, { viewer: redactAdminViewer(viewer) });
}

async function handleUpdateViewer(request, response, url) {
  const slug = getAdminViewerSlug(url.pathname);

  if (!slug) {
    return sendJson(response, 400, { message: "Viewer slug okunamadi." });
  }

  const body = await readJsonBody(request, 96_000);
  const viewers = await readViewers();
  const index = viewers.findIndex((viewer) => viewer.slug === slug);

  if (index === -1) {
    return sendJson(response, 404, { message: "Viewer bulunamadi." });
  }

  const parsedSales = parseSalesPipelineInput(body.salesPipeline, viewers[index].salesPipeline);
  if (!parsedSales.ok) return sendJson(response, 400, { message: parsedSales.message });
  if (needsViewerExperimentBaseline(parsedSales.value, viewers[index].salesPipeline)) {
    await eventMutationQueue;
    applyViewerExperimentBaseline(parsedSales.value, experimentBaselineAtStart(slug, parsedSales.value.trackingStartedAt));
  }

  viewers[index] = normalizeViewerInput({ ...body, salesPipeline: parsedSales.value }, {
    existing: viewers[index],
    slug: viewers[index].slug
  });
  await writeViewers(viewers);

  if (body.salesPipeline !== undefined) {
    await appendAuditEvent({
      slug,
      type: "sales_pipeline_update",
      reason: `${parsedSales.value.status}:${parsedSales.value.experimentGroup}`,
      ipHash: hashIp(getClientIp(request)),
      sessionId: sanitizeSessionId(request.headers["x-session-id"]) || null
    });
  }

  return sendJson(response, 200, { viewer: redactAdminViewer(viewers[index]) });
}
async function handleUploadSplat(request, response, url) {
  const slug = getAdminViewerSlug(url.pathname.replace("/upload-splat", ""));

  if (!slug) {
    return sendJson(response, 400, { message: "Viewer slug okunamadi." });
  }

  const viewers = await readViewers();
  const index = viewers.findIndex((viewer) => viewer.slug === slug);

  if (index === -1) {
    return sendJson(response, 404, { message: "Viewer bulunamadi." });
  }

  const result = await storeSplatUpload(request, slug);
  if (result.error) {
    return sendJson(response, result.error.status, { message: result.error.message });
  }

  const asset = result.asset;
  const source = asset.source;
  const existing = viewers[index];
  const quality = existing.viewer?.settings?.quality || "adaptive";

  viewers[index] = {
    ...existing,
    viewer: {
      type: "supersplat",
      url: "",
      scriptUrl: "",
      source,
      settings: {
        showNativeBranding: false,
        quality
      }
    },
    asset
  };

  await writeViewers(viewers);

  await appendAuditEvent({
    slug,
    type: "splat_upload",
    reason: asset.fileName,
    ipHash: hashIp(getClientIp(request)),
    sessionId: request.headers["x-session-id"] || null
  });

  return sendJson(response, 200, {
    ok: true,
    asset,
    viewer: redactAdminViewer(viewers[index])
  });
}

async function handleUploadLogo(request, response, url) {
  const slug = getAdminViewerSlug(url.pathname.replace("/upload-logo", ""));

  if (!slug) {
    return sendJson(response, 400, { message: "Viewer slug okunamadi." });
  }

  const viewers = await readViewers();
  const index = viewers.findIndex((viewer) => viewer.slug === slug);

  if (index === -1) {
    return sendJson(response, 404, { message: "Viewer bulunamadi." });
  }

  const result = await storeLogoUpload(request, slug);
  if (result.error) {
    return sendJson(response, result.error.status, { message: result.error.message });
  }

  const logo = result.logo;
  const existing = viewers[index];
  viewers[index] = {
    ...existing,
    agency: {
      ...(existing.agency || {}),
      logoUrl: logo.source
    }
  };

  await writeViewers(viewers);

  await appendAuditEvent({
    slug,
    type: "agency_logo_upload",
    reason: logo.fileName,
    ipHash: hashIp(getClientIp(request)),
    sessionId: request.headers["x-session-id"] || null
  });

  return sendJson(response, 200, {
    ok: true,
    logo,
    viewer: redactAdminViewer(viewers[index])
  });
}
async function handleResetViewerAccess(request, response, url) {
  const slug = getAdminViewerSlug(url.pathname.replace("/reset-access", ""));

  if (!slug) {
    return sendJson(response, 400, { message: "Viewer slug okunamadi." });
  }

  const viewer = await findViewer(slug);

  if (!viewer) {
    return sendJson(response, 404, { message: "Viewer bulunamadi." });
  }

  await resetViewerAccessState(slug);

  await appendAuditEvent({
    slug,
    type: "access_reset",
    reason: "admin_action",
    ipHash: hashIp(getClientIp(request)),
    sessionId: request.headers["x-session-id"] || null
  });

  return sendJson(response, 200, { ok: true });
}

// Splat dosyalari normal statik dosya gibi acilmaz; portfoy-token eslesmesi servis oncesinde dogrulanir.
async function serveStatic(request, response, url) {
  const decodedPath = decodeURIComponent(url.pathname);
  if (decodedPath.startsWith("/downloads/splats/")) {
    const access = await getSplatAssetAccess(request, url, decodedPath);
    if (!access.allowed) {
      return sendJson(response, access.httpStatus, { message: access.message });
    }
  }

  return decodedPath.startsWith("/downloads/")
    ? servePublicFile(request, response, decodedPath, "/downloads/", downloadsDir, {
        cacheControl: decodedPath.startsWith("/downloads/splats/")
          ? "private, max-age=31536000, immutable"
          : undefined
      })
    : servePublicFile(request, response, decodedPath, "/", appDir);
}

async function getSplatAssetAccess(request, url, decodedPath) {
  const parts = decodedPath.split("/").filter(Boolean);
  if (parts.length !== 4 || parts[0] !== "downloads" || parts[1] !== "splats") {
    return { allowed: false, httpStatus: 404, message: "Splat dosyasi bulunamadi." };
  }

  const slug = sanitizeSlug(parts[2]);
  if (!slug || slug !== parts[2]) {
    return { allowed: false, httpStatus: 404, message: "Splat dosyasi bulunamadi." };
  }

  const viewer = await findViewer(slug);
  const allowedPaths = viewer ? getViewerSplatPaths(viewer) : new Set();
  if (!viewer || !allowedPaths.has(decodedPath)) {
    return { allowed: false, httpStatus: 404, message: "Splat dosyasi bulunamadi." };
  }

  return getViewerAssetAccessStatus(viewer, getViewerToken(request, url));
}

function getViewerSplatPaths(viewer) {
  return new Set([
    viewer.viewer?.source,
    viewer.asset?.source,
    viewer.asset?.original?.source
  ].map(getLocalSplatPath).filter(Boolean));
}

function getLocalSplatPath(source) {
  const value = String(source || "");
  if (!value.startsWith("/downloads/splats/")) return "";
  try {
    return decodeURIComponent(new URL(value, "http://viewer.local").pathname);
  } catch {
    return "";
  }
}

async function servePublicFile(request, response, decodedPath, routePrefix, baseDir, options = {}) {
  const relativePath = decodedPath.slice(routePrefix.length);
  const safePath = path
    .normalize(relativePath)
    .replace(/^(\.\.[/\\])+/, "")
    .replace(/^[/\\]+/, "");
  const filePath = path.resolve(baseDir, safePath);

  if (!isPathInside(baseDir, filePath)) {
    return sendJson(response, 403, { message: "Erisim reddedildi." });
  }
  if (!existsSync(filePath)) {
    return sendJson(response, 404, { message: "Dosya bulunamadi." });
  }

  return serveFile(request, response, filePath, options);
}

async function serveFile(request, response, filePath, options = {}) {
  const extension = path.extname(filePath).toLowerCase();
  const { size, mtimeMs } = await stat(filePath);
  const range = parseByteRange(request.headers.range, size);
  const etag = `W/"${size.toString(16)}-${Math.trunc(mtimeMs).toString(16)}"`;
  const headers = {
    ...securityHeaders,
    "content-type": contentTypes.get(extension) || "application/octet-stream",
    "accept-ranges": "bytes",
    "cache-control": options.cacheControl || "private, max-age=0, must-revalidate",
    etag
  };

  if (range === false) {
    response.writeHead(416, { ...headers, "content-range": `bytes */${size}` });
    return response.end();
  }
  if (!range && request.headers["if-none-match"] === etag) {
    response.writeHead(304, headers);
    return response.end();
  }

  const gzip = !range && compressibleExtensions.has(extension) && /\bgzip\b/i.test(request.headers["accept-encoding"] || "");
  if (gzip) {
    headers["content-encoding"] = "gzip";
    headers.vary = "accept-encoding";
  } else {
    headers["content-length"] = range ? range.end - range.start + 1 : size;
  }
  if (range) headers["content-range"] = `bytes ${range.start}-${range.end}/${size}`;

  response.writeHead(range ? 206 : 200, headers);
  const source = createReadStream(filePath, range || undefined);
  await (gzip ? pipeline(source, createGzip(), response) : pipeline(source, response));
}

function parseByteRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match) return false;

  let start = match[1] ? Number(match[1]) : null;
  let end = match[2] ? Number(match[2]) : null;
  if (start === null) {
    const suffixLength = Math.min(end || 0, size);
    start = size - suffixLength;
    end = size - 1;
  } else {
    end = Math.min(end ?? size - 1, size - 1);
  }

  return Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && start < size
    ? { start, end }
    : false;
}

function readViewers() {
  return dataStore.readViewers();
}

function writeViewers(viewers) {
  const mutation = viewerMutationQueue.then(() => dataStore.writeViewers(viewers));
  viewerMutationQueue = mutation.catch(() => undefined);
  return mutation;
}

async function findViewer(slug) {
  const viewers = await readViewers();
  return viewers.find((viewer) => viewer.slug === slug) || null;
}

async function storeSplatUpload(request, slug) {
  const upload = await storeUpload(request, slug, {
    directory: splatUploadsDir,
    publicPath: "splats",
    extensions: allowedSplatExtensions,
    maxBytes: maxSplatUploadBytes,
    defaultName: `upload-${Date.now()}.splat`,
    invalidMessage: "Sadece .ply veya .sog dosyasi yuklenebilir.",
    tooLargeMessage: "Splat dosyasi cok buyuk."
  });
  if (upload.error) return upload;

  const original = uploadMetadata(upload, "splat");
  const optimized = await splatOptimizer.optimize(upload);
  const asset = uploadMetadata(optimized.upload, "splat", {
    optimization: optimized.optimization
  });
  if (optimized.optimization.status === "optimized") asset.original = original;
  return { asset };
}

async function storeLogoUpload(request, slug) {
  const upload = await storeUpload(request, slug, {
    directory: logoUploadsDir,
    publicPath: "logos",
    extensions: allowedLogoExtensions,
    maxBytes: maxLogoUploadBytes,
    defaultName: `logo-${Date.now()}.png`,
    invalidMessage: "Sadece .png logo yuklenebilir.",
    tooLargeMessage: "Logo dosyasi cok buyuk. Maksimum 5 MB."
  });
  if (upload.error) return upload;

  if (!(await isPngFile(upload.filePath))) {
    await unlink(upload.filePath).catch(() => {});
    return { error: { status: 415, message: "Secilen dosya gecerli bir PNG degil." } };
  }
  return { logo: uploadMetadata(upload, "logo") };
}

async function storeUpload(request, slug, options) {
  const fileName = sanitizeFileName(request.headers["x-file-name"] || options.defaultName);
  if (!options.extensions.has(path.extname(fileName).toLowerCase())) {
    return { error: { status: 415, message: options.invalidMessage } };
  }

  const expectedBytes = Number(request.headers["content-length"] || 0);
  if (Number.isFinite(expectedBytes) && expectedBytes > options.maxBytes) {
    return { error: { status: 413, message: options.tooLargeMessage } };
  }

  const uploadDir = path.join(options.directory, slug);
  const storedName = `${Date.now()}-${fileName}`;
  const filePath = path.join(uploadDir, storedName);
  if (!isPathInside(uploadDir, filePath)) {
    return { error: { status: 403, message: "Dosya yolu reddedildi." } };
  }

  await mkdir(uploadDir, { recursive: true });
  try {
    const sizeBytes = await saveRequestToFile(request, filePath, options.maxBytes);
    const source = `/downloads/${options.publicPath}/${encodeURIComponent(slug)}/${encodeURIComponent(storedName)}`;
    return { fileName, filePath, sizeBytes, source };
  } catch (error) {
    await unlink(filePath).catch(() => {});
    if (error.message === "upload_limit") {
      return { error: { status: 413, message: options.tooLargeMessage } };
    }
    throw error;
  }
}

function uploadMetadata(upload, type, extra = {}) {
  return {
    type,
    fileName: upload.fileName,
    source: upload.source,
    sizeBytes: upload.sizeBytes,
    uploadedAt: new Date().toISOString(),
    ...extra
  };
}
async function isPngFile(filePath) {
  const bytes = await readFile(filePath);
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  return signature.every((byte, index) => bytes[index] === byte);
}
async function saveRequestToFile(request, filePath, limit) {
  let received = 0;

  request.on("data", (chunk) => {
    received += chunk.length;
    if (received > limit) {
      request.destroy(new Error("upload_limit"));
    }
  });

  await pipeline(request, createWriteStream(filePath, { flags: "wx" }));
  return received;
}

function sanitizeFileName(value) {
  const baseName = path.basename(String(value || "upload.splat"));
  return baseName
    .replace(/[^a-zA-Z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 140) || "upload.splat";
}

function isPathInside(baseDir, targetPath) {
  const base = path.resolve(baseDir);
  const target = path.resolve(targetPath);
  return target === base || target.startsWith(`${base}${path.sep}`);
}
function getViewerAccessStatus(viewer, accessState, viewerToken = "") {
  const assetStatus = getViewerAssetAccessStatus(viewer, viewerToken);
  if (!assetStatus.allowed) return assetStatus;

  const visits = accessState.viewers[viewer.slug]?.visits || 0;
  const maxVisits = viewer.access?.maxVisits;

  if (Number.isFinite(maxVisits) && visits >= maxVisits) {
    return {
      allowed: false,
      httpStatus: 429,
      reason: "visit_limit",
      message: "Bu viewer linki erisim limitine ulasmis."
    };
  }

  return { allowed: true };
}

function getViewerAssetAccessStatus(viewer, viewerToken = "") {
  if (!viewer.active) {
    return {
      allowed: false,
      httpStatus: 403,
      reason: "inactive",
      message: "Bu viewer linki aktif degil."
    };
  }

  if (viewer.access?.shareToken && viewerToken !== viewer.access.shareToken) {
    return {
      allowed: false,
      httpStatus: 403,
      reason: "token_required",
      message: "Bu viewer linki gecersiz veya eksik token ile acildi."
    };
  }

  if (viewer.access?.expiresAt && Date.now() > Date.parse(viewer.access.expiresAt)) {
    return {
      allowed: false,
      httpStatus: 410,
      reason: "expired",
      message: "Bu viewer linkinin suresi dolmus."
    };
  }

  return { allowed: true };
}

function redactAdminViewer(viewer) {
  return {
    slug: viewer.slug,
    title: viewer.title,
    active: viewer.active,
    access: viewer.access || {},
    sharePath: createSharePath(viewer),
    viewer: viewer.viewer || {},
    asset: cleanAsset(viewer.asset),
    navigationPoints: cleanNavigationPoints(viewer.navigationPoints, []),
    salesPipeline: normalizeStoredSalesPipeline(viewer.salesPipeline)
  };
}

function normalizeViewerInput(input, options = {}) {
  const existing = options.existing || {};
  const slug = options.slug || existing.slug;
  const salesPipeline = normalizeStoredSalesPipeline(input.salesPipeline ?? existing.salesPipeline);
  const requestedActive = typeof input.active === "boolean" ? input.active : existing.active ?? true;
  const active = salesPipeline.experimentGroup === "control" ? false : requestedActive;
  const agencyName = cleanText(input.agencyName, existing.agency?.name || "Yeni Emlak Ofisi", 90);
  const agencyShortName = cleanText(
    input.agencyShortName,
    existing.agency?.shortName || makeShortName(agencyName),
    8
  ).toUpperCase();
  const agencyLogoUrl = cleanUrl(
    input.agencyLogoUrl,
    input.agencyLogoUrl === undefined ? existing.agency?.logoUrl || "" : ""
  );
  const productBrandName = cleanText(
    input.productBrandName,
    existing.productBrand?.name || "Splat Viewer",
    60
  );
  const title = cleanText(input.title, existing.title || "Yeni Portfoy", 120);
  const phone = cleanPhone(input.phoneNumber, existing.contact?.phone || "");
  const email = cleanEmail(input.email, input.email === undefined ? existing.contact?.email || emailFromHref(existing.contact?.href) : "");
  const legacyContactHref = cleanUrl(input.contactHref, input.contactHref === undefined ? existing.contact?.href || "" : "");
  const contactHref = createPhoneContactHref(phone, title) || createEmailContactHref(email, title) || legacyContactHref || "mailto:info@example.com";
  const viewerType = cleanViewerType(input.viewerType || existing.viewer?.type || "webgl-placeholder");
  const existingAccess = existing.access || {};
  const shareToken = input.rotateShareToken || !existingAccess.shareToken
    ? createShareToken()
    : sanitizeToken(input.shareToken || existingAccess.shareToken);

  return {
    slug,
    active,
    title,
    rooms: cleanText(input.rooms, existing.rooms || "", 30),
    size: cleanText(input.size, existing.size || "", 30),
    district: cleanText(input.district, existing.district || "", 90),
    priceLabel: cleanText(input.priceLabel, existing.priceLabel || "Fiyat gorusmede", 80),
    description: cleanText(input.description, existing.description || "", 600),
    agency: {
      name: agencyName,
      shortName: agencyShortName,
      logoUrl: agencyLogoUrl
    },
    productBrand: {
      name: productBrandName
    },
    contact: {
      href: contactHref,
      phone,
      email
    },
    viewer: {
      type: viewerType,
      url: cleanUrl(input.viewerUrl, existing.viewer?.url || ""),
      scriptUrl: cleanUrl(input.scriptUrl, existing.viewer?.scriptUrl || ""),
      source: cleanUrl(input.source, existing.viewer?.source || ""),
      settings: {
        showNativeBranding: false,
        quality: cleanText(input.quality, existing.viewer?.settings?.quality || "adaptive", 24)
      }
    },
    asset: cleanAsset(input.asset, existing.asset),
    access: {
      maxVisits: parseNullablePositiveInt(input.maxVisits, existingAccess.maxVisits ?? null),
      expiresAt: parseNullableDate(input.expiresAt, existingAccess.expiresAt ?? null),
      tokenRequired: true,
      shareToken
    },
    navigationPoints: cleanNavigationPoints(input.navigationPoints, existing.navigationPoints || []),
    salesPipeline,
    hotspots: existing.hotspots || defaultHotspots(),
    visualPalette: existing.visualPalette || defaultVisualPalette()
  };
}

function getViewerToken(request, url) {
  return sanitizeToken(url.searchParams.get("t") || request.headers["x-viewer-token"] || "");
}

function hasRenderableViewerSource(viewer) {
  const config = viewer.viewer || {};

  if (config.type === "iframe") return Boolean(config.url);
  if (["script", "supersplat"].includes(config.type)) return Boolean(config.source);

  return Boolean(config.url || config.source);
}

function createSharePath(viewer) {
  const path = `/v/${encodeURIComponent(viewer.slug)}`;
  if (!viewer.access?.shareToken) return path;
  return `${path}?t=${encodeURIComponent(viewer.access.shareToken)}`;
}

async function ensureViewerTokens() {
  const viewers = await readViewers();
  let changed = false;

  for (const viewer of viewers) {
    viewer.access ||= {};

    if (!viewer.access.shareToken) {
      viewer.access.shareToken = createShareToken();
      changed = true;
    }

    if (viewer.access.tokenRequired !== true) {
      viewer.access.tokenRequired = true;
      changed = true;
    }
  }

  if (changed) {
    await writeViewers(viewers);
  }
}

function createShareToken() {
  return randomBytes(18).toString("base64url");
}

function sanitizeToken(value) {
  return String(value || "")
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 96);
}
function getAdminViewerSlug(pathname) {
  const prefix = "/api/admin/viewers/";
  if (!pathname.startsWith(prefix)) return "";
  return sanitizeSlug(decodeURIComponent(pathname.slice(prefix.length).split("/")[0] || ""));
}

function cleanText(value, fallback = "", limit = 160) {
  const text = typeof value === "string" ? value.trim() : String(fallback || "").trim();
  return text.slice(0, limit);
}

function cleanPhone(value, fallback = "") {
  if (value === undefined) return fallback;
  const text = String(value || "").trim();
  if (!text) return "";
  return text.replace(/[^0-9+()\s-]/g, "").replace(/\s+/g, " ").slice(0, 32);
}

function createPhoneContactHref(phone, title) {
  const digits = normalizePhoneDigits(phone);
  if (!digits || digits.length < 10) return "";
  const message = encodeURIComponent(`${title} portfoyu hakkinda bilgi almak istiyorum.`);
  return `https://wa.me/${digits}?text=${message}`;
}


function cleanEmail(value, fallback = "") {
  if (value === undefined) return fallback;
  const email = String(value || "").trim().toLowerCase();
  if (!email) return "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fallback || "";
  return email.slice(0, 160);
}

function emailFromHref(href = "") {
  const raw = String(href || "");
  if (!raw.startsWith("mailto:")) return "";
  return decodeURIComponent(raw.slice("mailto:".length).split("?")[0] || "").trim().toLowerCase();
}

function createEmailContactHref(email, title) {
  if (!email) return "";
  const subject = encodeURIComponent(`${title} portfoyu hakkinda bilgi`);
  return `mailto:${email}?subject=${subject}`;
}

function normalizePhoneDigits(phone) {
  let digits = String(phone || "").replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("0") && digits.length === 11) digits = `90${digits.slice(1)}`;
  if (!digits.startsWith("90") && digits.length === 10) digits = `90${digits}`;
  return digits;
}
function cleanAsset(value, fallback) {
  const asset = value && typeof value === "object" ? value : fallback;
  if (!asset || typeof asset !== "object") return undefined;
  const source = cleanUrl(asset.source, "");
  if (!source) return undefined;

  const cleaned = {
    type: "splat",
    fileName: sanitizeFileName(asset.fileName || "upload.splat"),
    source,
    sizeBytes: Number.isFinite(Number(asset.sizeBytes)) ? Number(asset.sizeBytes) : 0,
    uploadedAt: cleanText(asset.uploadedAt, new Date().toISOString(), 40)
  };
  const original = cleanAssetReference(asset.original);
  const optimization = cleanAssetOptimization(asset.optimization);
  if (original) cleaned.original = original;
  if (optimization) cleaned.optimization = optimization;
  return cleaned;
}

function cleanAssetReference(value) {
  if (!value || typeof value !== "object") return undefined;
  const source = cleanUrl(value.source, "");
  if (!source) return undefined;
  return {
    fileName: sanitizeFileName(value.fileName || "upload.ply"),
    source,
    sizeBytes: Number.isFinite(Number(value.sizeBytes)) ? Number(value.sizeBytes) : 0,
    uploadedAt: cleanText(value.uploadedAt, new Date().toISOString(), 40)
  };
}

function cleanAssetOptimization(value) {
  if (!value || typeof value !== "object") return undefined;
  const status = cleanText(value.status, "", 24).toLowerCase();
  if (!["optimized", "native", "fallback", "skipped"].includes(status)) return undefined;
  return {
    status,
    format: cleanText(value.format, "", 16).toLowerCase(),
    sourceFormat: cleanText(value.sourceFormat, "", 16).toLowerCase(),
    tool: cleanText(value.tool, "", 80),
    toolVersion: cleanText(value.toolVersion, "", 24),
    sourceBytes: Math.max(0, Number(value.sourceBytes) || 0),
    outputBytes: Math.max(0, Number(value.outputBytes) || 0),
    savedBytes: Math.max(0, Number(value.savedBytes) || 0),
    ratio: Math.max(0, Math.min(1, Number(value.ratio) || 0)),
    reductionPercent: Math.max(0, Math.min(100, Number(value.reductionPercent) || 0)),
    durationMs: Math.max(0, Number(value.durationMs) || 0),
    workers: Math.max(0, Number(value.workers) || 0),
    device: cleanText(value.device, "", 16),
    reason: cleanText(value.reason, "", 80)
  };
}

function cleanViewerType(value) {
  const allowed = new Set(["webgl-placeholder", "iframe", "script", "supersplat"]);
  return allowed.has(value) ? value : "webgl-placeholder";
}

function cleanUrl(value, fallback = "") {
  const raw = typeof value === "string" ? value.trim() : String(fallback || "").trim();
  if (!raw) return "";
  if (/^(https?:|mailto:|tel:|\/)/.test(raw)) return raw.slice(0, 500);
  return "";
}

function parseNullablePositiveInt(value, fallback) {
  if (value === undefined) return fallback ?? null;
  if (value === null || value === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback ?? null;
  return Math.floor(parsed);
}

function parseNullableDate(value, fallback) {
  if (value === undefined) return fallback ?? null;
  if (value === null || value === "") return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return fallback ?? null;
  return new Date(time).toISOString();
}

function makeShortName(name) {
  return String(name || "EV")
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part[0])
    .join("")
    .slice(0, 2) || "EV";
}

function defaultHotspots() {
  return [
    { id: "salon", label: "Salon", yaw: -0.45, pitch: -0.12, distance: 7.6 },
    { id: "mutfak", label: "Mutfak", yaw: 0.55, pitch: -0.08, distance: 6.4 },
    { id: "oda", label: "Oda", yaw: -1.2, pitch: -0.1, distance: 6.8 }
  ];
}

function navigationPointsForAdmin(viewer) {
  const stored = cleanNavigationPoints(viewer.navigationPoints, []);
  if (stored.length) return stored;
  return cleanNavigationPoints(viewer.hotspots || defaultHotspots(), []);
}

function cleanNavigationPoints(value, fallback = []) {
  const source = value === undefined ? fallback : value;
  if (!Array.isArray(source)) return [];

  return source
    .map((point, index) => cleanNavigationPoint(point, index))
    .filter(Boolean)
    .slice(0, 40);
}

function cleanNavigationPoint(point, index) {
  if (!point || typeof point !== "object") return null;
  const label = cleanText(point.label, `Point ${index + 1}`, 80) || `Point ${index + 1}`;
  const id = sanitizeSlug(point.id || label) || `point-${index + 1}`;
  const position = cleanVector(point.position);
  const target = cleanVector(point.target || point.lookAt);

  if (position) {
    return {
      id,
      label,
      position,
      target: target || { x: 0, y: 0, z: 0 }
    };
  }

  const yaw = cleanFiniteNumber(point.yaw, null);
  const pitch = cleanFiniteNumber(point.pitch, 0);
  const distance = cleanFiniteNumber(point.distance, null);
  if (yaw === null || distance === null || distance <= 0) return null;

  return {
    id,
    label,
    yaw,
    pitch: Math.max(-1.35, Math.min(1.35, pitch)),
    distance: Math.max(0.05, distance)
  };
}

function cleanVector(value) {
  if (!value || typeof value !== "object") return null;
  const x = cleanFiniteNumber(value.x, null);
  const y = cleanFiniteNumber(value.y, null);
  const z = cleanFiniteNumber(value.z, null);
  if (x === null || y === null || z === null) return null;
  return { x, y, z };
}

function cleanFiniteNumber(value, fallback = 0) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(String(value).replace(",", "."));
  if (!Number.isFinite(parsed)) return fallback;
  return Math.round(parsed * 1000) / 1000;
}

function defaultVisualPalette() {
  return {
    wall: [0.85, 0.87, 0.84],
    floor: [0.52, 0.38, 0.28],
    accent: [0.12, 0.53, 0.42],
    warm: [0.9, 0.55, 0.22],
    shadow: [0.16, 0.18, 0.2]
  };
}
function createViewerExperience(viewer) {
  const points = cleanNavigationPoints(viewer.navigationPoints, []);
  const fallbackPose = {
    position: [0, 1, -1],
    target: [0, 0, 0],
    fov: 60
  };
  const cameraPose = points.length ? navigationPointPose(points[0]) : fallbackPose;

  return {
    version: 2,
    tonemapping: "aces",
    highPrecisionRendering: false,
    background: { color: [0, 0, 0] },
    postEffectSettings: {
      sharpness: { enabled: false, amount: 0 },
      bloom: { enabled: false, intensity: 1, blurLevel: 2 },
      grading: { enabled: false, brightness: 0, contrast: 1, saturation: 1, tint: [1, 1, 1] },
      vignette: { enabled: false, intensity: 0.5, inner: 0.3, outer: 0.75, curvature: 1 },
      fringing: { enabled: false, intensity: 0.5 }
    },
    animTracks: [],
    cameras: [{ initial: cameraPose }],
    annotations: points.map((point) => ({
      position: vectorArray(point.target),
      title: point.label || "Point",
      text: "",
      extras: { id: point.id },
      camera: { initial: navigationPointPose(point) }
    })),
    startMode: "default"
  };
}

function navigationPointPose(point) {
  return {
    position: vectorArray(point.position),
    target: vectorArray(point.target),
    fov: Number.isFinite(Number(point.fov)) ? Number(point.fov) : 60
  };
}

function vectorArray(value) {
  if (Array.isArray(value)) return value.slice(0, 3).map((item) => Number(item) || 0);
  return [Number(value?.x) || 0, Number(value?.y) || 0, Number(value?.z) || 0];
}

function redactViewerForClient(viewer, viewerToken = "") {
  const viewerConfig = {
    ...(viewer.viewer || {}),
    settings: { ...(viewer.viewer?.settings || {}) }
  };
  viewerConfig.source = appendSplatToken(viewerConfig.source, viewerToken);

  return {
    slug: viewer.slug,
    title: viewer.title,
    rooms: viewer.rooms,
    size: viewer.size,
    district: viewer.district,
    priceLabel: viewer.priceLabel,
    description: viewer.description,
    agency: viewer.agency,
    productBrand: viewer.productBrand,
    contact: viewer.contact,
    viewer: viewerConfig,
    navigationPoints: cleanNavigationPoints(viewer.navigationPoints, []),
    hotspots: viewer.hotspots || [],
    visualPalette: viewer.visualPalette
  };
}

function appendSplatToken(source, viewerToken) {
  const value = String(source || "");
  if (!viewerToken || !value.startsWith("/downloads/splats/")) return value;
  try {
    const url = new URL(value, "http://viewer.local");
    url.searchParams.set("t", viewerToken);
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return value;
  }
}

async function ensureStorage() {
  await mkdir(storageDir, { recursive: true });
  await mkdir(splatUploadsDir, { recursive: true });
  await mkdir(logoUploadsDir, { recursive: true });
  await backupManager.ensure();

  if (!existsSync(accessFile)) {
    await atomicWriteFile(accessFile, `${JSON.stringify({ viewers: {} }, null, 2)}\n`);
  }
  if (!existsSync(eventsFile)) {
    await atomicWriteFile(eventsFile, "");
  }
}

function getAccessState() {
  return dataStore.getAccessState();
}


// Eszamanli ziyaretler tek kuyrukta islenir; dosya sayacindaki kayip guncellemeler boyle onlenir.
function registerVisit(slug, visitId, sessionId) {
  const mutation = accessMutationQueue.then(() =>
    dataStore.registerVisit(slug, visitId, sessionId, maxRecentVisitIds)
  );
  accessMutationQueue = mutation.catch(() => undefined);
  return mutation;
}

function resetViewerAccessState(slug) {
  const mutation = accessMutationQueue.then(() => dataStore.resetAccess(slug));
  accessMutationQueue = mutation.catch(() => undefined);
  return mutation;
}

// Sunucu yeniden basladiginda rapor onbellegi kalici eventlerden tekrar kurulur.
async function loadAnalyticsCache() {
  for (const event of await dataStore.readEvents()) {
    try {
      cacheAnalyticsEvent(event);
    } catch {
      // Corrupt analytics entries are ignored.
    }
  }
}

async function reloadAnalyticsCache() {
  analyticsBucketsCache.clear();
  analyticsEventHistory.length = 0;
  analyticsRangeCache.clear();
  await loadAnalyticsCache();
}

function readEventAnalytics(range = null) {
  const buckets = range ? analyticsBucketsForRange(range) : analyticsBucketsCache;
  const analytics = new Map();
  for (const [slug, bucket] of buckets) {
    const engagedValues = [...bucket.sessionElapsedMs.values()].filter(Number.isFinite);
    const avgMs = engagedValues.length
      ? engagedValues.reduce((sum, value) => sum + value, 0) / engagedValues.length
      : 0;
    const profiles = sessionProfileAnalytics(bucket.sessionProfiles);

    analytics.set(slug, {
      total: bucket.total,
      sampledEvents: bucket.sampledEvents,
      auditEvents: bucket.auditEvents,
      types: bucket.types,
      sampledTypes: bucket.sampledTypes,
      hotspots: bucket.hotspots,
      topHotspots: rankedAnalytics(bucket.hotspots, 5),
      navigationModes: bucket.navigationModes,
      navigationPoints: bucket.navigationPoints,
      topNavigationPoints: rankedAnalytics(bucket.navigationPoints, 8),
      navigationPointDwell: navigationPointDwellAnalytics(bucket.navigationPointDwellMs, bucket.navigationPointDwellViews, bucket.navigationPoints),
      contactMethods: bucket.contactMethods,
      uniqueSessions: bucket.sessions.size,
      profiledSessions: bucket.sessionProfiles.size,
      deviceTypes: profiles.deviceTypes,
      browsers: profiles.browsers,
      operatingSystems: profiles.operatingSystems,
      trafficSources: profiles.trafficSources,
      trafficMediums: profiles.trafficMediums,
      campaigns: profiles.campaigns,
      intentSignals: sessionIntentAnalytics(bucket.sessionSignals),
      funnel: sessionFunnelAnalytics(bucket.sessionSignals),
      suspiciousEvents: bucket.suspiciousEvents,
      suspiciousBreakdown: bucket.suspiciousBreakdown,
      suspiciousSignals: bucket.suspiciousSignals,
      avgEngagedSeconds: Math.round(avgMs / 1000),
      lastEventAt: bucket.lastEventAt
    });
  }
  return analytics;
}

function analyticsBucketsForRange(range) {
  const key = `${range.fromMs}:${range.toMs}`;
  const cached = analyticsRangeCache.get(key);
  if (cached) {
    analyticsRangeCache.delete(key);
    analyticsRangeCache.set(key, cached);
    return cached.buckets;
  }

  const buckets = new Map();
  for (const event of analyticsEventHistory) {
    if (event.serverTimeMs >= range.fromMs && event.serverTimeMs < range.toMs) {
      recordAnalyticsEvent(buckets, event);
    }
  }

  analyticsRangeCache.set(key, { ...range, buckets });
  while (analyticsRangeCache.size > maxCachedAnalyticsRanges) {
    analyticsRangeCache.delete(analyticsRangeCache.keys().next().value);
  }
  return buckets;
}

function cacheAnalyticsEvent(event) {
  const cachedEvent = compactAnalyticsEvent(event);
  recordAnalyticsEvent(analyticsBucketsCache, cachedEvent);
  if (!Number.isFinite(cachedEvent.serverTimeMs)) return;

  analyticsEventHistory.push(cachedEvent);
  for (const range of analyticsRangeCache.values()) {
    if (cachedEvent.serverTimeMs >= range.fromMs && cachedEvent.serverTimeMs < range.toMs) {
      recordAnalyticsEvent(range.buckets, cachedEvent);
    }
  }
}

function compactAnalyticsEvent(event) {
  return {
    serverTime: event.serverTime,
    serverTimeMs: Date.parse(event.serverTime),
    slug: event.slug,
    sessionId: event.sessionId,
    visitId: event.visitId,
    type: event.type,
    payload: event.payload,
    elapsedMs: event.elapsedMs,
    clientProfile: event.type === "view_start" ? event.clientProfile : undefined,
    userAgent: event.type === "view_start" ? event.userAgent : undefined,
    botScore: event.botScore,
    botReasons: Array.isArray(event.botReasons) ? event.botReasons.slice(0, 8) : [],
    noiseCategory: event.noiseCategory,
    rateLimited: event.rateLimited === true,
    audit: event.audit === true
  };
}

function recordAnalyticsEvent(analytics, event) {
  const slug = sanitizeSlug(event.slug);
  if (!slug) return;

  const bucket = getAnalyticsBucket(analytics, slug);
  const type = sanitizeEventType(event.type);
  const sessionId = sanitizeSessionId(event.sessionId);
  incrementCounter(bucket.types, type);
  bucket.total += 1;
  bucket.lastEventAt = event.serverTime || bucket.lastEventAt;

  if (event.audit === true) {
    bucket.auditEvents += 1;
    return;
  }
  if (event.rateLimited || Number(event.botScore || 0) >= trafficSuspiciousScore) {
    bucket.suspiciousEvents += 1;
    incrementCounter(bucket.suspiciousBreakdown, analyticsNoiseCategory(event));
    for (const reason of event.botReasons || []) {
      incrementCounter(bucket.suspiciousSignals, cleanText(reason, "", 60));
    }
    return;
  }

  bucket.sampledEvents += 1;
  incrementCounter(bucket.sampledTypes, type);
  if (sessionId) {
    bucket.sessions.add(sessionId);
    if (Number.isFinite(event.elapsedMs)) {
      bucket.sessionElapsedMs.set(sessionId, Math.max(bucket.sessionElapsedMs.get(sessionId) || 0, event.elapsedMs));
    }
    updateSessionIntentSignal(bucket, sessionId, type, event);
    if (type === "view_start") updateSessionProfile(bucket, sessionId, event);
  }

  if (type === "hotspot_focus") {
    incrementCounter(bucket.hotspots, cleanText(event.payload?.label || event.payload?.id || "Bilinmeyen", "Bilinmeyen", 80));
  } else if (type === "navigation_mode_change") {
    const mode = cleanText(event.payload?.mode, "", 24).toLowerCase();
    if (["drone", "human", "step"].includes(mode)) incrementCounter(bucket.navigationModes, mode);
  } else if (type === "navigation_step") {
    const point = event.payload?.pointLabel || event.payload?.pointId;
    if (point) incrementCounter(bucket.navigationPoints, cleanText(point, "Bilinmeyen", 80));
  } else if (type === "navigation_point_dwell") {
    const point = cleanText(event.payload?.pointLabel || event.payload?.pointId, "", 80);
    const rawDuration = Number(event.payload?.durationMs);
    const durationMs = Number.isFinite(rawDuration)
      ? Math.min(maxNavigationDwellSegmentMs, Math.max(0, Math.round(rawDuration)))
      : 0;
    if (point && durationMs >= minNavigationDwellMs) {
      incrementCounter(bucket.navigationPointDwellMs, point, durationMs);
      const viewId = cleanText(event.payload?.viewId, "", 100);
      if (!viewId || rememberNavigationDwellView(bucket, `${point}:${viewId}`)) {
        incrementCounter(bucket.navigationPointDwellViews, point);
      }
    }
  } else if (type === "contact_click") {
    const method = cleanText(event.payload?.method, "", 24).toLowerCase();
    if (["phone", "email"].includes(method)) incrementCounter(bucket.contactMethods, method);
  }
}

function analyticsNoiseCategory(event) {
  const value = cleanText(event.noiseCategory, "", 40).toLowerCase();
  if (["rate_limit", "automated_client", "event_burst", "identity_mismatch", "timing", "sequence", "other"].includes(value)) {
    return value;
  }
  return event.rateLimited ? "rate_limit" : "legacy";
}

function updateSessionIntentSignal(bucket, sessionId, type, event) {
  const signal = bucket.sessionSignals.get(sessionId) || {
    elapsedMs: 0,
    contactClicks: 0,
    shareClicks: 0,
    navigationSteps: 0,
    infoOpens: 0,
    contactOpens: 0,
    interactionEvents: 0,
    fullscreenOpens: 0
  };
  if (Number.isFinite(event.elapsedMs)) signal.elapsedMs = Math.max(signal.elapsedMs, event.elapsedMs);

  if (type === "contact_click") signal.contactClicks += 1;
  else if (type === "share_click") signal.shareClicks += 1;
  else if (type === "navigation_step") signal.navigationSteps += 1;
  else if (type === "info_panel_toggle" && event.payload?.open === true) signal.infoOpens += 1;
  else if (type === "contact_options_toggle" && event.payload?.open === true) signal.contactOpens += 1;
  else if (["viewer_pointer_down", "viewer_orbit", "viewer_zoom", "hotspot_focus"].includes(type)) signal.interactionEvents += 1;
  else if (type === "fullscreen_open") signal.fullscreenOpens += 1;

  bucket.sessionSignals.set(sessionId, signal);
}

function sessionIntentAnalytics(signals) {
  const values = { low: 0, medium: 0, high: 0 };
  for (const signal of signals.values()) incrementCounter(values, sessionIntentLevel(signal));
  return values;
}

function sessionFunnelAnalytics(signals) {
  const funnel = { sessions: 0, engaged: 0, infoViewed: 0, contactOpened: 0, contacted: 0, shared: 0 };
  for (const signal of signals.values()) {
    const contacted = signal.contactClicks > 0;
    const contactOpened = contacted || signal.contactOpens > 0;
    const infoViewed = contactOpened || signal.infoOpens > 0;
    const engaged = infoViewed
      || signal.shareClicks > 0
      || signal.elapsedMs >= 30_000
      || signal.navigationSteps > 0
      || signal.interactionEvents > 0
      || signal.fullscreenOpens > 0;

    funnel.sessions += 1;
    if (engaged) funnel.engaged += 1;
    if (infoViewed) funnel.infoViewed += 1;
    if (contactOpened) funnel.contactOpened += 1;
    if (contacted) funnel.contacted += 1;
    if (signal.shareClicks > 0) funnel.shared += 1;
  }
  return funnel;
}

function sessionIntentLevel(signal) {
  if (signal.contactClicks > 0) return "high";

  let score = signal.shareClicks > 0 ? 2 : 0;
  score += signal.elapsedMs >= 120_000 ? 2 : signal.elapsedMs >= 30_000 ? 1 : 0;
  score += signal.navigationSteps >= 2 ? 2 : signal.navigationSteps > 0 ? 1 : 0;
  if (signal.infoOpens + signal.contactOpens > 0) score += 1;
  if (signal.interactionEvents >= 3) score += 1;
  if (signal.fullscreenOpens > 0) score += 1;
  return score >= 4 ? "high" : score >= 2 ? "medium" : "low";
}

function updateSessionProfile(bucket, sessionId, event) {
  const current = bucket.sessionProfiles.get(sessionId) || {};
  const fallback = createClientProfile(event.userAgent, event.payload?.viewport);
  const profile = normalizeClientProfile(event.clientProfile, fallback);
  const acquisition = acquisitionProfile(event.payload?.acquisition);
  const canSetAcquisition = !current.trafficSource || current.trafficSource === "Bilinmiyor";

  bucket.sessionProfiles.set(sessionId, {
    deviceType: current.deviceType || profile.deviceType,
    browser: current.browser || profile.browser,
    operatingSystem: current.operatingSystem || profile.operatingSystem,
    trafficSource: canSetAcquisition ? acquisition.source : current.trafficSource,
    trafficMedium: canSetAcquisition ? acquisition.medium : current.trafficMedium,
    campaign: current.campaign || acquisition.campaign
  });
}

function acquisitionProfile(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { source: "Bilinmiyor", medium: "Bilinmiyor", campaign: "" };
  }

  const kind = cleanText(value.kind, "", 20).toLowerCase();
  const source = cleanText(value.source, "", 80);
  const medium = cleanText(value.medium, "", 80);
  const campaign = cleanText(value.campaign, "", 80);
  if (kind === "direct") return { source: "Dogrudan", medium: "Direct", campaign: "" };
  if (kind === "referral") {
    const host = source.toLowerCase().replace(/[^a-z0-9.-]/g, "").replace(/^\.+|\.+$/g, "").slice(0, 120);
    return host
      ? { source: `Ref / ${host}`, medium: "Referral", campaign: "" }
      : { source: "Bilinmiyor", medium: "Bilinmiyor", campaign: "" };
  }
  if (kind === "campaign") {
    const campaignSource = source && source !== "unspecified" ? source : "Belirtilmedi";
    return {
      source: `UTM / ${campaignSource}`,
      medium: medium ? `UTM / ${medium}` : "UTM",
      campaign
    };
  }
  return { source: "Bilinmiyor", medium: "Bilinmiyor", campaign: "" };
}

function sessionProfileAnalytics(profiles) {
  const values = {
    deviceTypes: {},
    browsers: {},
    operatingSystems: {},
    trafficSources: {},
    trafficMediums: {},
    campaigns: {}
  };
  for (const profile of profiles.values()) {
    incrementCounter(values.deviceTypes, profile.deviceType);
    incrementCounter(values.browsers, profile.browser);
    incrementCounter(values.operatingSystems, profile.operatingSystem);
    incrementCounter(values.trafficSources, profile.trafficSource);
    incrementCounter(values.trafficMediums, profile.trafficMedium);
    if (profile.campaign) incrementCounter(values.campaigns, profile.campaign);
  }
  return values;
}

function incrementCounter(values, key, amount = 1) {
  if (!key || isUnsafeObjectKey(key)) return;
  const current = Object.prototype.hasOwnProperty.call(values, key) ? Number(values[key]) || 0 : 0;
  values[key] = current + amount;
}

function rememberNavigationDwellView(bucket, key) {
  if (bucket.navigationPointDwellViewIds.has(key)) return false;
  bucket.navigationPointDwellViewIds.add(key);
  if (bucket.navigationPointDwellViewIds.size > maxRecentDwellViewIds) {
    bucket.navigationPointDwellViewIds.delete(bucket.navigationPointDwellViewIds.values().next().value);
  }
  return true;
}

function rankedAnalytics(values, limit) {
  return Object.entries(values)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([label, count]) => ({ label, count }));
}
function navigationPointDwellAnalytics(durations, measuredViews, views) {
  const labels = new Set([...Object.keys(views), ...Object.keys(durations), ...Object.keys(measuredViews)]);
  return Object.fromEntries([...labels].map((label) => {
    const totalMs = Number(durations[label]) || 0;
    const measuredCount = Number(measuredViews[label]) || 0;
    return [label, {
      views: Number(views[label]) || 0,
      measuredViews: measuredCount,
      totalSeconds: Math.round(totalMs / 1000),
      averageSeconds: measuredCount ? Math.round(totalMs / measuredCount / 1000) : 0
    }];
  }));
}
function getAnalyticsBucket(analytics, slug) {
  if (!analytics.has(slug)) {
    analytics.set(slug, {
      total: 0,
      sampledEvents: 0,
      auditEvents: 0,
      types: {},
      sampledTypes: {},
      hotspots: {},
      navigationModes: {},
      navigationPoints: {},
      navigationPointDwellMs: {},
      navigationPointDwellViews: {},
      navigationPointDwellViewIds: new Set(),
      contactMethods: {},
      sessions: new Set(),
      sessionElapsedMs: new Map(),
      sessionProfiles: new Map(),
      sessionSignals: new Map(),
      suspiciousEvents: 0,
      suspiciousBreakdown: {},
      suspiciousSignals: {},
      lastEventAt: null
    });
  }

  return analytics.get(slug);
}

function createEmptyAnalytics() {
  return {
    total: 0,
    sampledEvents: 0,
    auditEvents: 0,
    types: {},
    sampledTypes: {},
    hotspots: {},
    topHotspots: [],
    navigationModes: {},
    navigationPoints: {},
    topNavigationPoints: [],
    navigationPointDwell: {},
    contactMethods: {},
    uniqueSessions: 0,
    profiledSessions: 0,
    deviceTypes: {},
    browsers: {},
    operatingSystems: {},
    trafficSources: {},
    trafficMediums: {},
    campaigns: {},
    intentSignals: { low: 0, medium: 0, high: 0 },
    funnel: { sessions: 0, engaged: 0, infoViewed: 0, contactOpened: 0, contacted: 0, shared: 0 },
    suspiciousEvents: 0,
    suspiciousBreakdown: {},
    suspiciousSignals: {},
    avgEngagedSeconds: 0,
    lastEventAt: null
  };
}

function appendAnalyticsEvent(event) {
  const mutation = eventMutationQueue.then(async () => {
    await dataStore.appendEvent(event);
    cacheAnalyticsEvent(event);
  });
  eventMutationQueue = mutation.catch(() => undefined);
  return mutation;
}

async function appendAuditEvent(event) {
  const auditEvent = {
    ...event,
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    serverTime: new Date().toISOString(),
    botScore: 0,
    audit: true
  };
  await appendAnalyticsEvent(auditEvent);
}
async function handleAdminAuthStatus(request, response) {
  const session = await adminAuth.authenticate(request.headers.cookie);
  if (!session) return sendJson(response, 200, { authenticated: false });
  return sendJson(response, 200, {
    authenticated: true,
    csrfToken: session.csrfToken,
    expiresAt: session.expiresAt
  });
}

async function handleAdminLogin(request, response) {
  let body;
  try {
    body = await readJsonBody(request, 2048);
  } catch {
    return sendJson(response, 400, { message: "Gecersiz giris istegi.", code: "invalid_login_request" });
  }

  const result = await adminAuth.login(body.password, getClientIp(request));
  if (!result.ok) {
    const headers = result.retryAfterSeconds
      ? { "retry-after": String(result.retryAfterSeconds) }
      : {};
    const message = result.status === 429
      ? "Cok fazla basarisiz deneme yapildi. Bir sure sonra tekrar dene."
      : "Sifre hatali.";
    return sendJson(response, result.status, { message, code: result.code }, headers);
  }

  return sendJson(response, 200, {
    authenticated: true,
    csrfToken: result.csrfToken,
    expiresAt: result.expiresAt
  }, {
    "set-cookie": adminSessionCookie(result.token, { secure: isSecureRequest(request) })
  });
}

async function guardAdminRequest(request) {
  const session = await adminAuth.authenticate(request.headers.cookie);
  if (!session) {
    return {
      status: 401,
      code: "admin_auth_required",
      message: "Admin girisi gerekli."
    };
  }

  if (apiWriteMethods.has(request.method) && !adminAuth.verifyCsrf(session, request.headers["x-csrf-token"])) {
    return {
      status: 403,
      code: "admin_csrf_invalid",
      message: "Guvenlik dogrulamasi gecersiz. Sayfayi yenileyip tekrar dene."
    };
  }

  return null;
}

function isSecureRequest(request) {
  const forwardedProtocol = String(getTrustedForwardedHeader(request, "x-forwarded-proto") || "")
    .split(",", 1)[0]
    .trim()
    .toLowerCase();
  return forwardedProtocol === "https" || Boolean(request.socket.encrypted);
}

function guardApiMutation(request, url) {
  if (!apiWriteMethods.has(request.method) || !url.pathname.startsWith("/api/")) return null;

  if (!isSameOriginBrowserRequest(request)) {
    return {
      status: 403,
      code: "cross_origin_blocked",
      message: "Bu API istegi farkli bir kaynaktan gonderilemez."
    };
  }

  if (requiresJsonContentType(request.method, url.pathname) && !hasJsonContentType(request)) {
    return {
      status: 415,
      code: "json_content_type_required",
      message: "Bu API istegi application/json kullanmali."
    };
  }

  return null;
}

function isSameOriginBrowserRequest(request) {
  const fetchSite = String(request.headers["sec-fetch-site"] || "").toLowerCase();
  if (fetchSite === "cross-site") return false;

  const source = request.headers.origin || request.headers.referer;
  if (!source) return true;

  const expectedHost = String(publicOrigin?.host || getTrustedForwardedHeader(request, "x-forwarded-host") || request.headers.host || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  if (!expectedHost) return false;

  try {
    return new URL(String(source)).host.toLowerCase() === expectedHost;
  } catch {
    return false;
  }
}

function requiresJsonContentType(method, pathname) {
  if (method === "POST" && pathname === "/api/events") return true;
  if (method === "POST" && pathname === "/api/admin/auth/login") return true;
  if (method === "POST" && pathname === "/api/admin/viewers") return true;
  return method === "PATCH" && pathname.startsWith("/api/admin/viewers/");
}

function hasJsonContentType(request) {
  return String(request.headers["content-type"] || "")
    .split(";", 1)[0]
    .trim()
    .toLowerCase() === "application/json";
}

async function readJsonBody(request, limit) {
  let body = "";

  for await (const chunk of request) {
    body += chunk;
    if (body.length > limit) {
      throw new Error("Payload cok buyuk.");
    }
  }

  if (!body) return {};
  return JSON.parse(body);
}

function sendJson(response, status, payload, extraHeaders = {}) {
  response.writeHead(status, {
    ...securityHeaders,
    ...extraHeaders,
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(JSON.stringify(payload));
}

function sendDownload(response, body, contentType, fileName) {
  const safeName = String(fileName || "rapor").replace(/[^a-zA-Z0-9._-]/g, "-");
  response.writeHead(200, {
    ...securityHeaders,
    "content-type": contentType,
    "content-disposition": `attachment; filename="${safeName}"`,
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store"
  });
  response.end(body);
}

function sanitizeSlug(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "")
    .slice(0, 80);
}

function sanitizeSessionId(value) {
  return String(value || "")
    .replace(/[^a-zA-Z0-9._:-]/g, "")
    .slice(0, 100);
}

function sanitizeEventType(value) {
  return String(value || "unknown")
    .replace(/[^a-zA-Z0-9_:-]/g, "")
    .slice(0, 64);
}

function sanitizePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return {};
  const clean = sanitizePayloadValue(payload, 0, 40) || {};
  if (clean.acquisition) {
    const acquisition = sanitizeAcquisitionPayload(clean.acquisition);
    if (acquisition) clean.acquisition = acquisition;
    else delete clean.acquisition;
  }
  return clean;
}

function sanitizeAcquisitionPayload(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const kind = cleanText(value.kind, "", 20).toLowerCase();
  if (!["campaign", "referral", "direct"].includes(kind)) return null;
  return {
    kind,
    source: cleanText(value.source, "", 80),
    medium: cleanText(value.medium, "", 80),
    campaign: cleanText(value.campaign, "", 80)
  };
}

function sanitizePayloadValue(value, depth, maxEntries = 20) {
  if (typeof value === "string") return value.slice(0, 500);
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "boolean" || value === null) return value;
  if (depth >= 3 || typeof value !== "object") return undefined;

  if (Array.isArray(value)) {
    return value.slice(0, 20)
      .map((item) => sanitizePayloadValue(item, depth + 1))
      .filter((item) => item !== undefined);
  }

  const clean = {};
  for (const [key, item] of Object.entries(value).slice(0, maxEntries)) {
    const safeKey = key.replace(/[^a-zA-Z0-9_:-]/g, "").slice(0, 60);
    if (!safeKey || isUnsafeObjectKey(safeKey)) continue;
    const safeValue = sanitizePayloadValue(item, depth + 1);
    if (safeValue !== undefined) clean[safeKey] = safeValue;
  }
  return clean;
}

function isUnsafeObjectKey(key) {
  return key === "__proto__" || key === "prototype" || key === "constructor";
}

function getClientIp(request) {
  const forwarded = getTrustedForwardedHeader(request, "x-forwarded-for");
  if (typeof forwarded === "string" && forwarded.trim()) {
    const candidate = normalizeIpAddress(forwarded.split(",")[0]);
    if (isIP(candidate)) return candidate;
  }

  return normalizeIpAddress(request.socket.remoteAddress) || "unknown";
}

function getTrustedForwardedHeader(request, name) {
  if (!isTrustedProxyRequest(request)) return "";
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] || "" : value || "";
}

function isTrustedProxyRequest(request) {
  if (!trustedProxyAddresses.size) return false;
  return trustedProxyAddresses.has(normalizeIpAddress(request.socket.remoteAddress));
}

function hashIp(ip) {
  return analyticsIpHasher(ip);
}
function databaseSslConfig() {
  const mode = String(process.env.DATABASE_SSL || "").trim().toLowerCase();
  if (!mode || mode === "disable" || mode === "false" || mode === "0") return false;
  return { rejectUnauthorized: mode !== "no-verify" };
}