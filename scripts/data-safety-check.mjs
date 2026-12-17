// Bu test scripti, data safety akisinin basari ve hata kosullarini otomatik olarak dogrular.

import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAdminExport } from "../server/adminExport.mjs";
import { atomicWriteFile, createBackupManager } from "../server/dataSafety.mjs";

const root = await mkdtemp(path.join(tmpdir(), "splat-data-safety-"));
const dataDir = path.join(root, "data");
const storageDir = path.join(root, "storage");
const viewersFile = path.join(dataDir, "viewers.json");
const accessFile = path.join(storageDir, "access.json");
const eventsFile = path.join(storageDir, "events.jsonl");
const backupsDir = path.join(storageDir, "backups");

try {
  await mkdir(dataDir, { recursive: true });
  await mkdir(storageDir, { recursive: true });
  await atomicWriteFile(viewersFile, '[{"slug":"test-home","title":"Original"}]\n');
  await atomicWriteFile(accessFile, '{"viewers":{"test-home":{"visits":7}}}\n');
  await atomicWriteFile(eventsFile, '{"slug":"test-home","type":"view_start"}\n');

  const manager = createBackupManager({ viewersFile, accessFile, eventsFile, backupsDir, maxBackups: 3 });
  const backup = await manager.create("manual");
  await atomicWriteFile(viewersFile, '[{"slug":"test-home","title":"Changed"}]\n');
  await atomicWriteFile(accessFile, '{"viewers":{"test-home":{"visits":0}}}\n');
  await manager.restore(backup.id);

  assert.match(await readFile(viewersFile, "utf8"), /Original/);
  assert.equal(JSON.parse(await readFile(accessFile, "utf8")).viewers["test-home"].visits, 7);

  const corrupted = await manager.create("manual");
  await appendFile(path.join(backupsDir, corrupted.id, "events.jsonl"), "corrupt");
  await assert.rejects(manager.validate(corrupted.id), /butunluk/);
  await rm(path.join(backupsDir, corrupted.id), { recursive: true, force: true });

  const automatic = await manager.ensureAutomatic();
  assert.equal((await manager.ensureAutomatic()).id, automatic.id);
  await manager.create("manual");
  await manager.create("manual");
  const rotated = await manager.list();
  assert.ok(rotated.length <= 3);
  const oldest = rotated.at(-1);
  await manager.create("pre-restore", { preserveIds: [oldest.id] });
  const preserved = await manager.list();
  assert.ok(preserved.length <= 3);
  assert.ok(preserved.some((item) => item.id === oldest.id));

  const summary = exportFixture();
  const json = createAdminExport(summary, "json").body;
  const csv = createAdminExport(summary, "csv").body;
  const parsed = JSON.parse(json);
  assert.doesNotMatch(json, /secret-token|person@example\.com|private-note|sessionId|ipHash/);
  assert.equal(parsed.schemaVersion, 2);
  assert.equal(parsed.experiment.groups.viewer.views, 4);
  assert.equal(parsed.portfolios[0].experiment.metricSource, "automatic_viewer");
  assert.match(csv, /experiment_group/);
  assert.match(csv, /"'=SUM\(1,1\)"/);
  assert.ok(csv.startsWith("\uFEFF"));

  console.log("Data safety checks passed: atomic restore, checksum, rotation, privacy export.");
} finally {
  await rm(root, { recursive: true, force: true });
}

function exportFixture() {
  return {
    generatedAt: "2026-07-22T00:00:00.000Z",
    analyticsRange: null,
    totalVisits: 7,
    experimentSummary: {
      ready: false,
      unassignedPortfolios: 0,
      minimums: { trackedPortfolios: 5, views: 20 },
      groups: {
        viewer: {
          portfolios: 1,
          trackedPortfolios: 1,
          views: 4,
          contacts: 1,
          physicalViewings: 2,
          offers: 1,
          soldPortfolios: 0,
          soldWithDuration: 0,
          avgSoldDays: null,
          contactRate: 25,
          physicalViewingRate: 200,
          offerRate: 50,
          saleRate: 0,
          sampleReady: false
        },
        control: {}
      },
      observedDifference: null
    },
    viewers: [{
      slug: "test-home",
      title: "=SUM(1,1)",
      active: true,
      rooms: "2+1",
      size: "90 m2",
      district: "Istanbul",
      priceLabel: "Fiyat gorusmede",
      agency: { name: "Agency" },
      contact: { email: "person@example.com" },
      access: { shareToken: "secret-token" },
      salesPipeline: {
        status: "active",
        experimentGroup: "viewer",
        trackingStartedAt: "2026-07-01",
        physicalViewings: 2,
        offers: 1,
        soldAt: null,
        salePrice: "",
        notes: "private-note"
      },
      salesMetrics: {
        comparisonViews: 4,
        comparisonContacts: 1,
        comparisonSource: "automatic_viewer"
      },
      metrics: { visits: 7, avgEngagedSeconds: 42, suspiciousEvents: 0 },
      analytics: {
        funnel: { sessions: 4, engaged: 3, infoViewed: 2, contactOpened: 1, contacted: 1, shared: 1 },
        sessionId: "raw-session",
        ipHash: "raw-ip"
      }
    }]
  };
}
