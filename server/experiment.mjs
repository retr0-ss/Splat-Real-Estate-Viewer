// Viewer ve kontrol gruplarinin satis deneylerini orneklem korumali olarak hesaplar.

export const experimentGroupLabels = Object.freeze({
  unassigned: "Deneye dahil degil",
  viewer: "3D Viewer",
  control: "Kontrol / standart ilan"
});

const experimentGroups = new Set(Object.keys(experimentGroupLabels));
const salesPipelineStatuses = new Set(["active", "negotiation", "sold", "withdrawn"]);
const maxSalesPipelineCount = 1_000_000;
const minimumTrackedPortfolios = 5;
const minimumViews = 20;

export function normalizeStoredSalesPipeline(value = {}) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const status = salesPipelineStatuses.has(source.status) ? source.status : "active";
  const experimentGroup = experimentGroups.has(source.experimentGroup) ? source.experimentGroup : "unassigned";
  return {
    status,
    experimentGroup,
    experimentAssignedAt: experimentGroup === "unassigned" ? null : cleanIsoTimestamp(source.experimentAssignedAt),
    experimentBaselineSessions: experimentGroup === "viewer" ? cleanStoredCount(source.experimentBaselineSessions) : 0,
    experimentBaselineContacts: experimentGroup === "viewer" ? cleanStoredCount(source.experimentBaselineContacts) : 0,
    manualOnlineViews: experimentGroup === "control" ? cleanStoredCount(source.manualOnlineViews) : 0,
    manualOnlineContacts: experimentGroup === "control" ? cleanStoredCount(source.manualOnlineContacts) : 0,
    trackingStartedAt: cleanDateOnly(source.trackingStartedAt),
    physicalViewings: cleanStoredCount(source.physicalViewings),
    offers: cleanStoredCount(source.offers),
    soldAt: status === "sold" ? cleanDateOnly(source.soldAt) : null,
    salePrice: status === "sold" ? cleanText(source.salePrice, "", 80) : "",
    notes: cleanText(source.notes, "", 800),
    updatedAt: cleanIsoTimestamp(source.updatedAt)
  };
}

export function parseSalesPipelineInput(value, fallback = {}, now = new Date()) {
  const existing = normalizeStoredSalesPipeline(fallback);
  if (value === undefined) return { ok: true, value: existing };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, message: "Satis sureci verisi gecersiz." };
  }

  const status = value.status === undefined ? existing.status : String(value.status);
  if (!salesPipelineStatuses.has(status)) return { ok: false, message: "Gecersiz satis durumu." };
  const experimentGroup = value.experimentGroup === undefined
    ? existing.experimentGroup
    : String(value.experimentGroup);
  if (!experimentGroups.has(experimentGroup)) return { ok: false, message: "Gecersiz deney grubu." };

  const physicalViewings = parseCount(value.physicalViewings, existing.physicalViewings);
  if (!physicalViewings.ok) return physicalViewings;
  const offers = parseCount(value.offers, existing.offers);
  if (!offers.ok) return offers;
  const manualOnlineViews = parseCount(value.manualOnlineViews, existing.manualOnlineViews);
  if (!manualOnlineViews.ok) return manualOnlineViews;
  const manualOnlineContacts = parseCount(value.manualOnlineContacts, existing.manualOnlineContacts);
  if (!manualOnlineContacts.ok) return manualOnlineContacts;

  const trackingStartedAt = parseDate(value.trackingStartedAt, existing.trackingStartedAt, "Takip baslangici");
  if (!trackingStartedAt.ok) return trackingStartedAt;
  const soldAt = parseDate(value.soldAt, existing.soldAt, "Satis tarihi");
  if (!soldAt.ok) return soldAt;
  if (experimentGroup !== "unassigned" && !trackingStartedAt.value) {
    return { ok: false, message: "Deney grubuna atanmis portfoy icin takip baslangici gerekli." };
  }
  if (trackingStartedAt.value && trackingStartedAt.value > utcDateOnly(now)) {
    return { ok: false, message: "Takip baslangici gelecekte olamaz." };
  }
  if (status === "sold" && !soldAt.value) {
    return { ok: false, message: "Satildi durumu icin satis tarihi gerekli." };
  }
  if (trackingStartedAt.value && soldAt.value && soldAt.value < trackingStartedAt.value) {
    return { ok: false, message: "Satis tarihi takip baslangicindan once olamaz." };
  }
  if (experimentGroup === "control" && manualOnlineContacts.value > manualOnlineViews.value) {
    return { ok: false, message: "Kontrol grubu iletisim sayisi goruntuleme sayisindan buyuk olamaz." };
  }

  const experimentChanged = experimentGroup !== existing.experimentGroup
    || trackingStartedAt.value !== existing.trackingStartedAt;
  return {
    ok: true,
    value: {
      status,
      experimentGroup,
      experimentAssignedAt: experimentGroup === "unassigned"
        ? null
        : experimentChanged || !existing.experimentAssignedAt
          ? now.toISOString()
          : existing.experimentAssignedAt,
      experimentBaselineSessions: experimentGroup === "viewer" && !experimentChanged
        ? existing.experimentBaselineSessions
        : 0,
      experimentBaselineContacts: experimentGroup === "viewer" && !experimentChanged
        ? existing.experimentBaselineContacts
        : 0,
      manualOnlineViews: experimentGroup === "control" ? manualOnlineViews.value : 0,
      manualOnlineContacts: experimentGroup === "control" ? manualOnlineContacts.value : 0,
      trackingStartedAt: trackingStartedAt.value,
      physicalViewings: physicalViewings.value,
      offers: offers.value,
      soldAt: status === "sold" ? soldAt.value : null,
      salePrice: status === "sold" ? cleanText(value.salePrice, existing.salePrice, 80) : "",
      notes: value.notes === undefined ? existing.notes : cleanText(value.notes, "", 800),
      updatedAt: now.toISOString()
    }
  };
}

