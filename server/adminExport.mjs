// Admin analizlerini kisisel verileri dislayarak CSV ve JSON raporlarina donusturur.

const csvColumns = [
  ["generated_at", (report) => report.generatedAt],
  ["range_from", (report) => report.analyticsRange?.from || ""],
  ["range_to", (report) => report.analyticsRange?.to || ""],
  ["slug", (_, item) => item.slug],
  ["title", (_, item) => item.title],
  ["agency", (_, item) => item.agency],
  ["status", (_, item) => item.sales.status],
  ["experiment_group", (_, item) => item.experiment.group],
  ["experiment_metric_source", (_, item) => item.experiment.metricSource],
  ["comparison_views", (_, item) => item.experiment.views],
  ["comparison_contacts", (_, item) => item.experiment.contacts],
  ["active", (_, item) => item.property.active],
  ["rooms", (_, item) => item.property.rooms],
  ["size", (_, item) => item.property.size],
  ["district", (_, item) => item.property.district],
  ["price_label", (_, item) => item.property.priceLabel],
  ["visits_total", (_, item) => item.traffic.visits],
  ["sessions", (_, item) => item.traffic.sessions],
  ["engaged_sessions", (_, item) => item.traffic.engaged],
  ["info_viewed_sessions", (_, item) => item.traffic.infoViewed],
  ["contact_opened_sessions", (_, item) => item.traffic.contactOpened],
  ["contacted_sessions", (_, item) => item.traffic.contacted],
  ["shared_sessions", (_, item) => item.traffic.shared],
  ["avg_engaged_seconds", (_, item) => item.traffic.avgEngagedSeconds],
  ["suspicious_events", (_, item) => item.traffic.suspiciousEvents],
  ["physical_viewings", (_, item) => item.sales.physicalViewings],
  ["offers", (_, item) => item.sales.offers],
  ["tracking_started_at", (_, item) => item.sales.trackingStartedAt],
  ["sold_at", (_, item) => item.sales.soldAt],
  ["sale_price", (_, item) => item.sales.salePrice],
  ["tracking_days", (_, item) => item.sales.trackingDays]
];

export function createAdminExport(summary, format) {
  const report = aggregateReport(summary);
  const date = report.generatedAt.slice(0, 10);

  if (format === "json") {
    return {
      body: `${JSON.stringify(report, null, 2)}\n`,
      contentType: "application/json; charset=utf-8",
      fileName: `portfoy-raporu-${date}.json`
    };
  }

  if (format !== "csv") throw new Error("Desteklenmeyen rapor formati.");
  const header = csvColumns.map(([name]) => csvCell(name)).join(",");
  const rows = report.portfolios.map((item) => csvColumns.map(([, value]) => csvCell(value(report, item))).join(","));
  return {
    body: `\uFEFF${[header, ...rows].join("\r\n")}\r\n`,
    contentType: "text/csv; charset=utf-8",
    fileName: `portfoy-raporu-${date}.csv`
  };
}

function aggregateReport(summary) {
  return {
    schemaVersion: 2,
    privacy: "aggregate-only; tokens, contact details, notes, IP and raw session identifiers excluded",
    generatedAt: summary.generatedAt,
    analyticsRange: summary.analyticsRange,
    totalVisits: summary.totalVisits,
    experiment: sanitizedExperimentSummary(summary.experimentSummary),
    portfolios: summary.viewers.map((viewer) => {
      const funnel = viewer.analytics?.funnel || {};
      const pipeline = viewer.salesPipeline || {};
      return {
        slug: viewer.slug,
        title: viewer.title || "",
        agency: viewer.agency?.name || "",
        experiment: {
          group: pipeline.experimentGroup || "unassigned",
          metricSource: viewer.salesMetrics?.comparisonSource || "excluded",
          views: nonNegative(viewer.salesMetrics?.comparisonViews),
          contacts: nonNegative(viewer.salesMetrics?.comparisonContacts)
        },
        property: {
          active: Boolean(viewer.active),
          rooms: viewer.rooms || "",
          size: viewer.size || "",
          district: viewer.district || "",
          priceLabel: viewer.priceLabel || ""
        },
        traffic: {
          visits: nonNegative(viewer.metrics?.visits),
          sessions: nonNegative(funnel.sessions),
          engaged: nonNegative(funnel.engaged),
          infoViewed: nonNegative(funnel.infoViewed),
          contactOpened: nonNegative(funnel.contactOpened),
          contacted: nonNegative(funnel.contacted),
          shared: nonNegative(funnel.shared),
          avgEngagedSeconds: nonNegative(viewer.metrics?.avgEngagedSeconds),
          suspiciousEvents: nonNegative(viewer.metrics?.suspiciousEvents)
        },
        sales: {
          status: pipeline.status || "active",
          trackingStartedAt: pipeline.trackingStartedAt || "",
          physicalViewings: nonNegative(pipeline.physicalViewings),
          offers: nonNegative(pipeline.offers),
          soldAt: pipeline.soldAt || "",
          salePrice: pipeline.salePrice || "",
          trackingDays: trackingDays(pipeline)
        }
      };
    })
  };
}

function sanitizedExperimentSummary(value = {}) {
  const groups = value.groups || {};
  return {
    ready: Boolean(value.ready),
    unassignedPortfolios: nonNegative(value.unassignedPortfolios),
    minimums: {
      trackedPortfolios: nonNegative(value.minimums?.trackedPortfolios),
      views: nonNegative(value.minimums?.views)
    },
    groups: {
      viewer: sanitizedExperimentGroup(groups.viewer, "viewer"),
      control: sanitizedExperimentGroup(groups.control, "control")
    },
    observedDifference: value.ready && value.observedDifference ? {
      contactRatePoints: finiteOrNull(value.observedDifference.contactRatePoints),
      saleRatePoints: finiteOrNull(value.observedDifference.saleRatePoints),
      avgSoldDays: finiteOrNull(value.observedDifference.avgSoldDays)
    } : null
  };
}

function sanitizedExperimentGroup(value = {}, id) {
  return {
    id,
    portfolios: nonNegative(value.portfolios),
    trackedPortfolios: nonNegative(value.trackedPortfolios),
    views: nonNegative(value.views),
    contacts: nonNegative(value.contacts),
    physicalViewings: nonNegative(value.physicalViewings),
    offers: nonNegative(value.offers),
    soldPortfolios: nonNegative(value.soldPortfolios),
    soldWithDuration: nonNegative(value.soldWithDuration),
    avgSoldDays: finiteOrNull(value.avgSoldDays),
    contactRate: nonNegative(value.contactRate),
    physicalViewingRate: nonNegative(value.physicalViewingRate),
    offerRate: nonNegative(value.offerRate),
    saleRate: nonNegative(value.saleRate),
    sampleReady: Boolean(value.sampleReady)
  };
}

function finiteOrNull(value) {
  const number = Number(value);
  return value === null || value === "" || !Number.isFinite(number) ? null : number;
}

function trackingDays(pipeline) {
  const start = Date.parse(pipeline.trackingStartedAt || "");
  const end = Date.parse(pipeline.soldAt || "") || Date.now();
  return Number.isFinite(start) && Number.isFinite(end) && end >= start
    ? Math.floor((end - start) / 86_400_000)
    : "";
}

function nonNegative(value) {
  return Math.max(0, Number(value) || 0);
}

function csvCell(value) {
  let text = value == null ? "" : String(value);
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}
