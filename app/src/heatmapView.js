// Admin panelindeki uzamsal isi haritasinin gorunum modelini ve renk yogunluklarini hesaplar.

const modeConfig = Object.freeze({
  all: { minimumIntensity: 0, maximumCells: 320 },
  focus: { minimumIntensity: 0.12, maximumCells: 96 },
  high: { minimumIntensity: 0.55, maximumCells: 24 }
});

export function createHeatmapView(report = {}, requestedMode = "focus") {
  const mode = modeConfig[requestedMode] ? requestedMode : "focus";
  const config = modeConfig[mode];
  const sourceCells = (Array.isArray(report.cells) ? report.cells : [])
    .map(normalizeCell)
    .filter(Boolean)
    .sort((left, right) => right.durationMs - left.durationMs);

  let cells = sourceCells
    .filter((cell) => cell.intensity >= config.minimumIntensity)
    .slice(0, config.maximumCells);
  if (!cells.length && sourceCells.length) cells = sourceCells.slice(0, 1);

  const totalDurationMs = Math.max(0, Number(report.totalDurationMs) || 0);
  const hotspots = cells.slice(0, 5).map((cell, index) => ({
    rank: index + 1,
    cellIndex: index,
    durationMs: cell.durationMs,
    visits: cell.visits,
    sharePercent: totalDurationMs
      ? Math.min(100, Math.max(0, Math.round((cell.durationMs / totalDurationMs) * 100)))
      : 0
  }));

  return {
    mode,
    report: {
      ...report,
      cells,
      visibleCells: cells.length
    },
    hotspots,
    status: sourceCells.length
      ? `${cells.length} alan gosteriliyor / ${sourceCells.length} toplam`
      : "Bu aralikta konum verisi yok"
  };
}

export function formatHeatmapDuration(value) {
  const milliseconds = Math.max(0, Number(value) || 0);
  const seconds = Math.round(milliseconds / 1000);
  if (milliseconds > 0 && seconds === 0) return "<1 sn";
  if (seconds < 60) return `${seconds} sn`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    const remainder = seconds % 60;
    return remainder ? `${minutes} dk ${remainder} sn` : `${minutes} dk`;
  }
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder ? `${hours} sa ${remainder} dk` : `${hours} sa`;
}

function normalizeCell(cell) {
  if (!cell || typeof cell !== "object") return null;
  const x = Number(cell.x);
  const y = Number(cell.y);
  const z = Number(cell.z);
  if (![x, y, z].every(Number.isFinite)) return null;
  return {
    ...cell,
    x,
    y,
    z,
    durationMs: Math.max(0, Number(cell.durationMs) || 0),
    visits: Math.max(0, Math.round(Number(cell.visits) || 0)),
    intensity: Math.min(1, Math.max(0, Number(cell.intensity) || 0))
  };
}
