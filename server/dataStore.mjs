// Dosya ve PostgreSQL veri katmanlarini ayni servis arabirimi altinda birlestirir.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import {
  analyticsEventIsExpired,
  analyticsRetentionCategory,
  analyticsRetentionCutoffs,
  createRetentionStatus,
  emptyCategoryCounts,
  summarizeAnalyticsRetention
} from "./analyticsRetention.mjs";
import {
  analyticsEventNeedsPrivacyMigration,
  sanitizeStoredAnalyticsEvent
} from "./analyticsPrivacy.mjs";
import { atomicWriteFile } from "./dataSafety.mjs";

const schemaVersion = 1;
const eventBatchSize = 400;

// Secilen backend burada tek arabirime baglanir; ust katman dosya veya PostgreSQL ayrimini bilmez.
export async function createDataStore(options) {
  const backend = String(options.backend || "file").trim().toLowerCase();
  if (backend === "file") return createFileDataStore(options.files);
  if (backend === "postgres") return createPostgresDataStore(options);
  throw new Error(`Desteklenmeyen veri backend'i: ${backend}`);
}

export function createFileDataStore(files) {
  return {
    backend: "file",
    initialize: async () => undefined,
    ready: async () => ({ backend: "file" }),
    readViewers: () => readViewersFile(files.viewersFile),
    writeViewers: (viewers) => writeViewersFile(files.viewersFile, viewers),
    getAccessState: () => readAccessFile(files.accessFile),
    writeAccessState: (state) => writeAccessFile(files.accessFile, state),
    registerVisit: (slug, visitId, sessionId, maxRecentVisitIds) =>
      registerFileVisit(files.accessFile, slug, visitId, sessionId, maxRecentVisitIds),
    resetAccess: (slug) => resetFileAccess(files.accessFile, slug),
    readEvents: () => readEventsFile(files.eventsFile),
    appendEvent: (event) => appendFile(files.eventsFile, `${JSON.stringify(event)}\n`, "utf8"),
    eventPrivacyStatus: () => fileEventPrivacyStatus(files.eventsFile),
    sanitizeEventPrivacy: () => sanitizeFileEventPrivacy(files.eventsFile),
    getEventRetentionStatus: (policy, now) => fileEventRetentionStatus(files.eventsFile, policy, now),
    pruneEvents: (policy, now) => pruneFileEvents(files.eventsFile, policy, now),
    syncMirrors: async () => undefined,
    importFromFiles: async () => ({ backend: "file", imported: false }),
    verifyAgainstFiles: async () => ({ matches: true, backend: "file" }),
    status: async () => ({ backend: "file" }),
    close: async () => undefined
  };
}

