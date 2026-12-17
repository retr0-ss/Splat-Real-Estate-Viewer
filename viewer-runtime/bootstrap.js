// SuperSplat viewer motorunu portfoy ayarlari, navigasyon ve heatmap koprusuyle baslatir.

import { main } from "./index.js";

const createImage = (url) => {
  const image = new Image();
  image.src = url;
  return image;
};

const url = new URL(location.href);
const posterUrl = url.searchParams.get("poster");
const collisionUrl = url.searchParams.get("collision") ?? url.searchParams.get("voxel");
const settingsUrl = url.searchParams.get("settings") || "./settings.json";
const contentUrl = url.searchParams.get("content") || "./scene.compressed.ply";
const budgetParam = url.searchParams.get("budget");
const budget = budgetParam === null ? undefined : Number(budgetParam);
const config = {
  poster: posterUrl ? createImage(posterUrl) : null,
  skyboxUrl: url.searchParams.get("skybox"),
  collisionUrl,
  contentUrl,
  contents: fetch(contentUrl),
  noui: url.searchParams.has("noui"),
  noanim: url.searchParams.has("noanim"),
  nofx: url.searchParams.has("nofx"),
  hpr: url.searchParams.has("hpr")
    ? ["", "1", "true", "enable"].includes(url.searchParams.get("hpr"))
    : undefined,
  ministats: url.searchParams.has("ministats"),
  colorize: url.searchParams.has("colorize"),
  renderer: url.searchParams.has("webgl") ? "webgl" : "webgpu",
  aa: url.searchParams.has("aa"),
  budget: Number.isFinite(budget) ? budget : undefined,
  heatmap: url.searchParams.has("heatmap"),
  fullload: url.searchParams.has("fullload"),
  debug: url.searchParams.has("debug"),
  lang: url.searchParams.get("lang") || "en"
};

const settings = fetch(settingsUrl).then(async (response) => {
  if (!response.ok) throw new Error("Viewer settings yuklenemedi: " + response.status);
  return response.json();
});

const notifyParent = (type, payload = {}) => {
  if (window.parent === window) return;
  window.parent.postMessage({ source: "estate-supersplat-viewer", type, payload }, location.origin);
};

const vector = (value) => value ? { x: value.x, y: value.y, z: value.z } : null;

