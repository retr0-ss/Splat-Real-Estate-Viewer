// Bu test scripti, data store akisinin basari ve hata kosullarini otomatik olarak dogrular.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareDataSnapshots,
  createDataStore,
  readFileSnapshot,
  snapshotSummary
} from "./dataStore.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporaryDir = await mkdtemp(path.join(os.tmpdir(), "splat-data-store-"));
const files = {
  viewersFile: path.join(temporaryDir, "viewers.json"),
  accessFile: path.join(temporaryDir, "access.json"),
  eventsFile: path.join(temporaryDir, "events.jsonl")
};
const viewers = [
  { slug: "test-viewer", active: true, title: "Test Viewer", access: { shareToken: "token" } }
];
const access = {
  viewers: {
    "test-viewer": {
      visits: 5,
      sessions: { "session-old": "2026-01-01T00:00:00.000Z" },
      visitIds: { "visit-old": "2026-01-01T00:00:00.000Z" },
      lastVisitAt: "2026-01-01T00:00:00.000Z"
    }
  }
};
const firstEvent = {
  id: "event-1",
  serverTime: "2026-01-01T00:00:00.000Z",
  slug: "test-viewer",
  sessionId: "session-old",
  visitId: "visit-old",
  type: "view_start",
  payload: { visible: true },
  botScore: 0,
  rateLimited: false,
  audit: false,
  userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0 Safari/537.36"
};

try {
  await writeFile(files.viewersFile, `${JSON.stringify(viewers, null, 2)}\n`);
  await writeFile(files.accessFile, `${JSON.stringify(access, null, 2)}\n`);
  await writeFile(files.eventsFile, `${JSON.stringify(firstEvent)}\n`);

  const store = await createDataStore({ backend: "file", files });
  await store.initialize();
  assert.deepEqual(await store.readViewers(), viewers);
  assert.equal((await store.getAccessState()).viewers["test-viewer"].visits, 5);
  assert.equal((await store.readEvents()).length, 1);
  assert.equal((await store.eventPrivacyStatus()).rawUserAgentEvents, 1);
  assert.equal((await store.sanitizeEventPrivacy()).migratedEvents, 1);
  const sanitizedFirstEvent = (await store.readEvents())[0];
  assert.equal("userAgent" in sanitizedFirstEvent, false);
  assert.equal(sanitizedFirstEvent.clientProfile.browser, "chrome");

  assert.equal(await store.registerVisit("test-viewer", "visit-old", "session-old", 2), false);
  assert.equal(await store.registerVisit("test-viewer", "visit-new-1", "session-new", 2), true);
  assert.equal(await store.registerVisit("test-viewer", "visit-new-2", "session-new", 2), true);
  assert.equal(await store.registerVisit("test-viewer", "visit-new-3", "session-new", 2), true);
  const updatedAccess = await store.getAccessState();
  assert.equal(updatedAccess.viewers["test-viewer"].visits, 8);
  assert.equal(Object.keys(updatedAccess.viewers["test-viewer"].visitIds).length, 2);
  assert.ok(updatedAccess.viewers["test-viewer"].sessions["session-new"]);

  const secondEvent = { ...sanitizedFirstEvent, id: "event-2", type: "heartbeat" };
  await store.appendEvent(secondEvent);
  assert.equal((await store.readEvents()).length, 2);

  const snapshot = await readFileSnapshot(files);
  const reordered = {
    events: snapshot.events.map((event) => ({ type: event.type, ...event })),
    access: { viewers: { ...snapshot.access.viewers } },
    viewers: snapshot.viewers.map((viewer) => ({ title: viewer.title, ...viewer }))
  };
  assert.equal(snapshotSummary(snapshot).digest, snapshotSummary(reordered).digest);
  assert.equal(compareDataSnapshots(snapshot, reordered).matches, true);
  const changed = structuredClone(snapshot);
  changed.access.viewers["test-viewer"].visits += 1;
  assert.equal(compareDataSnapshots(snapshot, changed).matches, false);

  const retentionPolicy = { cleanDays: 90, suspiciousDays: 30, auditDays: 60 };
  const retentionNow = Date.UTC(2027, 0, 1);
  assert.equal((await store.getEventRetentionStatus(retentionPolicy, retentionNow)).removableEvents, 2);
  const pruned = await store.pruneEvents(retentionPolicy, retentionNow);
  assert.equal(pruned.deletedEvents, 2);
  assert.equal((await store.readEvents()).length, 0);

  await store.resetAccess("test-viewer");
  assert.equal((await store.getAccessState()).viewers["test-viewer"], undefined);

  const schema = await readFile(path.join(rootDir, "server", "database-schema.sql"), "utf8");
  for (const required of [
    "CREATE TABLE IF NOT EXISTS splat_app.viewers",
    "CREATE TABLE IF NOT EXISTS splat_app.viewer_access",
    "CREATE TABLE IF NOT EXISTS splat_app.viewer_sessions",
    "CREATE TABLE IF NOT EXISTS splat_app.viewer_visits",
    "CREATE TABLE IF NOT EXISTS splat_app.analytics_events",
    "analytics_events_sample_idx",
    "BEGIN;",
    "COMMIT;"
  ]) {
    assert.ok(schema.includes(required), `Schema missing: ${required}`);
  }

  console.log("Data store checks passed: file backend, privacy migration, retention, visits, snapshots and PostgreSQL schema.");
} finally {
  await rm(temporaryDir, { recursive: true, force: true });
}