// PostgreSQL modu sema ve migration durumunu dogruladiktan sonra uyumluluk aynalarini korur.
async function createPostgresDataStore(options) {
  const connectionString = String(options.connectionString || "").trim();
  if (!connectionString) {
    throw new Error("PostgreSQL icin DATABASE_URL zorunlu.");
  }

  let Pool;
  try {
    const pg = await import("pg");
    Pool = pg.Pool || pg.default?.Pool;
  } catch (error) {
    const driverError = new Error("PostgreSQL surucusu eksik. Proje klasorunde `npm install` calistir.");
    driverError.code = "POSTGRES_DRIVER_MISSING";
    driverError.cause = error;
    throw driverError;
  }

  const pool = new Pool({
    connectionString,
    max: boundedNumber(options.poolMax, 1, 30, 10),
    idleTimeoutMillis: boundedNumber(options.idleTimeoutMs, 1000, 300_000, 30_000),
    connectionTimeoutMillis: boundedNumber(options.connectionTimeoutMs, 1000, 60_000, 5000),
    ...(options.ssl ? { ssl: options.ssl } : {})
  });
  pool.on("error", (error) => console.error("PostgreSQL idle client error:", error.message));

  const files = options.files;
  const schemaFile = options.schemaFile;

  async function initialize() {
    await pool.query("SELECT 1");
    if (options.applySchema) await applySchema();
    const result = await pool.query(
      "SELECT value FROM splat_app.app_meta WHERE key = 'schema_version'"
    ).catch((error) => {
      if (error?.code === "42P01" || error?.code === "3F000") {
        const schemaError = new Error("PostgreSQL semasi hazir degil. Once `npm run db:schema` calistir.");
        schemaError.code = "DATABASE_SCHEMA_MISSING";
        throw schemaError;
      }
      throw error;
    });
    const version = Number(result.rows[0]?.value?.version || 0);
    if (version !== schemaVersion) {
      throw new Error(`Desteklenmeyen PostgreSQL sema surumu: ${version}`);
    }
  }

  async function applySchema() {
    const sql = await readFile(schemaFile, "utf8");
    await pool.query(sql);
  }

  async function readViewers() {
    const result = await pool.query(
      "SELECT document FROM splat_app.viewers ORDER BY sort_order, slug"
    );
    return result.rows.map((row) => jsonValue(row.document));
  }

  async function writeViewers(viewers) {
    await withTransaction(pool, (client) => replaceViewers(client, viewers));
    await writeViewersFile(files.viewersFile, viewers);
  }

  async function getAccessState() {
    return readPostgresAccessState(pool);
  }

  async function writeAccessState(state) {
    await withTransaction(pool, (client) => replaceAccessState(client, state));
    await writeAccessFile(files.accessFile, state);
  }

  async function registerVisit(slug, visitId, sessionId, maxRecentVisitIds) {
    const counted = await withTransaction(pool, async (client) => {
      const inserted = await client.query(
        `INSERT INTO splat_app.viewer_visits (slug, visit_id, visited_at)
         VALUES ($1, $2, now())
         ON CONFLICT (slug, visit_id) DO NOTHING
         RETURNING visited_at`,
        [slug, visitId]
      );
      if (!inserted.rowCount) return false;

      const visitedAt = inserted.rows[0].visited_at;
      await client.query(
        `INSERT INTO splat_app.viewer_access (slug, visits, last_visit_at)
         VALUES ($1, 1, $2)
         ON CONFLICT (slug) DO UPDATE
         SET visits = splat_app.viewer_access.visits + 1,
             last_visit_at = EXCLUDED.last_visit_at,
             updated_at = now()`,
        [slug, visitedAt]
      );

      if (sessionId) {
        await client.query(
          `INSERT INTO splat_app.viewer_sessions (slug, session_id, first_seen_at)
           VALUES ($1, $2, $3)
           ON CONFLICT (slug, session_id) DO NOTHING`,
          [slug, sessionId, visitedAt]
        );
      }

      await client.query(
        `DELETE FROM splat_app.viewer_visits
         WHERE slug = $1
           AND visit_id IN (
             SELECT visit_id
             FROM splat_app.viewer_visits
             WHERE slug = $1
             ORDER BY visited_at DESC, visit_id DESC
             OFFSET $2
           )`,
        [slug, Math.max(1, Number(maxRecentVisitIds) || 1)]
      );
      return true;
    });

    if (counted) await syncAccessMirror();
    return counted;
  }

  async function resetAccess(slug) {
    await withTransaction(pool, async (client) => {
      await client.query("DELETE FROM splat_app.viewer_visits WHERE slug = $1", [slug]);
      await client.query("DELETE FROM splat_app.viewer_sessions WHERE slug = $1", [slug]);
      await client.query("DELETE FROM splat_app.viewer_access WHERE slug = $1", [slug]);
    });
    await syncAccessMirror();
  }

  async function readEvents() {
    const result = await pool.query(
      "SELECT document FROM splat_app.analytics_events ORDER BY sequence"
    );
    return result.rows.map((row) => jsonValue(row.document));
  }

  async function appendEvent(event) {
    const inserted = await pool.query(eventInsertSql(), [JSON.stringify([event])]);
    if (inserted.rowCount) {
      await appendFile(files.eventsFile, `${JSON.stringify(event)}\n`, "utf8");
    }
  }

  async function eventPrivacyStatus() {
    const result = await pool.query(
      `SELECT count(*) AS raw_user_agent_events
       FROM splat_app.analytics_events
       WHERE user_agent IS NOT NULL OR document ? 'userAgent'`
    );
    return { rawUserAgentEvents: Number(result.rows[0]?.raw_user_agent_events) || 0 };
  }

  async function sanitizeEventPrivacy() {
    const before = await eventPrivacyStatus();
    if (!before.rawUserAgentEvents) return { migratedEvents: 0 };

    await withTransaction(pool, async (client) => {
      const viewStarts = await client.query(
        `SELECT id, document
         FROM splat_app.analytics_events
         WHERE type = 'view_start'
           AND (user_agent IS NOT NULL OR document ? 'userAgent')`
      );
      for (const row of viewStarts.rows) {
        const clean = sanitizeStoredAnalyticsEvent(jsonValue(row.document));
        await client.query(
          `UPDATE splat_app.analytics_events
           SET user_agent = NULL, document = $2::jsonb
           WHERE id = $1`,
          [row.id, JSON.stringify(clean)]
        );
      }
      await client.query(
        `UPDATE splat_app.analytics_events
         SET user_agent = NULL, document = document - 'userAgent'
         WHERE user_agent IS NOT NULL OR document ? 'userAgent'`
      );
    });
    await syncEventsMirror();
    return { migratedEvents: before.rawUserAgentEvents };
  }

  async function getEventRetentionStatus(policy, now = Date.now()) {
    const cutoffs = analyticsRetentionCutoffs(policy, now);
    const result = await pool.query(
      `SELECT
         count(*) FILTER (WHERE NOT audit AND NOT rate_limited AND bot_score < 4) AS total_clean,
         count(*) FILTER (WHERE NOT audit AND (rate_limited OR bot_score >= 4)) AS total_suspicious,
         count(*) FILTER (WHERE audit) AS total_audit,
         count(*) FILTER (
           WHERE NOT audit AND NOT rate_limited AND bot_score < 4 AND server_time < $1::timestamptz
         ) AS removable_clean,
         count(*) FILTER (
           WHERE NOT audit AND (rate_limited OR bot_score >= 4) AND server_time < $2::timestamptz
         ) AS removable_suspicious,
         count(*) FILTER (
           WHERE audit AND server_time < $3::timestamptz
         ) AS removable_audit
       FROM splat_app.analytics_events`,
      [cutoffs.clean, cutoffs.suspicious, cutoffs.audit]
    );
    const row = result.rows[0] || {};
    return createRetentionStatus({
      policy,
      now,
      totals: {
        clean: Number(row.total_clean) || 0,
        suspicious: Number(row.total_suspicious) || 0,
        audit: Number(row.total_audit) || 0
      },
      removable: {
        clean: Number(row.removable_clean) || 0,
        suspicious: Number(row.removable_suspicious) || 0,
        audit: Number(row.removable_audit) || 0
      }
    });
  }

  async function pruneEvents(policy, now = Date.now()) {
    const before = await getEventRetentionStatus(policy, now);
    const cutoffs = analyticsRetentionCutoffs(policy, now);
    const result = await pool.query(
      `DELETE FROM splat_app.analytics_events
       WHERE (NOT audit AND NOT rate_limited AND bot_score < 4 AND server_time < $1::timestamptz)
          OR (NOT audit AND (rate_limited OR bot_score >= 4) AND server_time < $2::timestamptz)
          OR (audit AND server_time < $3::timestamptz)
       RETURNING audit, rate_limited, bot_score`,
      [cutoffs.clean, cutoffs.suspicious, cutoffs.audit]
    );
    const deleted = emptyCategoryCounts();
    for (const row of result.rows) {
      deleted[analyticsRetentionCategory({
        audit: row.audit,
        rateLimited: row.rate_limited,
        botScore: row.bot_score
      })] += 1;
    }
    await syncEventsMirror();
    return {
      before,
      after: await getEventRetentionStatus(policy, now),
      deleted,
      deletedEvents: result.rowCount
    };
  }

  async function syncAccessMirror() {
    await writeAccessFile(files.accessFile, await getAccessState());
  }

  async function syncEventsMirror() {
    await writeEventsFile(files.eventsFile, await readEvents());
  }

  async function syncMirrors() {
    const [viewers, access, events] = await Promise.all([
      readViewers(),
      getAccessState(),
      readEvents()
    ]);
    await Promise.all([
      writeViewersFile(files.viewersFile, viewers),
      writeAccessFile(files.accessFile, access),
      writeEventsFile(files.eventsFile, events)
    ]);
  }

  async function importSnapshot(snapshot, { force = false } = {}) {
    validateSnapshot(snapshot);
    const summary = snapshotSummary(snapshot);

    await withTransaction(pool, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('splat:data-migration'))");
      const counts = await postgresCounts(client);
      if (!force && (counts.viewers || counts.accessViewers || counts.events)) {
        const existsError = new Error("PostgreSQL veri tabani bos degil. Bilincli yeniden aktarim icin --force kullan.");
        existsError.code = "DATABASE_NOT_EMPTY";
        throw existsError;
      }

      await client.query(
        `TRUNCATE TABLE
           splat_app.analytics_events,
           splat_app.viewer_visits,
           splat_app.viewer_sessions,
           splat_app.viewer_access,
           splat_app.viewers
         RESTART IDENTITY`
      );
      await replaceViewers(client, snapshot.viewers);
      await replaceAccessState(client, snapshot.access);
      await replaceEvents(client, snapshot.events);
      await client.query(
        `INSERT INTO splat_app.migration_runs (source_digest, summary)
         VALUES ($1, $2::jsonb)`,
        [summary.digest, JSON.stringify(summary)]
      );
    });

    await syncMirrors();
    const verification = await verifyAgainstSnapshot(snapshot);
    if (!verification.matches) throw new Error("PostgreSQL aktarimi veri esitligi kontrolunden gecemedi.");
    return { backend: "postgres", imported: true, summary, verification };
  }

  async function importFromFiles({ force = true } = {}) {
    return importSnapshot(await readFileSnapshot(files), { force });
  }

  async function verifyAgainstSnapshot(expected) {
    const actual = {
      viewers: await readViewers(),
      access: await getAccessState(),
      events: await readEvents()
    };
    return compareDataSnapshots(expected, actual);
  }

  async function verifyAgainstFiles() {
    return verifyAgainstSnapshot(await readFileSnapshot(files));
  }

  async function status() {
    return { backend: "postgres", schemaVersion, ...(await postgresCounts(pool)) };
  }

  async function ready() {
    await pool.query("SELECT 1");
    return { backend: "postgres" };
  }

  return {
    backend: "postgres",
    initialize,
    ready,
    applySchema,
    readViewers,
    writeViewers,
    getAccessState,
    writeAccessState,
    registerVisit,
    resetAccess,
    readEvents,
    appendEvent,
    eventPrivacyStatus,
    sanitizeEventPrivacy,
    getEventRetentionStatus,
    pruneEvents,
    syncMirrors,
    importSnapshot,
    importFromFiles,
    verifyAgainstFiles,
    status,
    close: () => pool.end()
  };
}