export function applyViewerExperimentBaseline(pipeline, baseline = {}) {
  if (pipeline.experimentGroup !== "viewer") return pipeline;
  pipeline.experimentBaselineSessions = cleanStoredCount(baseline.sessions);
  pipeline.experimentBaselineContacts = cleanStoredCount(baseline.contacts);
  return pipeline;
}

export function needsViewerExperimentBaseline(next, previous = {}) {
  const existing = normalizeStoredSalesPipeline(previous);
  return next.experimentGroup === "viewer"
    && (existing.experimentGroup !== "viewer" || next.trackingStartedAt !== existing.trackingStartedAt);
}

export function createSalesMetrics(pipelineValue, automatic = {}) {
  const pipeline = normalizeStoredSalesPipeline(pipelineValue);
  const onlineSessions = cleanStoredCount(automatic.onlineSessions);
  const contactedSessions = cleanStoredCount(automatic.contactedSessions);
  if (pipeline.experimentGroup === "viewer") {
    return {
      onlineSessions,
      contactedSessions,
      comparisonViews: Math.max(0, onlineSessions - pipeline.experimentBaselineSessions),
      comparisonContacts: Math.max(0, contactedSessions - pipeline.experimentBaselineContacts),
      comparisonSource: "automatic_viewer"
    };
  }
  if (pipeline.experimentGroup === "control") {
    return {
      onlineSessions,
      contactedSessions,
      comparisonViews: pipeline.manualOnlineViews,
      comparisonContacts: pipeline.manualOnlineContacts,
      comparisonSource: "manual_control"
    };
  }
  return {
    onlineSessions,
    contactedSessions,
    comparisonViews: 0,
    comparisonContacts: 0,
    comparisonSource: "excluded"
  };
}

export function createExperimentSummary(viewers, nowMs = Date.now()) {
  const groups = {
    viewer: emptyGroup("viewer"),
    control: emptyGroup("control")
  };
  let unassignedPortfolios = 0;

  for (const viewer of Array.isArray(viewers) ? viewers : []) {
    const pipeline = normalizeStoredSalesPipeline(viewer.salesPipeline);
    if (!groups[pipeline.experimentGroup]) {
      unassignedPortfolios += 1;
      continue;
    }

    const group = groups[pipeline.experimentGroup];
    group.portfolios += 1;
    if (!pipeline.trackingStartedAt) continue;
    group.trackedPortfolios += 1;
    group.views += cleanStoredCount(viewer.salesMetrics?.comparisonViews);
    group.contacts += cleanStoredCount(viewer.salesMetrics?.comparisonContacts);
    group.physicalViewings += pipeline.physicalViewings;
    group.offers += pipeline.offers;
    if (pipeline.status === "sold") {
      group.soldPortfolios += 1;
      const days = trackingDays(pipeline.trackingStartedAt, pipeline.soldAt, nowMs);
      if (days !== null) group.soldDays.push(days);
    }
  }

  const finalized = {
    viewer: finalizeGroup(groups.viewer),
    control: finalizeGroup(groups.control)
  };
  const ready = Object.values(finalized).every((group) => group.sampleReady);
  return {
    minimums: { trackedPortfolios: minimumTrackedPortfolios, views: minimumViews },
    ready,
    unassignedPortfolios,
    groups: finalized,
    observedDifference: ready ? observedDifference(finalized.viewer, finalized.control) : null
  };
}

