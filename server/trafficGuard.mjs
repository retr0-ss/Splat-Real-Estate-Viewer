// Bot ve tekrarli trafik gurultusunu siniflandirip analiz ornekleminden ayirir.

const automationPattern = /bot|crawler|spider|headless|selenium|playwright|puppeteer|phantomjs|python|curl|wget|scrapy|httpclient/i;
const bootstrapTypes = new Set([
  "view_start",
  "viewer_ready",
  "viewer_embed_loaded",
  "viewer_script_load_failed",
  "viewer_script_missing_mount"
]);
const suspiciousScore = 4;

export function createTrafficGuard(options = {}) {
  const rateWindowMs = bounded(options.rateWindowMs, 1000, 10 * 60_000, 60_000);
  const maxEvents = bounded(options.maxEvents, 5, 10_000, 140);
  const hardBlockAt = bounded(options.hardBlockAt, maxEvents + 1, 20_000, 220);
  const burstWindowMs = bounded(options.burstWindowMs, 1000, 60_000, 10_000);
  const burstEvents = bounded(options.burstEvents, 5, 1000, 45);
  const ipBurstEvents = bounded(options.ipBurstEvents, 10, 2000, 35);
  const stateTtlMs = bounded(options.stateTtlMs, 60_000, 24 * 60 * 60_000, 30 * 60_000);
  const maxTracked = bounded(options.maxTracked, 100, 100_000, 10_000);
  const ipBuckets = new Map();
  const sessions = new Map();
  const visits = new Map();
  const counters = { limitedRequests: 0, blockedRequests: 0, suspiciousEvents: 0 };
  let lastCleanupAt = 0;

  function inspectRequest(ip, now = Date.now()) {
    cleanup(now);
    const key = String(ip || "unknown");
    const bucket = ipBuckets.get(key) || { start: now, count: 0, burstStartedAt: now, burstCount: 0, touchedAt: now };
    if (now - bucket.start >= rateWindowMs) {
      bucket.start = now;
      bucket.count = 0;
    }
    if (now - bucket.burstStartedAt >= burstWindowMs) {
      bucket.burstStartedAt = now;
      bucket.burstCount = 0;
    }
    bucket.count += 1;
    bucket.burstCount += 1;
    bucket.touchedAt = now;
    ipBuckets.set(key, bucket);

    const limited = bucket.count > maxEvents;
    const blocked = bucket.count > hardBlockAt;
    const burst = bucket.burstCount > ipBurstEvents;
    if (limited) counters.limitedRequests += 1;
    if (blocked) counters.blockedRequests += 1;
    return { limited, blocked, burst, count: bucket.count };
  }

  function inspectEvent({ ip, userAgent, event, rate, now = Date.now() }) {
    cleanup(now);
    const reasons = [];
    let score = 0;
    const add = (reason, points) => {
      if (reasons.includes(reason)) return;
      reasons.push(reason);
      score += points;
    };
    const ua = String(userAgent || "");
    const sessionId = String(event.sessionId || "");
    const visitId = String(event.visitId || "");
    const slug = String(event.slug || "");
    const type = String(event.type || "");
    const elapsedMs = finiteOrNull(event.elapsedMs);

    if (!ua) add("missing_user_agent", 2);
    if (automationPattern.test(ua)) add("automated_client", 4);
    if (rate?.limited) add("rate_limit", 4);
    if (rate?.burst) add("event_burst", 4);
    if (type === "heartbeat" && elapsedMs !== null && elapsedMs < 10_000) {
      add("early_heartbeat", 2);
    }

    const visitOwner = visits.get(visitId);
    if (visitOwner && (visitOwner.sessionId !== sessionId || visitOwner.slug !== slug)) {
      add("visit_identity_mismatch", 4);
    } else if (visitId) {
      visits.set(visitId, { sessionId, slug, touchedAt: now });
    }

    const sessionKey = `${slug}\0${sessionId}\0${String(ip || "unknown")}`;
    const state = sessions.get(sessionKey) || {
      started: false,
      lastElapsedMs: null,
      burstStartedAt: now,
      burstCount: 0,
      lastSignature: "",
      repeatedSignatureCount: 0,
      touchedAt: now
    };

    if (!state.started && !bootstrapTypes.has(type)) add("missing_view_start", 1);
    if (
      elapsedMs !== null &&
      state.lastElapsedMs !== null &&
      elapsedMs + 5000 < state.lastElapsedMs
    ) {
      add("elapsed_regression", 2);
    }

    if (now - state.burstStartedAt >= burstWindowMs) {
      state.burstStartedAt = now;
      state.burstCount = 0;
    }
    state.burstCount += 1;
    if (state.burstCount > burstEvents) add("event_burst", 4);

    const signature = `${type}:${elapsedMs ?? ""}`;
    if (signature === state.lastSignature) state.repeatedSignatureCount += 1;
    else state.repeatedSignatureCount = 1;
    if (state.repeatedSignatureCount >= 4) add("repeated_event", 4);

    if (type === "view_start") state.started = true;
    if (elapsedMs !== null) state.lastElapsedMs = Math.max(state.lastElapsedMs ?? 0, elapsedMs);
    state.lastSignature = signature;
    state.touchedAt = now;
    sessions.set(sessionKey, state);

    const result = {
      score: Math.min(20, score),
      reasons,
      category: trafficCategory(reasons),
      suspicious: score >= suspiciousScore
    };
    if (result.suspicious) counters.suspiciousEvents += 1;
    return result;
  }

  function status() {
    return {
      ...counters,
      trackedIps: ipBuckets.size,
      trackedSessions: sessions.size,
      trackedVisits: visits.size
    };
  }

  function cleanup(now) {
    if (now - lastCleanupAt < 30_000 && ipBuckets.size + sessions.size + visits.size <= maxTracked) return;
    lastCleanupAt = now;
    pruneMap(ipBuckets, now, stateTtlMs, maxTracked);
    pruneMap(sessions, now, stateTtlMs, maxTracked);
    pruneMap(visits, now, stateTtlMs, maxTracked);
  }

  return { inspectRequest, inspectEvent, status };
}

export function trafficCategory(reasons = []) {
  if (reasons.includes("rate_limit")) return "rate_limit";
  if (reasons.includes("automated_client")) return "automated_client";
  if (reasons.includes("event_burst") || reasons.includes("repeated_event")) return "event_burst";
  if (reasons.includes("visit_identity_mismatch")) return "identity_mismatch";
  if (reasons.includes("elapsed_regression") || reasons.includes("early_heartbeat")) return "timing";
  if (reasons.includes("missing_view_start")) return "sequence";
  return reasons.length ? "other" : "clean";
}

function pruneMap(map, now, ttl, maximum) {
  for (const [key, value] of map) {
    if (now - Number(value.touchedAt || value.start || 0) > ttl) map.delete(key);
  }
  while (map.size > maximum) map.delete(map.keys().next().value);
}

function finiteOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function bounded(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : fallback;
}

export const trafficSuspiciousScore = suspiciousScore;