async function replaceViewers(client, viewers) {
  validateViewers(viewers);
  await client.query("SELECT pg_advisory_xact_lock(hashtext('splat:viewers'))");
  const slugs = [];

  for (const [sortOrder, viewer] of viewers.entries()) {
    slugs.push(viewer.slug);
    await client.query(
      `INSERT INTO splat_app.viewers (slug, sort_order, active, title, document)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (slug) DO UPDATE
       SET sort_order = EXCLUDED.sort_order,
           active = EXCLUDED.active,
           title = EXCLUDED.title,
           document = EXCLUDED.document,
           updated_at = now()`,
      [viewer.slug, sortOrder, viewer.active === true, String(viewer.title || ""), JSON.stringify(viewer)]
    );
  }

  await client.query(
    "DELETE FROM splat_app.viewers WHERE NOT (slug = ANY($1::text[]))",
    [slugs]
  );
}

async function replaceAccessState(client, state) {
  validateAccessState(state);
  await client.query("DELETE FROM splat_app.viewer_visits");
  await client.query("DELETE FROM splat_app.viewer_sessions");
  await client.query("DELETE FROM splat_app.viewer_access");

  for (const [slug, entry] of Object.entries(state.viewers)) {
    const viewerExists = await client.query(
      "SELECT 1 FROM splat_app.viewers WHERE slug = $1",
      [slug]
    );
    if (!viewerExists.rowCount) continue;

    await client.query(
      `INSERT INTO splat_app.viewer_access (slug, visits, last_visit_at)
       VALUES ($1, $2, $3)`,
      [slug, Math.max(0, Number(entry.visits) || 0), validDateOrNull(entry.lastVisitAt)]
    );

    for (const [sessionId, firstSeenAt] of Object.entries(entry.sessions || {})) {
      const timestamp = validDateOrNull(firstSeenAt);
      if (!timestamp) continue;
      await client.query(
        `INSERT INTO splat_app.viewer_sessions (slug, session_id, first_seen_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (slug, session_id) DO NOTHING`,
        [slug, sessionId, timestamp]
      );
    }

    for (const [visitId, visitedAt] of Object.entries(entry.visitIds || {})) {
      const timestamp = validDateOrNull(visitedAt);
      if (!timestamp) continue;
      await client.query(
        `INSERT INTO splat_app.viewer_visits (slug, visit_id, visited_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (slug, visit_id) DO NOTHING`,
        [slug, visitId, timestamp]
      );
    }
  }
}

