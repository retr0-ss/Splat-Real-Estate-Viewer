// Yuzey tabanli bekleme eventlerini hucrelere gruplayip admin isi haritasi raporu uretir.

export const spatialHeatmapCellSize = 0.75;
export const spatialHeatmapBasis = "scene_surface_v2";

const maxCoordinateIndex = 100_000;
const maxCellsPerEvent = 20;
const maxCellDurationMs = 60_000;
const maxSamplesPerCell = 120;
const defaultMaxReportCells = 320;
const legacyHeatmapBasis = "camera_position_v1";
const acceptedHeatmapBases = new Set([legacyHeatmapBasis, spatialHeatmapBasis]);

// Yalnizca yeni scene_surface_v2 ornekleri kabul edilir; eski kamera-konumu verisi raporu kirletmez.
export function normalizeSpatialDwellPayload(payload) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.cells)) return null;
  const basis = payload.basis === undefined ? legacyHeatmapBasis : String(payload.basis);
  if (!acceptedHeatmapBases.has(basis)) return null;

  const merged = new Map();
  for (const value of payload.cells.slice(0, maxCellsPerEvent)) {
    const cell = normalizeCell(value);
    if (!cell) continue;
    const key = cell.slice(0, 3).join(":");
    const current = merged.get(key);
    if (current) {
      current[3] = Math.min(maxCellDurationMs, current[3] + cell[3]);
      current[4] = Math.min(maxSamplesPerCell, current[4] + cell[4]);
    } else {
      merged.set(key, cell);
    }
  }

  const cells = [...merged.values()];
  return cells.length ? { basis, cellSize: spatialHeatmapCellSize, cells } : null;
}

// Bekleme sureleri ayni yuzey hucresinde toplanir ve en yogun hucreye gore normalize edilir.
export function createSpatialHeatmapReport(events = [], options = {}) {
  const slug = String(options.slug || "");
  const selectedVisitId = String(options.visitId || "");
  const range = options.range || null;
  const maxCells = boundedInteger(options.maxCells, 20, 1000, defaultMaxReportCells);
  const cells = new Map();
  const visits = new Map();
  let totalDurationMs = 0;
  let sampleCount = 0;

  for (const event of events) {
    if (!isEligibleEvent(event, slug, range)) continue;
    const visitId = String(event.visitId || "");
    if (!visitId) continue;
    const payload = normalizeSpatialDwellPayload(event.payload);
    if (!payload || payload.basis !== spatialHeatmapBasis) continue;

    const timestamp = eventTime(event);
    const visit = visits.get(visitId) || {
      visitId,
      startedAtMs: timestamp,
      lastAtMs: timestamp,
      durationMs: 0,
      samples: 0,
      cells: new Set()
    };

    for (const [ix, iy, iz, durationMs, samples] of payload.cells) {
      const key = `${ix}:${iy}:${iz}`;
      visit.durationMs += durationMs;
      visit.samples += samples;
      visit.cells.add(key);

      if (selectedVisitId && visitId !== selectedVisitId) continue;
      const cell = cells.get(key) || {
        x: roundCoordinate(ix * spatialHeatmapCellSize),
        y: roundCoordinate(iy * spatialHeatmapCellSize),
        z: roundCoordinate(iz * spatialHeatmapCellSize),
        durationMs: 0,
        samples: 0,
        visitIds: new Set()
      };
      cell.durationMs += durationMs;
      cell.samples += samples;
      cell.visitIds.add(visitId);
      cells.set(key, cell);
      totalDurationMs += durationMs;
      sampleCount += samples;
    }

    visit.startedAtMs = Math.min(visit.startedAtMs, timestamp);
    visit.lastAtMs = Math.max(visit.lastAtMs, timestamp);
    visits.set(visitId, visit);
  }

  const rankedCells = [...cells.values()].sort((a, b) => b.durationMs - a.durationMs);
  const maximumDurationMs = rankedCells[0]?.durationMs || 0;
  const visitList = [...visits.values()]
    .sort((a, b) => b.lastAtMs - a.lastAtMs)
    .slice(0, 200)
    .map((visit) => ({
      visitId: visit.visitId,
      startedAt: isoDate(visit.startedAtMs),
      lastAt: isoDate(visit.lastAtMs),
      durationMs: visit.durationMs,
      samples: visit.samples,
      cellCount: visit.cells.size
    }));

  return {
    slug,
    basis: spatialHeatmapBasis,
    generatedAt: new Date().toISOString(),
    cellSize: spatialHeatmapCellSize,
    selection: selectedVisitId ? { type: "visit", visitId: selectedVisitId } : { type: "all" },
    totalDurationMs,
    sampleCount,
    trackedVisits: selectedVisitId ? Number(visits.has(selectedVisitId)) : visits.size,
    coverageCells: rankedCells.length,
    visibleCells: Math.min(rankedCells.length, maxCells),
    visits: visitList,
    cells: rankedCells.slice(0, maxCells).map((cell) => ({
      x: cell.x,
      y: cell.y,
      z: cell.z,
      durationMs: cell.durationMs,
      samples: cell.samples,
      visits: cell.visitIds.size,
      intensity: maximumDurationMs ? roundCoordinate(Math.sqrt(cell.durationMs / maximumDurationMs)) : 0
    }))
  };
}

function normalizeCell(value) {
  if (!Array.isArray(value) || value.length < 4) return null;
  const indices = value.slice(0, 3).map((item) => boundedInteger(item, -maxCoordinateIndex, maxCoordinateIndex, null));
  if (indices.some((item) => item === null)) return null;
  const durationMs = boundedInteger(value[3], 100, maxCellDurationMs, null);
  if (durationMs === null) return null;
  const samples = boundedInteger(value[4], 1, maxSamplesPerCell, 1);
  return [...indices, durationMs, samples];
}

function isEligibleEvent(event, slug, range) {
  if (!event || event.type !== "spatial_dwell" || String(event.slug || "") !== slug) return false;
  if (event.audit === true || event.rateLimited === true || Number(event.botScore || 0) >= 4) return false;
  const timestamp = eventTime(event);
  if (!Number.isFinite(timestamp)) return false;
  return !range || (timestamp >= range.fromMs && timestamp < range.toMs);
}

function eventTime(event) {
  const value = Number(event.serverTimeMs);
  return Number.isFinite(value) ? value : Date.parse(event.serverTime);
}

function boundedInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(maximum, Math.max(minimum, Math.round(number))) : fallback;
}

function roundCoordinate(value) {
  return Math.round(value * 1000) / 1000;
}

function isoDate(value) {
  return Number.isFinite(value) ? new Date(value).toISOString() : null;
}