// Admin heatmap katmani sahne noktalari uzerine sureye gore renklenen markerlar yerlestirir.
function createBehaviorHeatmap(viewer) {
  const app = viewer?.global?.app;
  if (!app) return { set() {}, clear() {}, focus() {}, dispose() {} };

  const style = document.createElement("style");
  style.textContent = `
    #behaviorHeatmapOverlay {
      position: fixed;
      inset: 0;
      z-index: 2;
      overflow: hidden;
      pointer-events: none;
      isolation: isolate;
    }
    #behaviorHeatmapCanvas,
    #behaviorHeatmapLabels {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
    }
    #behaviorHeatmapCanvas {
      opacity: 0.9;
      filter: saturate(1.14) contrast(1.06);
      mix-blend-mode: screen;
    }
    .behavior-heatmap-hotspot {
      position: absolute;
      display: flex;
      align-items: center;
      gap: 7px;
      min-height: 34px;
      border: 1px solid rgba(var(--hot-color), 0.9);
      border-radius: 6px;
      padding: 5px 9px 5px 6px;
      background: rgba(10, 12, 14, 0.88);
      color: #f7f8f3;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.42), 0 0 20px rgba(var(--hot-color), 0.2);
      transform: translate(-50%, calc(-100% - 13px));
      white-space: nowrap;
      will-change: left, top;
    }
    .behavior-heatmap-hotspot::after {
      content: "";
      width: 8px;
      height: 8px;
      position: absolute;
      left: calc(50% - 4px);
      bottom: -13px;
      border: 2px solid rgb(var(--hot-color));
      border-radius: 50%;
      background: rgba(10, 12, 14, 0.92);
      box-shadow: 0 0 10px rgba(var(--hot-color), 0.86);
    }
    .behavior-heatmap-hotspot > strong {
      width: 22px;
      height: 22px;
      display: grid;
      place-items: center;
      border-radius: 50%;
      background: rgb(var(--hot-color));
      color: #0b0d0e;
      font: 900 11px/1 system-ui, sans-serif;
    }
    .behavior-heatmap-hotspot > span {
      font: 800 11px/1.15 system-ui, sans-serif;
    }
    .behavior-heatmap-hotspot > span small {
      display: block;
      margin-top: 2px;
      color: #b7bdb9;
      font: 700 9px/1.1 system-ui, sans-serif;
    }
  `;
  const overlay = document.createElement("div");
  const densityCanvas = document.createElement("canvas");
  const labelLayer = document.createElement("div");
  overlay.id = "behaviorHeatmapOverlay";
  densityCanvas.id = "behaviorHeatmapCanvas";
  labelLayer.id = "behaviorHeatmapLabels";
  overlay.hidden = true;
  overlay.append(densityCanvas, labelLayer);
  document.head.appendChild(style);
  document.body.appendChild(overlay);

  const context = densityCanvas.getContext("2d", { willReadFrequently: true });
  if (!context) return { set() {}, clear() {}, focus() {}, dispose() {} };

  const palette = Array.from({ length: 256 }, (_, index) => heatColor(index / 255));
  let markers = [];
  let currentCellSize = 0.75;
  let lastSignature = "";
  let lastSelectionKey = "";

  const cameraState = () => {
    const cameraEntity = viewer?.global?.camera;
    const camera = cameraEntity?.camera;
    const cameraPosition = viewer?.cameraManager?.camera?.position || cameraEntity?.getPosition?.();
    const forward = cameraEntity?.forward;
    return camera && cameraPosition && forward ? { camera, cameraPosition, forward } : null;
  };

  const render = (force = false) => {
    if (!markers.length || overlay.hidden) return;
    const state = cameraState();
    if (!state) return;

    const sourceCanvas = app.graphicsDevice.canvas;
    const width = sourceCanvas.clientWidth || window.innerWidth;
    const height = sourceCanvas.clientHeight || window.innerHeight;
    const signature = [
      state.cameraPosition.x,
      state.cameraPosition.y,
      state.cameraPosition.z,
      state.forward.x,
      state.forward.y,
      state.forward.z
    ].map((value) => Number(value).toFixed(3)).join("|") + `|${width}|${height}|${markers.length}`;
    if (!force && signature === lastSignature) return;
    lastSignature = signature;

    const renderScale = width <= 700 ? 0.55 : 0.42;
    const renderWidth = Math.max(1, Math.round(width * renderScale));
    const renderHeight = Math.max(1, Math.round(height * renderScale));
    if (densityCanvas.width !== renderWidth || densityCanvas.height !== renderHeight) {
      densityCanvas.width = renderWidth;
      densityCanvas.height = renderHeight;
    }

    context.clearRect(0, 0, renderWidth, renderHeight);
    context.globalCompositeOperation = "lighter";
    const projected = [];

    for (const marker of markers) {
      const dx = marker.point.x - state.cameraPosition.x;
      const dy = marker.point.y - state.cameraPosition.y;
      const dz = marker.point.z - state.cameraPosition.z;
      const facing = dx * state.forward.x + dy * state.forward.y + dz * state.forward.z;
      if (facing <= 0.02) continue;

      const screen = state.camera.worldToScreen(marker.point);
      if (!Number.isFinite(screen.x) || !Number.isFinite(screen.y) ||
          screen.x < -180 || screen.x > width + 180 || screen.y < -180 || screen.y > height + 180) continue;

      const distance = Math.max(0.25, Math.sqrt(dx * dx + dy * dy + dz * dz));
      const radiusCss = clamp((currentCellSize * 820) / distance, 54, 210) * (0.84 + marker.intensity * 0.52);
      const centerX = screen.x * renderScale;
      const centerY = screen.y * renderScale;
      const radius = radiusCss * renderScale;
      const alpha = 0.12 + marker.intensity * 0.38;
      const gradient = context.createRadialGradient(centerX, centerY, 0, centerX, centerY, radius);
      gradient.addColorStop(0, `rgba(255, 255, 255, ${alpha})`);
      gradient.addColorStop(0.28, `rgba(255, 255, 255, ${alpha * 0.76})`);
      gradient.addColorStop(0.64, `rgba(255, 255, 255, ${alpha * 0.26})`);
      gradient.addColorStop(1, "rgba(255, 255, 255, 0)");
      context.fillStyle = gradient;
      context.fillRect(centerX - radius, centerY - radius, radius * 2, radius * 2);
      projected.push({ marker, x: screen.x, y: screen.y });
    }

    if (projected.length) {
      const image = context.getImageData(0, 0, renderWidth, renderHeight);
      const pixels = image.data;
      let maximumAlpha = 1;
      for (let index = 3; index < pixels.length; index += 4) maximumAlpha = Math.max(maximumAlpha, pixels[index]);
      for (let index = 0; index < pixels.length; index += 4) {
        const raw = pixels[index + 3] / maximumAlpha;
        if (raw < 0.022) {
          pixels[index + 3] = 0;
          continue;
        }
        const density = Math.min(1, Math.pow(raw, 0.72));
        const color = palette[Math.min(255, Math.round(density * 255))];
        pixels[index] = color[0];
        pixels[index + 1] = color[1];
        pixels[index + 2] = color[2];
        pixels[index + 3] = Math.min(222, Math.round(Math.pow(density, 0.66) * 214));
      }
      context.globalCompositeOperation = "source-over";
      context.putImageData(image, 0, 0);
    }

    const occupied = [];
    for (const { marker, x, y } of projected) {
      if (!marker.label) continue;
      const labelX = clamp(x, 64, width - 64);
      const labelY = clamp(y, 58, height - 18);
      const overlaps = occupied.some((point) => Math.hypot(point.x - labelX, point.y - labelY) < 96);
      marker.label.hidden = overlaps;
      if (!overlaps) {
        marker.label.style.left = `${labelX}px`;
        marker.label.style.top = `${labelY}px`;
        occupied.push({ x: labelX, y: labelY });
      }
    }
    for (const marker of markers) {
      if (marker.label && !projected.some((value) => value.marker === marker)) marker.label.hidden = true;
    }
  };

  const update = () => render(false);
  app.on("update", update);

  const focusMarkers = () => {
    const camera = viewer?.cameraManager?.camera;
    if (!camera || !markers.length) return;
    const bounds = markers.reduce((result, marker) => ({
      minX: Math.min(result.minX, marker.point.x),
      minY: Math.min(result.minY, marker.point.y),
      minZ: Math.min(result.minZ, marker.point.z),
      maxX: Math.max(result.maxX, marker.point.x),
      maxY: Math.max(result.maxY, marker.point.y),
      maxZ: Math.max(result.maxZ, marker.point.z)
    }), {
      minX: Infinity,
      minY: Infinity,
      minZ: Infinity,
      maxX: -Infinity,
      maxY: -Infinity,
      maxZ: -Infinity
    });
    const center = camera.position.clone().set(
      (bounds.minX + bounds.maxX) / 2,
      (bounds.minY + bounds.maxY) / 2,
      (bounds.minZ + bounds.maxZ) / 2
    );
    const span = Math.max(
      bounds.maxX - bounds.minX,
      bounds.maxY - bounds.minY,
      bounds.maxZ - bounds.minZ,
      currentCellSize * 2
    );
    const distance = clamp(span * 2.8, 2.5, 500);
    const position = camera.position.clone().set(
      center.x + distance * 0.9,
      center.y + distance * 0.7,
      center.z + distance * 0.9
    );
    camera.look(position, center);
    viewer.cameraManager.snap();
  };

  const focus = (value = {}) => {
    const camera = viewer?.cameraManager?.camera;
    const point = { x: Number(value.x), y: Number(value.y), z: Number(value.z) };
    if (!camera || !Object.values(point).every(Number.isFinite)) return;
    let dx = camera.position.x - point.x;
    let dy = camera.position.y - point.y;
    let dz = camera.position.z - point.z;
    let length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (length < 0.1) {
      dx = 1;
      dy = 0.72;
      dz = 1;
      length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    }
    const distance = clamp(currentCellSize * 7, 2.8, 18);
    const scale = distance / length;
    const center = camera.position.clone().set(point.x, point.y, point.z);
    const position = camera.position.clone().set(
      point.x + dx * scale,
      point.y + dy * scale,
      point.z + dz * scale
    );
    camera.look(position, center);
    viewer.cameraManager.snap();
    lastSignature = "";
    app.renderNextFrame = true;
    requestAnimationFrame(() => render(true));
  };

  const clear = () => {
    markers = [];
    labelLayer.replaceChildren();
    context.clearRect(0, 0, densityCanvas.width, densityCanvas.height);
    overlay.hidden = true;
    lastSignature = "";
    app.renderNextFrame = true;
  };

  const set = (report = {}) => {
    const cells = Array.isArray(report.cells) ? report.cells.slice(0, 320) : [];
    currentCellSize = clamp(Number(report.cellSize) || 0.75, 0.25, 4);
    labelLayer.replaceChildren();
    markers = cells.map((cell, index) => {
      const point = { x: Number(cell.x), y: Number(cell.y), z: Number(cell.z) };
      const intensity = clamp(Number(cell.intensity) || 0.04, 0.04, 1);
      const marker = {
        point,
        intensity,
        durationMs: Math.max(0, Number(cell.durationMs) || 0),
        label: null
      };
      if (index < 5) {
        const label = document.createElement("div");
        const rank = document.createElement("strong");
        const copy = document.createElement("span");
        const duration = document.createElement("small");
        const color = heatColor(intensity);
        label.className = "behavior-heatmap-hotspot";
        label.hidden = true;
        label.style.setProperty("--hot-color", color.join(", "));
        rank.textContent = String(index + 1);
        copy.textContent = `Bolge ${index + 1}`;
        duration.textContent = formatMarkerDuration(marker.durationMs);
        copy.appendChild(duration);
        label.append(rank, copy);
        labelLayer.appendChild(label);
        marker.label = label;
      }
      return marker;
    }).filter((marker) => Object.values(marker.point).every(Number.isFinite));

    overlay.hidden = markers.length === 0;
    lastSignature = "";
    const selectionKey = report.selection?.visitId || "all";
    if (markers.length && selectionKey !== lastSelectionKey) {
      focusMarkers();
      lastSelectionKey = selectionKey;
    }
    app.renderNextFrame = true;
    requestAnimationFrame(() => render(true));
  };

  return {
    set,
    clear,
    focus,
    dispose() {
      app.off("update", update);
      overlay.remove();
      style.remove();
      markers = [];
    }
  };
}