async function replaceEvents(client, events) {
  await client.query("TRUNCATE TABLE splat_app.analytics_events RESTART IDENTITY");
  for (let index = 0; index < events.length; index += eventBatchSize) {
    const batch = events.slice(index, index + eventBatchSize);
    await client.query(eventInsertSql(), [JSON.stringify(batch)]);
  }
}

function eventInsertSql() {
  return `
    INSERT INTO splat_app.analytics_events (
      id, server_time, slug, session_id, visit_id, type, payload,
      client_time, elapsed_ms, ip_hash, user_agent, bot_score,
      rate_limited, audit, document
    )
    SELECT
      event->>'id',
      (event->>'serverTime')::timestamptz,
      event->>'slug',
      NULLIF(event->>'sessionId', ''),
      NULLIF(event->>'visitId', ''),
      event->>'type',
      COALESCE(event->'payload', '{}'::jsonb),
      NULLIF(event->>'clientTime', ''),
      NULLIF(event->>'elapsedMs', '')::integer,
      NULLIF(event->>'ipHash', ''),
      NULLIF(event->>'userAgent', ''),
      COALESCE((event->>'botScore')::integer, 0),
      COALESCE((event->>'rateLimited')::boolean, false),
      COALESCE((event->>'audit')::boolean, false),
      event
    FROM jsonb_array_elements($1::jsonb) AS source(event)
    ON CONFLICT (id) DO NOTHING
    RETURNING id`;
}

