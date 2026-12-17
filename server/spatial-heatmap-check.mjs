// Bu test scripti, spatial heatmap akisinin basari ve hata kosullarini otomatik olarak dogrular.

import assert from "node:assert/strict";
import { createSpatialHeatmapReport, normalizeSpatialDwellPayload } from "./spatialHeatmap.mjs";
import { createHeatmapView, formatHeatmapDuration } from "../app/src/heatmapView.js";

const normalized = normalizeSpatialDwellPayload({
  basis: "scene_surface_v2",
  cellSize: 99,
  cells: [
    [1, 2, 3, 900, 1],
    [1, 2, 3, 600, 2],
    ["bad", 0, 0, 500, 1]
  ]
});
assert.deepEqual(normalized, {
  basis: "scene_surface_v2",
  cellSize: 0.75,
  cells: [[1, 2, 3, 1500, 3]]
});
assert.equal(normalizeSpatialDwellPayload({ cells: [[1, 1, 1, 500, 1]] })?.basis, "camera_position_v1");
assert.equal(normalizeSpatialDwellPayload({ basis: "unknown", cells: [[1, 1, 1, 500, 1]] }), null);

const event = (visitId, serverTime, cells, extra = {}) => ({
  slug: "ev-1",
  visitId,
  serverTime,
  type: "spatial_dwell",
  payload: { basis: "scene_surface_v2", cellSize: 0.75, cells },
  botScore: 0,
  rateLimited: false,
  audit: false,
  ...extra
});

const events = [
  event("visit-a", "2026-08-01T10:00:00.000Z", [[0, 0, 0, 1000, 1], [1, 0, 0, 2000, 2]]),
  event("visit-a", "2026-08-01T10:00:30.000Z", [[0, 0, 0, 3000, 3]]),
  event("visit-b", "2026-08-02T11:00:00.000Z", [[0, 0, 0, 4000, 4]]),
  event("visit-noise", "2026-08-02T11:00:00.000Z", [[9, 9, 9, 9000, 9]], { botScore: 4 }),
  event("visit-preview", "2026-08-02T11:00:00.000Z", [[8, 8, 8, 9000, 9]], { audit: true }),
  { ...event("visit-legacy", "2026-08-02T11:00:00.000Z", [[6, 6, 6, 9000, 9]]), payload: { cells: [[6, 6, 6, 9000, 9]] } },
  { ...event("visit-other", "2026-08-02T11:00:00.000Z", [[7, 7, 7, 9000, 9]]), slug: "ev-2" }
];

const aggregate = createSpatialHeatmapReport(events, { slug: "ev-1" });
assert.equal(aggregate.totalDurationMs, 10_000);
assert.equal(aggregate.sampleCount, 10);
assert.equal(aggregate.trackedVisits, 2);
assert.equal(aggregate.coverageCells, 2);
assert.equal(aggregate.basis, "scene_surface_v2");
assert.deepEqual(aggregate.cells[0], {
  x: 0,
  y: 0,
  z: 0,
  durationMs: 8000,
  samples: 8,
  visits: 2,
  intensity: 1
});

const selected = createSpatialHeatmapReport(events, { slug: "ev-1", visitId: "visit-a" });
assert.equal(selected.totalDurationMs, 6000);
assert.equal(selected.trackedVisits, 1);
assert.equal(selected.cells.length, 2);

const ranged = createSpatialHeatmapReport(events, {
  slug: "ev-1",
  range: {
    fromMs: Date.parse("2026-08-02T00:00:00.000Z"),
    toMs: Date.parse("2026-08-03T00:00:00.000Z")
  }
});
assert.equal(ranged.totalDurationMs, 4000);
assert.equal(ranged.trackedVisits, 1);

const focusedView = createHeatmapView(aggregate, "focus");
assert.equal(focusedView.report.cells.length, 2);
assert.equal(focusedView.hotspots[0].rank, 1);
assert.equal(focusedView.hotspots[0].sharePercent, 80);

const highView = createHeatmapView(aggregate, "high");
assert.equal(highView.report.cells.length, 1);
assert.equal(highView.status, "1 alan gosteriliyor / 2 toplam");
assert.equal(formatHeatmapDuration(3_661_000), "1 sa 1 dk");
assert.equal(formatHeatmapDuration(250), "<1 sn");

console.log("Spatial heatmap checks passed.");