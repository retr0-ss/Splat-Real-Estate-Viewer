// Bu test scripti, traffic privacy akisinin basari ve hata kosullarini otomatik olarak dogrular.

import assert from "node:assert/strict";
import {
  analyticsEventIsExpired,
  createAnalyticsRetentionPolicy,
  summarizeAnalyticsRetention
} from "../server/analyticsRetention.mjs";
import {
  analyticsEventNeedsPrivacyMigration,
  createClientProfile,
  createIpHasher,
  sanitizeStoredAnalyticsEvent
} from "../server/analyticsPrivacy.mjs";
import { createTrafficGuard } from "../server/trafficGuard.mjs";

const chromeUa = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36";
const event = {
  slug: "test-home",
  sessionId: "session-1",
  visitId: "visit-1",
  type: "view_start",
  elapsedMs: 1200
};

const guard = createTrafficGuard({
  maxEvents: 5,
  hardBlockAt: 7,
  burstEvents: 5,
  maxTracked: 100
});
const normalRate = guard.inspectRequest("203.0.113.10", 1000);
const normal = guard.inspectEvent({
  ip: "203.0.113.10",
  userAgent: chromeUa,
  event,
  rate: normalRate,
  now: 1000
});
assert.equal(normal.suspicious, false);
assert.equal(normal.category, "clean");

const bot = guard.inspectEvent({
  ip: "203.0.113.11",
  userAgent: "Googlebot/2.1",
  event: { ...event, sessionId: "bot-session", visitId: "bot-visit" },
  rate: guard.inspectRequest("203.0.113.11", 1000),
  now: 1000
});
assert.equal(bot.suspicious, true);
assert.equal(bot.category, "automated_client");

for (let count = 0; count < 4; count += 1) guard.inspectRequest("203.0.113.10", 1000 + count);
assert.equal(guard.inspectRequest("203.0.113.10", 1010).limited, true);
assert.equal(guard.inspectRequest("203.0.113.10", 1011).blocked, false);
assert.equal(guard.inspectRequest("203.0.113.10", 1012).blocked, true);

const identityMismatch = guard.inspectEvent({
  ip: "203.0.113.12",
  userAgent: chromeUa,
  event: { ...event, sessionId: "other-session" },
  rate: { limited: false },
  now: 2000
});
assert.equal(identityMismatch.suspicious, true);
assert.equal(identityMismatch.category, "identity_mismatch");

const burstGuard = createTrafficGuard({ maxEvents: 100, hardBlockAt: 200, ipBurstEvents: 10 });
let burstRate;
for (let count = 0; count < 11; count += 1) burstRate = burstGuard.inspectRequest("203.0.113.40", 3000 + count);
const rotatingSessionBurst = burstGuard.inspectEvent({
  ip: "203.0.113.40",
  userAgent: chromeUa,
  event: { ...event, sessionId: "rotated-session", visitId: "rotated-visit" },
  rate: burstRate,
  now: 3020
});
assert.equal(rotatingSessionBurst.suspicious, true);
assert.equal(rotatingSessionBurst.category, "event_burst");

const persistentSecret = "test-secret-with-enough-entropy";
const hasher = createIpHasher(persistentSecret);
const firstHash = hasher("203.0.113.25", Date.UTC(2026, 6, 29, 10));
assert.equal(firstHash, hasher("203.0.113.25", Date.UTC(2026, 6, 29, 22)));
assert.equal(
  firstHash,
  createIpHasher(persistentSecret)("203.0.113.25", Date.UTC(2026, 6, 29, 22))
);
assert.notEqual(firstHash, hasher("203.0.113.25", Date.UTC(2026, 6, 30, 1)));
assert.doesNotMatch(firstHash, /203\.0\.113\.25/);

const legacy = {
  ...event,
  id: "legacy-1",
  serverTime: "2026-07-01T00:00:00.000Z",
  payload: { viewport: { width: 390, height: 844 } },
  userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Version/17.0 Mobile/15E148 Safari/604.1"
};
assert.equal(analyticsEventNeedsPrivacyMigration(legacy), true);
const sanitized = sanitizeStoredAnalyticsEvent(legacy);
assert.equal("userAgent" in sanitized, false);
assert.deepEqual(sanitized.clientProfile, {
  deviceType: "mobile",
  browser: "safari",
  operatingSystem: "ios"
});
assert.deepEqual(createClientProfile(chromeUa, { width: 1440 }), {
  deviceType: "desktop",
  browser: "chrome",
  operatingSystem: "windows"
});

const now = Date.UTC(2026, 6, 29);
const policy = createAnalyticsRetentionPolicy({
  ANALYTICS_CLEAN_RETENTION_DAYS: "730",
  ANALYTICS_SUSPICIOUS_RETENTION_DAYS: "90",
  ANALYTICS_AUDIT_RETENTION_DAYS: "180"
});
const retained = { id: "recent", serverTime: "2026-07-28T00:00:00.000Z", botScore: 0 };
const oldClean = { id: "old-clean", serverTime: "2024-07-28T00:00:00.000Z", botScore: 0 };
const oldSuspicious = { id: "old-bot", serverTime: "2026-04-01T00:00:00.000Z", botScore: 4 };
const oldAudit = { id: "old-audit", serverTime: "2026-01-01T00:00:00.000Z", audit: true };
const invalid = { id: "invalid", serverTime: "invalid", botScore: 0 };
const retention = summarizeAnalyticsRetention(
  [retained, oldClean, oldSuspicious, oldAudit, invalid],
  policy,
  now
);
assert.equal(retention.totalEvents, 5);
assert.deepEqual(retention.removable, { clean: 1, suspicious: 1, audit: 1 });
assert.equal(retention.removableEvents, 3);
assert.equal(retention.invalidTimestamps, 1);
assert.equal(analyticsEventIsExpired(invalid, policy, now), false);

console.log("Traffic and privacy checks passed: noise rules, rotating IP hash, UA migration and retention.");