async function readPostgresAccessState(executor) {
  const [accessRows, sessionRows, visitRows] = await Promise.all([
    executor.query(
      "SELECT slug, visits, last_visit_at FROM splat_app.viewer_access ORDER BY slug"
    ),
    executor.query(
      "SELECT slug, session_id, first_seen_at FROM splat_app.viewer_sessions ORDER BY slug, first_seen_at, session_id"
    ),
    executor.query(
      "SELECT slug, visit_id, visited_at FROM splat_app.viewer_visits ORDER BY slug, visited_at, visit_id"
    )
  ]);
  const state = { viewers: {} };

  for (const row of accessRows.rows) {
    state.viewers[row.slug] = {
      visits: Number(row.visits) || 0,
      sessions: {},
      lastVisitAt: isoOrNull(row.last_visit_at),
      visitIds: {}
    };
  }
  for (const row of sessionRows.rows) {
    state.viewers[row.slug] ||= { visits: 0, sessions: {}, lastVisitAt: null, visitIds: {} };
    state.viewers[row.slug].sessions[row.session_id] = isoOrNull(row.first_seen_at);
  }
  for (const row of visitRows.rows) {
    state.viewers[row.slug] ||= { visits: 0, sessions: {}, lastVisitAt: null, visitIds: {} };
    state.viewers[row.slug].visitIds[row.visit_id] = isoOrNull(row.visited_at);
  }
  return state;
}

