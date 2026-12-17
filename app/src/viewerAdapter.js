// Farkli viewer turlerini ortak baslatma, durum ve kapatma arabirimine uyarlar.

const officialViewerPath = "/downloads/supersplat-viewer/index.html";

async function mountFallback(container, property, analytics) {
  const { createFallbackWebglViewer } = await import("./fallbackWebglViewer.js");
  return createFallbackWebglViewer(container, property, analytics);
}

export async function mountViewer(container, property, analytics) {
  container.replaceChildren();
  const config = property.viewer || {};

  if (config.source) {
    return mountOfficialViewer(container, property, analytics);
  }
  if (config.type === "iframe" && config.url) {
    return mountIframeViewer(container, property, analytics);
  }
  return mountFallback(container, property, analytics);
}

function mountOfficialViewer(container, property, analytics) {
  const config = property.viewer || {};
  const viewerUrl = new URL(officialViewerPath, location.origin);
  const token = new URLSearchParams(location.search).get("t") || "";
  const settingsUrl = new URL("/api/viewer-settings/" + encodeURIComponent(property.slug), location.origin);

  if (token) settingsUrl.searchParams.set("t", token);
  viewerUrl.searchParams.set("content", new URL(config.source, location.origin).href);
  viewerUrl.searchParams.set("settings", settingsUrl.href);
  viewerUrl.searchParams.set("lang", "en");

  if (config.posterUrl) viewerUrl.searchParams.set("poster", new URL(config.posterUrl, location.origin).href);
  if (config.collisionUrl) viewerUrl.searchParams.set("collision", new URL(config.collisionUrl, location.origin).href);
  if (config.settings?.quality === "performance") viewerUrl.searchParams.set("budget", "2");

  const iframe = document.createElement("iframe");
  Object.assign(iframe, {
    className: "viewer-frame",
    title: property.title + " 3D viewer",
    src: viewerUrl.href,
    loading: "eager",
    referrerPolicy: "no-referrer",
    allow: "fullscreen; xr-spatial-tracking"
  });
  iframe.setAttribute("allowfullscreen", "true");

  let runtimeProfile = {};
  let settled = false;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const readyTimer = window.setTimeout(() => {
    if (settled) return;
    settled = true;
    rejectReady(new Error("3D sahne zamaninda yuklenemedi."));
  }, 180000);

  const onMessage = (event) => {
    if (event.origin !== location.origin || event.source !== iframe.contentWindow) return;
    if (event.data?.source !== "estate-supersplat-viewer") return;

    if (event.data.type === "ready" && !settled) {
      settled = true;
      runtimeProfile = event.data.payload || {};
      window.clearTimeout(readyTimer);
      resolveReady(runtimeProfile);
    }
    if (event.data.type === "error" && !settled) {
      settled = true;
      window.clearTimeout(readyTimer);
      rejectReady(new Error(event.data.payload?.message || "3D sahne yuklenemedi."));
    }
  };

  window.addEventListener("message", onMessage);
  iframe.addEventListener("load", () => {
    analytics.send("viewer_embed_loaded", { mode: "official-supersplat" });
  }, { once: true });
  iframe.addEventListener("error", () => {
    if (settled) return;
    settled = true;
    window.clearTimeout(readyTimer);
    rejectReady(new Error("3D viewer dosyalari yuklenemedi."));
  }, { once: true });
  container.appendChild(iframe);

  const bridge = () => {
    try {
      return iframe.contentWindow?.estateViewerBridge || null;
    } catch {
      return null;
    }
  };

  return {
    ready,
    focusHotspot() {},
    getRuntimeProfile: () => runtimeProfile,
    getCameraPoint: () => bridge()?.getCameraPoint?.() || null,
    getHeatmapPoint: () => bridge()?.getHeatmapPoint?.() || null,
    setBehaviorHeatmap: (report) => bridge()?.setBehaviorHeatmap?.(report),
    clearBehaviorHeatmap: () => bridge()?.clearBehaviorHeatmap?.(),
    focusBehaviorHeatmapCell: (cell) => bridge()?.focusBehaviorHeatmapCell?.(cell),
    setNavigationPoints: () => bridge()?.reloadSettings?.(),
    dispose() {
      window.clearTimeout(readyTimer);
      window.removeEventListener("message", onMessage);
      iframe.remove();
    }
  };
}

function mountIframeViewer(container, property, analytics) {
  const iframe = document.createElement("iframe");
  Object.assign(iframe, {
    className: "viewer-frame",
    title: property.title + " 3D viewer",
    src: property.viewer.url,
    loading: "eager",
    referrerPolicy: "strict-origin-when-cross-origin",
    allow: "fullscreen; xr-spatial-tracking"
  });
  iframe.setAttribute("allowfullscreen", "true");

  const ready = new Promise((resolve, reject) => {
    iframe.addEventListener("load", resolve, { once: true });
    iframe.addEventListener("error", () => reject(new Error("Harici viewer yuklenemedi.")), { once: true });
  });
  container.appendChild(iframe);
  analytics.send("viewer_embed_loaded", { mode: "iframe" });

  return {
    ready,
    focusHotspot() {},
    getCameraPoint: () => null,
    getHeatmapPoint: () => null,
    setBehaviorHeatmap() {},
    clearBehaviorHeatmap() {},
    focusBehaviorHeatmapCell() {},
    setNavigationPoints() {},
    getRuntimeProfile: () => ({ renderer: "iframe" }),
    dispose: () => iframe.remove()
  };
}