function emptyGroup(id) {
  return {
    id,
    label: experimentGroupLabels[id],
    portfolios: 0,
    trackedPortfolios: 0,
    views: 0,
    contacts: 0,
    physicalViewings: 0,
    offers: 0,
    soldPortfolios: 0,
    soldDays: []
  };
}

function finalizeGroup(group) {
  const avgSoldDays = group.soldDays.length
    ? Math.round(group.soldDays.reduce((sum, value) => sum + value, 0) / group.soldDays.length)
    : null;
  return {
    id: group.id,
    label: group.label,
    portfolios: group.portfolios,
    trackedPortfolios: group.trackedPortfolios,
    views: group.views,
    contacts: group.contacts,
    physicalViewings: group.physicalViewings,
    offers: group.offers,
    soldPortfolios: group.soldPortfolios,
    soldWithDuration: group.soldDays.length,
    avgSoldDays,
    contactRate: rate(group.contacts, group.views),
    physicalViewingRate: rate(group.physicalViewings, group.contacts),
    offerRate: rate(group.offers, group.physicalViewings),
    saleRate: rate(group.soldPortfolios, group.trackedPortfolios),
    sampleReady: group.trackedPortfolios >= minimumTrackedPortfolios && group.views >= minimumViews
  };
}

function observedDifference(viewer, control) {
  return {
    contactRatePoints: round(viewer.contactRate - control.contactRate),
    saleRatePoints: round(viewer.saleRate - control.saleRate),
    avgSoldDays: viewer.soldWithDuration >= 3 && control.soldWithDuration >= 3
      ? viewer.avgSoldDays - control.avgSoldDays
      : null
  };
}

function rate(numerator, denominator) {
  return denominator > 0 ? round((numerator / denominator) * 100) : 0;
}

function round(value) {
  return Math.round(value * 10) / 10;
}

function trackingDays(startValue, endValue, nowMs) {
  const start = dateOnlyMs(startValue);
  const end = endValue ? dateOnlyMs(endValue) : nowMs;
  return start === null || end === null || end < start ? null : Math.floor((end - start) / 86_400_000);
}

function parseCount(value, fallback) {
  if (value === undefined) return { ok: true, value: fallback };
  const count = Number(value === null || value === "" ? 0 : value);
  return Number.isInteger(count) && count >= 0 && count <= maxSalesPipelineCount
    ? { ok: true, value: count }
    : { ok: false, message: "Sonuc ve deney sayilari 0 ile 1000000 arasinda tam sayi olmali." };
}

function parseDate(value, fallback, label) {
  if (value === undefined) return { ok: true, value: fallback };
  if (value === null || value === "") return { ok: true, value: null };
  const date = cleanDateOnly(value);
  return date ? { ok: true, value: date } : { ok: false, message: label + " gecersiz." };
}

function cleanStoredCount(value) {
  const count = Number(value);
  return Number.isInteger(count) ? Math.min(maxSalesPipelineCount, Math.max(0, count)) : 0;
}

function cleanText(value, fallback, maxLength) {
  const text = String(value ?? fallback ?? "").trim();
  return text.slice(0, maxLength);
}

function cleanDateOnly(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
  if (!match) return null;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.getUTCFullYear() === Number(match[1])
    && date.getUTCMonth() === Number(match[2]) - 1
    && date.getUTCDate() === Number(match[3])
    ? match[0]
    : null;
}

function dateOnlyMs(value) {
  const date = cleanDateOnly(value);
  return date ? Date.parse(`${date}T00:00:00.000Z`) : null;
}

function utcDateOnly(value) {
  return value.toISOString().slice(0, 10);
}

function cleanIsoTimestamp(value) {
  const time = Date.parse(String(value || ""));
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}
