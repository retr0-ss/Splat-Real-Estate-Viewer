// Analiz eventlerinin saklama suresini ve otomatik temizleme politikasini uygular.

const dayMs = 24 * 60 * 60 * 1000;

export function createAnalyticsRetentionPolicy(environment = process.env) {
  return {
    cleanDays: retentionDays(environment.ANALYTICS_CLEAN_RETENTION_DAYS, 730),
    suspiciousDays: retentionDays(environment.ANALYTICS_SUSPICIOUS_RETENTION_DAYS, 90),
    auditDays: retentionDays(environment.ANALYTICS_AUDIT_RETENTION_DAYS, 180)
  };
}

export function analyticsRetentionCategory(event) {
  if (event?.audit === true) return "audit";
  if (event?.rateLimited === true || Number(event?.botScore || 0) >= 4) return "suspicious";
  return "clean";
}

export function analyticsRetentionCutoffs(policy, now = Date.now()) {
  return {
    clean: new Date(now - policy.cleanDays * dayMs).toISOString(),
    suspicious: new Date(now - policy.suspiciousDays * dayMs).toISOString(),
    audit: new Date(now - policy.auditDays * dayMs).toISOString()
  };
}

export function analyticsEventIsExpired(event, policy, now = Date.now()) {
  const timestamp = Date.parse(event?.serverTime || "");
  if (!Number.isFinite(timestamp)) return false;
  const category = analyticsRetentionCategory(event);
  return timestamp < now - policy[`${category}Days`] * dayMs;
}

export function summarizeAnalyticsRetention(events, policy, now = Date.now()) {
  const totals = emptyCategoryCounts();
  const removable = emptyCategoryCounts();
  let invalidTimestamps = 0;

  for (const event of events) {
    const category = analyticsRetentionCategory(event);
    totals[category] += 1;
    if (!Number.isFinite(Date.parse(event?.serverTime || ""))) invalidTimestamps += 1;
    else if (analyticsEventIsExpired(event, policy, now)) removable[category] += 1;
  }

  return createRetentionStatus({
    policy,
    now,
    totals,
    removable,
    invalidTimestamps
  });
}

export function createRetentionStatus({ policy, now, totals, removable, invalidTimestamps = 0 }) {
  return {
    policy: { ...policy },
    calculatedAt: new Date(now).toISOString(),
    cutoffs: analyticsRetentionCutoffs(policy, now),
    totals: { ...totals },
    removable: { ...removable },
    totalEvents: sumCounts(totals),
    removableEvents: sumCounts(removable),
    invalidTimestamps: Math.max(0, Number(invalidTimestamps) || 0)
  };
}

export function emptyCategoryCounts() {
  return { clean: 0, suspicious: 0, audit: 0 };
}

function sumCounts(counts) {
  return Object.values(counts).reduce((sum, value) => sum + Math.max(0, Number(value) || 0), 0);
}

function retentionDays(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(3650, Math.max(7, Math.round(number))) : fallback;
}