function formatMarkerDuration(value) {
  const milliseconds = Math.max(0, Number(value) || 0);
  const seconds = Math.round(milliseconds / 1000);
  if (milliseconds > 0 && seconds === 0) return "<1 sn";
  if (seconds < 60) return `${seconds} sn`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} dk` : `${Math.floor(minutes / 60)} sa ${minutes % 60} dk`;
}

function heatColor(value) {
  const stops = [
    [0, 38, 132, 255],
    [0.25, 0, 220, 255],
    [0.5, 64, 224, 96],
    [0.75, 255, 214, 36],
    [1, 255, 54, 42]
  ];
  const upperIndex = stops.findIndex(([stop]) => value <= stop);
  if (upperIndex <= 0) return stops[0].slice(1);
  const lower = stops[upperIndex - 1];
  const upper = stops[upperIndex];
  const ratio = (value - lower[0]) / (upper[0] - lower[0]);
  return [1, 2, 3].map((index) => Math.round(lower[index] + (upper[index] - lower[index]) * ratio));
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

// Resmi viewer runtime, portfoy kaynagi ve navigasyon ayarlari hazirlandiktan sonra ana uygulamaya bildirilir.
async function start() {
  try {
    for (const id of ["infoPanelContent", "xrModalContent"]) {
      document.getElementById(id)?.addEventListener("pointerdown", (event) => event.stopPropagation());
    }
    for (const id of ["infoPanelContent", "xrModal"]) {
      document.getElementById(id)?.addEventListener("wheel", (event) => event.stopPropagation());
    }
    if (config.poster) {
      const poster = document.getElementById("poster");
      poster.style.setProperty("--poster-url", "url(" + config.poster.src + ")");
      poster.style.display = "block";
      poster.style.filter = "blur(40px)";
      document.documentElement.style.setProperty("--canvas-opacity", "0");
    }

    const canvas = document.getElementById("application-canvas");
    let viewer;
    window.firstFrame = () => {
      viewer?.global?.events?.fire("inputEvent", "frame");
      notifyParent("ready", {
        renderer: config.renderer,
        hasCollision: Boolean(viewer?.global?.state?.hasCollision)
      });
    };
    viewer = await main(canvas, await settings, config);
    const behaviorHeatmap = createBehaviorHeatmap(viewer);

    window.estateViewerBridge = {
      getCameraPoint() {
        const camera = viewer?.cameraManager?.camera;
        const forward = viewer?.global?.camera?.forward;
        if (!camera || !forward) return null;
        return {
          position: vector(camera.position),
          target: {
            x: camera.position.x + forward.x * camera.distance,
            y: camera.position.y + forward.y * camera.distance,
            z: camera.position.z + forward.z * camera.distance
          },
          fov: camera.fov,
          mode: viewer.global?.state?.cameraMode || "orbit"
        };
      },
      // Isi haritasi icin once carpismayla zemin noktasi, bulunamazsa ekran merkezindeki gorunen splat noktasi secilir.
      async getHeatmapPoint() {
        const camera = viewer?.cameraManager?.camera;
        const cameraEntity = viewer?.global?.camera;
        const forward = cameraEntity?.forward;
        if (!camera || !cameraEntity || !forward) return null;

        const position = vector(camera.position);
        const focus = camera.position.clone();
        camera.calcFocusPoint(focus);
        let attention = null;
        let source = "";

        const collision = viewer?.inputController?.collision;
        if (collision?.queryRay) {
          const farClip = Math.max(1, Number(cameraEntity.camera?.farClip) || 1000);
          const hit = collision.queryRay(
            camera.position.x,
            camera.position.y,
            camera.position.z,
            forward.x,
            forward.y,
            forward.z,
            farClip
          );
          if (hit) {
            attention = vector(hit);
            source = "collision";
          }
        }

        if (!attention && viewer?.picker?.pick) {
          try {
            attention = vector(await viewer.picker.pick(0.5, 0.5));
            if (attention) source = "splat";
          } catch {
            return null;
          }
        }

        if (!attention) return null;
        return {
          position,
          target: vector(focus),
          attention,
          source,
          fov: camera.fov,
          mode: viewer.global?.state?.cameraMode || "orbit"
        };
      },
      setBehaviorHeatmap(report) {
        behaviorHeatmap.set(report);
      },
      clearBehaviorHeatmap() {
        behaviorHeatmap.clear();
      },
      focusBehaviorHeatmapCell(cell) {
        behaviorHeatmap.focus(cell);
      },
      reloadSettings() {
        location.reload();
      }
    };
    window.addEventListener("beforeunload", () => behaviorHeatmap.dispose(), { once: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    notifyParent("error", { message });
    const loadingText = document.getElementById("loadingText");
    if (loadingText) loadingText.textContent = "3D sahne yuklenemedi";
    throw error;
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", start, { once: true });
} else {
  start();
}
