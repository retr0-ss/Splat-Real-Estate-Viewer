// Bu test scripti, experiment akisinin basari ve hata kosullarini otomatik olarak dogrular.

import assert from "node:assert/strict";
import {
  applyViewerExperimentBaseline,
  createExperimentSummary,
  createSalesMetrics,
  needsViewerExperimentBaseline,
  parseSalesPipelineInput
} from "../server/experiment.mjs";

const now = new Date("2026-07-22T12:00:00.000Z");

assert.equal(parseSalesPipelineInput({ experimentGroup: "viewer" }, {}, now).ok, false);
assert.equal(parseSalesPipelineInput({
  experimentGroup: "viewer",
  trackingStartedAt: "2026-07-23"
}, {}, now).ok, false);

const viewerResult = parseSalesPipelineInput({
  status: "active",
  experimentGroup: "viewer",
  trackingStartedAt: "2026-07-22"
}, {}, now);
assert.equal(viewerResult.ok, true);
assert.equal(needsViewerExperimentBaseline(viewerResult.value, {}), true);
applyViewerExperimentBaseline(viewerResult.value, { sessions: 10, contacts: 1 });
assert.deepEqual(createSalesMetrics(viewerResult.value, {
  onlineSessions: 14,
  contactedSessions: 3
}), {
  onlineSessions: 14,
  contactedSessions: 3,
  comparisonViews: 4,
  comparisonContacts: 2,
  comparisonSource: "automatic_viewer"
});

const invalidControl = parseSalesPipelineInput({
  experimentGroup: "control",
  trackingStartedAt: "2026-07-22",
  manualOnlineViews: 2,
  manualOnlineContacts: 3
}, {}, now);
assert.equal(invalidControl.ok, false);

const controlResult = parseSalesPipelineInput({
  experimentGroup: "control",
  trackingStartedAt: "2026-07-22",
  manualOnlineViews: 20,
  manualOnlineContacts: 2
}, {}, now);
assert.equal(controlResult.ok, true);
assert.equal(createSalesMetrics(controlResult.value).comparisonSource, "manual_control");

const viewers = [];
for (let index = 0; index < 5; index += 1) {
  viewers.push(experimentViewer("viewer", index < 4, 20, 4, index));
  viewers.push(experimentViewer("control", index < 3, 20, 2, index));
}
viewers.push({ salesPipeline: { experimentGroup: "unassigned" }, salesMetrics: {} });

const summary = createExperimentSummary(viewers, now.getTime());
assert.equal(summary.ready, true);
assert.equal(summary.unassignedPortfolios, 1);
assert.equal(summary.groups.viewer.trackedPortfolios, 5);
assert.equal(summary.groups.control.trackedPortfolios, 5);
assert.equal(summary.groups.viewer.contactRate, 20);
assert.equal(summary.groups.control.contactRate, 10);
assert.equal(summary.groups.viewer.saleRate, 80);
assert.equal(summary.groups.control.saleRate, 60);
assert.equal(summary.observedDifference.contactRatePoints, 10);
assert.equal(summary.observedDifference.saleRatePoints, 20);
assert.equal(summary.groups.viewer.avgSoldDays, 12);
assert.equal(summary.groups.control.avgSoldDays, 11);
assert.equal(summary.observedDifference.avgSoldDays, 1);

const smallSample = createExperimentSummary(viewers.slice(0, 4), now.getTime());
assert.equal(smallSample.ready, false);
assert.equal(smallSample.observedDifference, null);

console.log("Experiment checks passed: validation, prospective baseline, cohorts and sample guard.");

function experimentViewer(group, sold, views, contacts, index) {
  const startDay = "2026-07-01";
  const soldDay = group === "viewer"
    ? ["2026-07-10", "2026-07-11", "2026-07-14", "2026-07-15"][index] || null
    : ["2026-07-09", "2026-07-12", "2026-07-15"][index] || null;
  return {
    salesPipeline: {
      status: sold ? "sold" : "active",
      experimentGroup: group,
      trackingStartedAt: startDay,
      physicalViewings: group === "viewer" ? 2 : 1,
      offers: 1,
      soldAt: sold ? soldDay : null
    },
    salesMetrics: {
      comparisonViews: views,
      comparisonContacts: contacts
    }
  };
}