async function postgresCounts(executor) {
  const result = await executor.query(
    `SELECT
       (SELECT count(*) FROM splat_app.viewers) AS viewers,
       (SELECT count(*) FROM splat_app.viewer_access) AS access_viewers,
       (SELECT count(*) FROM splat_app.viewer_sessions) AS sessions,
       (SELECT count(*) FROM splat_app.viewer_visits) AS retained_visit_ids,
       (SELECT count(*) FROM splat_app.analytics_events) AS events,
       (SELECT count(*) FROM splat_app.migration_runs) AS migration_runs`
  );
  const row = result.rows[0] || {};
  return {
    viewers: Number(row.viewers) || 0,
    accessViewers: Number(row.access_viewers) || 0,
    sessions: Number(row.sessions) || 0,
    retainedVisitIds: Number(row.retained_visit_ids) || 0,
    events: Number(row.events) || 0,
    migrationRuns: Number(row.migration_runs) || 0
  };
}

// Birden fazla tabloyu etkileyen degisiklikler hata halinde eksiksiz geri alinir.
async function withTransaction(pool, operation) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function readFileSnapshot(files) {
  const [viewers, access, events] = await Promise.all([
    readViewersFile(files.viewersFile),
    readAccessFile(files.accessFile),
    readEventsFile(files.eventsFile)
  ]);
  const snapshot = { viewers, access, events };
  validateSnapshot(snapshot);
  return snapshot;
}

export function snapshotSummary(snapshot) {
  validateSnapshot(snapshot);
  const viewersDigest = canonicalDigest(snapshot.viewers);
  const accessDigest = canonicalDigest(snapshot.access);
  const eventsDigest = canonicalDigest(snapshot.events);
  return {
    viewers: snapshot.viewers.length,
    accessViewers: Object.keys(snapshot.access.viewers).length,
    events: snapshot.events.length,
    viewersDigest,
    accessDigest,
    eventsDigest,
    digest: canonicalDigest({ viewersDigest, accessDigest, eventsDigest })
  };
}

export function compareDataSnapshots(expected, actual) {
  const expectedSummary = snapshotSummary(expected);
  const actualSummary = snapshotSummary(actual);
  return {
    matches: expectedSummary.digest === actualSummary.digest,
    expected: expectedSummary,
    actual: actualSummary
  };
}

async function readViewersFile(filePath) {
  const raw = await readFile(filePath, "utf8");
  const parsed = JSON.parse(stripBom(raw));
  return Array.isArray(parsed) ? parsed : [parsed];
}

function writeViewersFile(filePath, viewers) {
  validateViewers(viewers);
  return atomicWriteFile(filePath, `${JSON.stringify(viewers, null, 2)}\n`);
}

async function readAccessFile(filePath) {
  try {
    const parsed = JSON.parse(stripBom(await readFile(filePath, "utf8")));
    validateAccessState(parsed);
    return parsed;
  } catch (error) {
    if (error?.code === "ENOENT") return { viewers: {} };
    throw error;
  }
}

function writeAccessFile(filePath, state) {
  validateAccessState(state);
  return atomicWriteFile(filePath, `${JSON.stringify(state, null, 2)}\n`);
}

async function readEventsFile(filePath) {
  const events = [];
  const lines = createInterface({ input: createReadStream(filePath, { encoding: "utf8" }), crlfDelay: Infinity });
  let first = true;
  for await (const line of lines) {
    if (!line.trim()) continue;
    events.push(JSON.parse(first ? stripBom(line) : line));
    first = false;
  }
  return events;
}

function writeEventsFile(filePath, events) {
  const body = events.length ? `${events.map((event) => JSON.stringify(event)).join("\n")}\n` : "";
  return atomicWriteFile(filePath, body);
}

async function fileEventPrivacyStatus(filePath) {
  const events = await readEventsFile(filePath);
  return {
    rawUserAgentEvents: events.filter(analyticsEventNeedsPrivacyMigration).length
  };
}

async function sanitizeFileEventPrivacy(filePath) {
  const events = await readEventsFile(filePath);
  let migratedEvents = 0;
  const cleanEvents = events.map((event) => {
    if (!analyticsEventNeedsPrivacyMigration(event)) return event;
    migratedEvents += 1;
    return sanitizeStoredAnalyticsEvent(event);
  });
  if (migratedEvents) await writeEventsFile(filePath, cleanEvents);
  return { migratedEvents };
}

