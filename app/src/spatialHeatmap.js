// Gorunen splat yuzeyindeki bekleme noktalarini periyodik analiz eventlerine donusturur.

const cellSize = 0.75;
const heatmapBasis = "scene_surface_v2";
const sampleIntervalMs = 2000;
const flushIntervalMs = 30_000;
const idleTimeoutMs = 60_000;
const maxSampleDurationMs = 4500;
const maxCellsPerEvent = 20;
const movementThresholdSq = 0.0025;

// Ornekleyici kamera merkezini degil, picker tarafindan gorulen splat yuzeyini kaydeder.
export function createSpatialDwellTracker({ viewer, analytics, enabled = true }) {
  if (!enabled || !viewer?.getHeatmapPoint || !analytics?.send) return { dispose() {} };

  const pending = new Map();
  let previousPose = null;
  let lastSampleAt = performance.now();
  let lastActiveAt = lastSampleAt;
  let sampling = false;
  let disposed = false;

  const sample = async () => {
    if (disposed || sampling) return;
    const now = performance.now();
    const durationMs = Math.min(maxSampleDurationMs, Math.max(0, Math.round(now - lastSampleAt)));
    lastSampleAt = now;
    if (document.visibilityState !== "visible") return;

    sampling = true;
    try {
      const pose = normalizePose(await viewer.getHeatmapPoint());
      if (disposed || document.visibilityState !== "visible" || !pose) return;
      if (!previousPose || poseMoved(previousPose, pose)) lastActiveAt = now;
      previousPose = pose;
      if (now - lastActiveAt > idleTimeoutMs || durationMs < 100) return;

      const indices = [pose.attention.x, pose.attention.y, pose.attention.z]
        .map((value) => Math.round(value / cellSize));
      const key = indices.join(":");
      const current = pending.get(key) || [...indices, 0, 0];
      current[3] += durationMs;
      current[4] += 1;
      pending.set(key, current);

      if (pending.size >= maxCellsPerEvent) flush();
    } finally {
      sampling = false;
    }
  };

  const flush = (options = {}) => {
    if (!pending.size) return;
    const cells = [...pending.values()];
    pending.clear();
    for (let index = 0; index < cells.length; index += maxCellsPerEvent) {
      analytics.send("spatial_dwell", {
        basis: heatmapBasis,
        cellSize,
        cells: cells.slice(index, index + maxCellsPerEvent)
      }, options);
    }
  };

  const onVisibilityChange = () => {
    lastSampleAt = performance.now();
    if (document.visibilityState === "hidden") flush({ beacon: true, keepalive: true });
  };

  const sampleTimer = window.setInterval(() => void sample(), sampleIntervalMs);
  const flushTimer = window.setInterval(flush, flushIntervalMs);
  document.addEventListener("visibilitychange", onVisibilityChange);

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      window.clearInterval(sampleTimer);
      window.clearInterval(flushTimer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      flush({ beacon: true, keepalive: true });
    }
  };
}

function normalizePose(value) {
  const position = normalizeVector(value?.position);
  const target = normalizeVector(value?.target);
  const attention = normalizeVector(value?.attention);
  const source = String(value?.source || "");
  return position && target && attention && ["collision", "splat"].includes(source)
    ? { position, target, attention }
    : null;
}

function normalizeVector(value) {
  const vector = {
    x: Number(value?.x),
    y: Number(value?.y),
    z: Number(value?.z)
  };
  return Object.values(vector).every(Number.isFinite) ? vector : null;
}

function poseMoved(previous, current) {
  return distanceSq(previous.position, current.position) >= movementThresholdSq ||
    distanceSq(previous.target, current.target) >= movementThresholdSq;
}

function distanceSq(a, b) {
  const x = a.x - b.x;
  const y = a.y - b.y;
  const z = a.z - b.z;
  return x * x + y * y + z * z;
}