// Frontend ile Node API arasindaki istekleri, hata mesajlarini ve admin oturumunu tek yerde yonetir.

const jsonHeaders = { "content-type": "application/json" };
const viewerPath = (slug) => encodeURIComponent(slug);
let adminCsrfToken = "";

async function request(url, options = {}, errorMessage = "Istek basarisiz") {
  const method = String(options.method || "GET").toUpperCase();
  const headers = { ...(options.headers || {}) };
  const isAdminMutation = url.startsWith("/api/admin/") && !["GET", "HEAD", "OPTIONS"].includes(method);
  const isLogin = url === "/api/admin/auth/login";

  if (isAdminMutation && !isLogin && adminCsrfToken) {
    headers["x-csrf-token"] = adminCsrfToken;
  }

  const response = await fetch(url, {
    ...options,
    method,
    headers,
    credentials: "same-origin"
  });
  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    const error = new Error(payload.message || `${errorMessage} (${response.status})`);
    error.status = response.status;
    error.code = payload.code || "";
    error.retryAfterSeconds = Number(response.headers.get("retry-after") || 0);
    if (response.status === 401 && !isLogin) {
      adminCsrfToken = "";
      window.dispatchEvent(new Event("admin-auth-required"));
    }
    throw error;
  }

  return payload;
}

function sendJson(url, method, payload, errorMessage) {
  return request(url, {
    method,
    headers: jsonHeaders,
    body: JSON.stringify(payload)
  }, errorMessage);
}

function upload(url, file, errorMessage, fallbackType = "application/octet-stream") {
  return request(url, {
    method: "POST",
    headers: {
      "content-type": file.type || fallbackType,
      "x-file-name": file.name
    },
    body: file
  }, errorMessage);
}

export async function getAdminAuthStatus() {
  const payload = await request("/api/admin/auth/status", {}, "Admin oturumu kontrol edilemedi");
  adminCsrfToken = payload.authenticated ? payload.csrfToken || "" : "";
  return payload;
}

export async function loginAdmin(password) {
  const payload = await sendJson("/api/admin/auth/login", "POST", { password }, "Giris yapilamadi");
  adminCsrfToken = payload.csrfToken || "";
  return payload;
}

export async function logoutAdmin() {
  try {
    return await request("/api/admin/auth/logout", { method: "POST" }, "Cikis yapilamadi");
  } finally {
    adminCsrfToken = "";
  }
}

export function getViewerConfig(slug, sessionId, viewerToken = "") {
  const tokenQuery = viewerToken ? `?t=${encodeURIComponent(viewerToken)}` : "";
  return request(`/api/viewers/${viewerPath(slug)}${tokenQuery}`, {
    headers: {
      "x-session-id": sessionId,
      "x-viewer-token": viewerToken
    }
  }, "Viewer yuklenemedi");
}

export function getAdminSummary(range = null) {
  const query = adminRangeQuery(range);
  const suffix = query.size ? `?${query}` : "";
  return request(`/api/admin/summary${suffix}`, {}, "Admin ozeti yuklenemedi");
}

export function getAdminSpatialHeatmap(slug, options = {}) {
  const query = adminRangeQuery(options.range);
  if (options.visitId) query.set("visitId", options.visitId);
  const suffix = query.size ? `?${query}` : "";
  return request(`/api/admin/heatmaps/${viewerPath(slug)}${suffix}`, {}, "Isi haritasi yuklenemedi");
}

export function adminExportUrl(format, range = null) {
  const safeFormat = format === "json" ? "json" : "csv";
  const query = adminRangeQuery(range);
  return `/api/admin/export.${safeFormat}${query.size ? `?${query}` : ""}`;
}

export function createAdminBackup() {
  return request("/api/admin/backups", { method: "POST" }, "Yedek olusturulamadi");
}

export function restoreAdminBackup(id) {
  return request(`/api/admin/backups/${encodeURIComponent(id)}/restore`, { method: "POST" }, "Yedek geri yuklenemedi");
}

export function applyAnalyticsRetention() {
  return request("/api/admin/analytics/retention", { method: "POST" }, "Analitik temizligi uygulanamadi");
}

function adminRangeQuery(range) {
  const query = new URLSearchParams();
  if (range?.from && range?.to) {
    query.set("from", range.from);
    query.set("to", range.to);
  }
  return query;
}

export function createAdminViewer(payload) {
  return sendJson("/api/admin/viewers", "POST", payload, "Viewer olusturulamadi");
}

export function updateAdminViewer(slug, payload) {
  return sendJson(`/api/admin/viewers/${viewerPath(slug)}`, "PATCH", payload, "Viewer guncellenemedi");
}

export function uploadSplatSource(slug, file) {
  return upload(`/api/admin/source-files/${viewerPath(slug)}`, file, "Kaynak dosya yuklenemedi");
}

export function uploadSplatFile(slug, file) {
  return upload(`/api/admin/viewers/${viewerPath(slug)}/upload-splat`, file, "Splat dosyasi yuklenemedi");
}

export function uploadLogoFile(slug, file) {
  return upload(`/api/admin/viewers/${viewerPath(slug)}/upload-logo`, file, "Logo yuklenemedi", "image/png");
}

export function resetViewerAccess(slug) {
  return request(`/api/admin/viewers/${viewerPath(slug)}/reset-access`, { method: "POST" }, "Erisim sayaci sifirlanamadi");
}