async function fileEventRetentionStatus(filePath, policy, now = Date.now()) {
  return summarizeAnalyticsRetention(await readEventsFile(filePath), policy, now);
}

async function pruneFileEvents(filePath, policy, now = Date.now()) {
  const events = await readEventsFile(filePath);
  const before = summarizeAnalyticsRetention(events, policy, now);
  const deleted = emptyCategoryCounts();
  const retained = events.filter((event) => {
    if (!analyticsEventIsExpired(event, policy, now)) return true;
    deleted[analyticsRetentionCategory(event)] += 1;
    return false;
  });
  if (retained.length !== events.length) await writeEventsFile(filePath, retained);
  return {
    before,
    after: summarizeAnalyticsRetention(retained, policy, now),
    deleted,
    deletedEvents: events.length - retained.length
  };
}

// Visit kimligi tekrarini engelleyerek her sayfa acilisinin sayaca yalnizca bir kez eklenmesini saglar.
async function registerFileVisit(filePath, slug, visitId, sessionId, maxRecentVisitIds) {
  const state = await readAccessFile(filePath);
  const now = new Date().toISOString();
  state.viewers[slug] ||= { visits: 0, sessions: {}, visitIds: {}, lastVisitAt: null };
  const entry = state.viewers[slug];
  entry.visits = Math.max(0, Number(entry.visits) || 0);
  entry.sessions ||= {};
  entry.visitIds ||= {};
  if (entry.visitIds[visitId]) return false;

  entry.visits += 1;
  entry.visitIds[visitId] = now;
  entry.lastVisitAt = now;
  if (sessionId && !entry.sessions[sessionId]) entry.sessions[sessionId] = now;
  pruneVisitIds(entry.visitIds, maxRecentVisitIds);
  await writeAccessFile(filePath, state);
  return true;
}

async function resetFileAccess(filePath, slug) {
  const state = await readAccessFile(filePath);
  delete state.viewers[slug];
  await writeAccessFile(filePath, state);
}

function pruneVisitIds(visitIds, limit) {
  const maximum = Math.max(1, Number(limit) || 1);
  const entries = Object.entries(visitIds);
  if (entries.length <= maximum) return;
  entries.sort((left, right) => Date.parse(right[1]) - Date.parse(left[1]));
  const keep = new Set(entries.slice(0, maximum).map(([id]) => id));
  for (const id of Object.keys(visitIds)) {
    if (!keep.has(id)) delete visitIds[id];
  }
}

function validateSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") throw new Error("Veri snapshot'i gecersiz.");
  validateViewers(snapshot.viewers);
  validateAccessState(snapshot.access);
  if (!Array.isArray(snapshot.events)) throw new Error("Event snapshot'i gecersiz.");
  for (const event of snapshot.events) {
    if (!event || typeof event !== "object" || Array.isArray(event) || !event.id || !event.serverTime || !event.slug || !event.type) {
      throw new Error("Event snapshot'inda gecersiz kayit var.");
    }
  }
}

function validateViewers(viewers) {
  if (!Array.isArray(viewers)) throw new Error("Viewer verisi dizi olmali.");
  const slugs = new Set();
  for (const viewer of viewers) {
    if (!viewer || typeof viewer !== "object" || !/^[a-z0-9-]{1,80}$/.test(viewer.slug || "") || slugs.has(viewer.slug)) {
      throw new Error("Viewer slug verisi gecersiz.");
    }
    slugs.add(viewer.slug);
  }
}

function validateAccessState(state) {
  if (!state || typeof state !== "object" || Array.isArray(state) || !state.viewers || typeof state.viewers !== "object" || Array.isArray(state.viewers)) {
    throw new Error("Erisim verisi gecersiz.");
  }
}

function canonicalDigest(value) {
  return createHash("sha256").update(canonicalStringify(value)).digest("hex");
}

function canonicalStringify(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function jsonValue(value) {
  return typeof value === "string" ? JSON.parse(value) : value;
}

function isoOrNull(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function validDateOrNull(value) {
  return Number.isFinite(Date.parse(value || "")) ? value : null;
}

function boundedNumber(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : fallback;
}

function stripBom(value) {
  return String(value).replace(/^\uFEFF/, "");
}