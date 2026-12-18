/**
 * Postgres persistence for RNZ telemetry (Vercel Postgres / Neon).
 * Set POSTGRES_URL in Vercel. Falls back gracefully when unset.
 */

let schemaReady = false;
let orgBootstrapDone = false;

/** @type {Map<string, { id: number, slug: string, name: string }> | null} */
let memoryOrgByHash = null;

function parseOrgTokensEnv() {
  const raw = process.env.ORG_TOKENS;
  if (!raw || !String(raw).trim()) return null;
  try {
    const parsed = JSON.parse(String(raw));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    /* ignore */
  }
  return null;
}

function buildMemoryOrgRegistry() {
  const { hashToken } = require('./org-auth');
  /** @type {Map<string, { id: number, slug: string, name: string }>} */
  const byHash = new Map();
  let nextId = 1;
  const fromJson = parseOrgTokensEnv();
  if (fromJson) {
    for (const [slug, token] of Object.entries(fromJson)) {
      const plain = String(token ?? '').trim();
      if (!plain) continue;
      const id = slug === 'default' ? 1 : ++nextId;
      const entry = {
        id: slug === 'default' ? 1 : id,
        slug: String(slug),
        name: String(slug).replace(/-/g, ' '),
      };
      byHash.set(hashToken(plain), entry);
      if (slug === 'default') nextId = Math.max(nextId, 1);
    }
  }
  const legacy = String(process.env.INGEST_TOKEN || '').trim();
  if (legacy && !byHash.size) {
    byHash.set(hashToken(legacy), { id: 1, slug: 'default', name: 'Default' });
  }
  if (!byHash.size) {
    byHash.set('__open__', { id: 1, slug: 'default', name: 'Default' });
  }
  return byHash;
}

function getMemoryOrgRegistry() {
  if (!memoryOrgByHash) memoryOrgByHash = buildMemoryOrgRegistry();
  return memoryOrgByHash;
}

function resolveMemoryOrgFromToken(token) {
  const { hashToken, tokensEqual } = require('./org-auth');
  const plain = String(token ?? '').trim();
  const registry = getMemoryOrgRegistry();
  if (plain) {
    const hit = registry.get(hashToken(plain));
    if (hit) return hit;
    const legacy = String(process.env.INGEST_TOKEN || '').trim();
    if (legacy && tokensEqual(plain, legacy)) {
      return registry.get(hashToken(legacy)) || { id: 1, slug: 'default', name: 'Default' };
    }
  }
  const authRequired = Boolean(
    process.env.INGEST_TOKEN || process.env.ORG_TOKENS,
  );
  if (!authRequired) {
    return registry.get('__open__') || { id: 1, slug: 'default', name: 'Default' };
  }
  return null;
}

function hasDb() {
  return Boolean(
    process.env.POSTGRES_URL ||
      process.env.POSTGRES_URL_NON_POOLING ||
      process.env.DATABASE_URL,
  );
}

async function getSql() {
  if (!hasDb()) return null;
  const { sql } = await import('@vercel/postgres');
  return sql;
}

async function initSchema() {
  if (schemaReady || !hasDb()) return;
  const sql = await getSql();
  if (!sql) return;

  // Existing production DBs: skip dozens of DDL round-trips on every cold start.
  try {
    const existing = await sql`
      SELECT 1 AS ok FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'rnz_orgs'
      LIMIT 1
    `;
    if (existing.rows.length) {
      await sql`
        INSERT INTO rnz_schema_migrations (id) VALUES ('core_schema_v2')
        ON CONFLICT (id) DO NOTHING
      `.catch(() => {});
      schemaReady = true;
      // New columns belong in ensure* helpers — this return skips the DDL below.
      return;
    }
  } catch {
    /* first install — run full bootstrap below */
  }

  await sql`
    CREATE TABLE IF NOT EXISTS rnz_devices (
      id SERIAL PRIMARY KEY,
      unique_id TEXT NOT NULL UNIQUE,
      athlete_id TEXT,
      name TEXT NOT NULL,
      first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS rnz_sessions (
      session_id TEXT PRIMARY KEY,
      device_ref INTEGER NOT NULL REFERENCES rnz_devices(id),
      unique_id TEXT NOT NULL,
      athlete_id TEXT,
      started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ended_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS rnz_samples (
      id BIGSERIAL PRIMARY KEY,
      session_id TEXT NOT NULL,
      device_ref INTEGER NOT NULL REFERENCES rnz_devices(id),
      unique_id TEXT NOT NULL,
      t_ms BIGINT NOT NULL,
      latitude DOUBLE PRECISION,
      longitude DOUBLE PRECISION,
      accuracy DOUBLE PRECISION,
      speed DOUBLE PRECISION,
      course DOUBLE PRECISION,
      altitude DOUBLE PRECISION,
      hr INTEGER,
      ax DOUBLE PRECISION,
      ay DOUBLE PRECISION,
      az DOUBLE PRECISION,
      stroke_rate DOUBLE PRECISION,
      capsize BOOLEAN,
      tilt_deg DOUBLE PRECISION
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS rnz_idempotency (
      key TEXT PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      response JSONB NOT NULL
    )
  `;
  await sql`ALTER TABLE rnz_samples ADD COLUMN IF NOT EXISTS stroke_rate DOUBLE PRECISION`;
  await sql`ALTER TABLE rnz_samples ADD COLUMN IF NOT EXISTS capsize BOOLEAN`;
  await sql`ALTER TABLE rnz_samples ADD COLUMN IF NOT EXISTS tilt_deg DOUBLE PRECISION`;
  await sql`ALTER TABLE rnz_samples ADD COLUMN IF NOT EXISTS battery_pct SMALLINT`;
  await sql`ALTER TABLE rnz_samples ADD COLUMN IF NOT EXISTS heartbeat BOOLEAN`;
  await sql`ALTER TABLE rnz_samples ADD COLUMN IF NOT EXISTS compass_deg DOUBLE PRECISION`;
  await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS last_gps_t_ms BIGINT`;
  await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS last_lat DOUBLE PRECISION`;
  await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS last_lon DOUBLE PRECISION`;
  await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS last_gps_accuracy DOUBLE PRECISION`;
  await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS last_gps_speed DOUBLE PRECISION`;
  await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS last_gps_ingest_at TIMESTAMPTZ`;
  await sql`ALTER TABLE rnz_samples ADD COLUMN IF NOT EXISTS gps_fix_ms BIGINT`;
  await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS last_gps_fix_ms BIGINT`;
  await sql`ALTER TABLE rnz_samples ADD COLUMN IF NOT EXISTS gps_provider TEXT`;
  await sql`ALTER TABLE rnz_samples ADD COLUMN IF NOT EXISTS gps_sample_source TEXT`;
  await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS last_gps_compass DOUBLE PRECISION`;
  await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS last_gps_provider TEXT`;
  await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS last_gps_sample_source TEXT`;
  await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS capsize_alert_active BOOLEAN NOT NULL DEFAULT false`;
  await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS capsize_alert_at TIMESTAMPTZ`;
  await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS capsize_cleared_at TIMESTAMPTZ`;
  await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS capsize_hold_until_upright BOOLEAN NOT NULL DEFAULT false`;
  await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS capsize_responding BOOLEAN NOT NULL DEFAULT false`;
  await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS capsize_responding_by TEXT`;
  await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS capsize_responding_at TIMESTAMPTZ`;
  await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS capsize_responding_source TEXT`;
  await sql`ALTER TABLE rnz_sessions ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'recorder'`;
  await sql`ALTER TABLE rnz_sessions ADD COLUMN IF NOT EXISTS rower_name TEXT`;
  try {
    await sql`
      CREATE INDEX IF NOT EXISTS idx_rnz_sessions_open_walkup
        ON rnz_sessions (org_id, unique_id)
        WHERE ended_at IS NULL AND source = 'walkup'
    `;
  } catch (err) {
    console.warn('[db] walkup index skipped:', err && err.message ? err.message : err);
  }
  await sql`
    CREATE INDEX IF NOT EXISTS idx_rnz_samples_unique_time
      ON rnz_samples (unique_id, t_ms DESC)
  `;
  await sql`
    CREATE INDEX IF NOT EXISTS idx_rnz_samples_gps_time
      ON rnz_samples (unique_id, t_ms DESC)
      WHERE latitude IS NOT NULL AND longitude IS NOT NULL
  `;
  await sql`
    CREATE INDEX IF NOT EXISTS idx_rnz_samples_device_ref_time
      ON rnz_samples (device_ref, t_ms DESC)
  `;
  await sql`
    CREATE INDEX IF NOT EXISTS idx_rnz_idempotency_created
      ON rnz_idempotency (created_at DESC)
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS rnz_geofences (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'boat_park',
      shape_type TEXT NOT NULL DEFAULT 'circle',
      center_lat DOUBLE PRECISION NOT NULL,
      center_lon DOUBLE PRECISION NOT NULL,
      radius_m DOUBLE PRECISION NOT NULL,
      polygon_coords JSONB,
      enabled BOOLEAN NOT NULL DEFAULT true,
      economy_gps_interval_sec DOUBLE PRECISION NOT NULL DEFAULT 30,
      economy_upload_interval_sec DOUBLE PRECISION NOT NULL DEFAULT 30,
      disable_capsize BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`ALTER TABLE rnz_geofences ADD COLUMN IF NOT EXISTS shape_type TEXT NOT NULL DEFAULT 'circle'`;
  await sql`ALTER TABLE rnz_geofences ADD COLUMN IF NOT EXISTS polygon_coords JSONB`;
  await sql`ALTER TABLE rnz_geofences ADD COLUMN IF NOT EXISTS suppress_recording BOOLEAN NOT NULL DEFAULT false`;
  await sql`ALTER TABLE rnz_geofences ADD COLUMN IF NOT EXISTS auto_stop_on_enter BOOLEAN NOT NULL DEFAULT false`;
  await sql`ALTER TABLE rnz_geofences ADD COLUMN IF NOT EXISTS auto_start_on_exit BOOLEAN NOT NULL DEFAULT false`;
  await sql`ALTER TABLE rnz_geofences ADD COLUMN IF NOT EXISTS session_dwell_sec DOUBLE PRECISION NOT NULL DEFAULT 45`;
  await sql`ALTER TABLE rnz_geofences ALTER COLUMN suppress_recording SET DEFAULT false`;
  await sql`ALTER TABLE rnz_geofences ALTER COLUMN auto_stop_on_enter SET DEFAULT false`;
  await sql`ALTER TABLE rnz_geofences ALTER COLUMN auto_start_on_exit SET DEFAULT false`;
  await sql`ALTER TABLE rnz_geofences ADD COLUMN IF NOT EXISTS notify_on_enter BOOLEAN NOT NULL DEFAULT false`;
  await sql`ALTER TABLE rnz_geofences ADD COLUMN IF NOT EXISTS entry_notify_message TEXT`;
  await sql`ALTER TABLE rnz_geofences ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'boat_park'`;

  await sql`
    CREATE TABLE IF NOT EXISTS rnz_schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  const geofenceSessionMig = await sql`
    SELECT 1 AS ok FROM rnz_schema_migrations WHERE id = 'geofence_session_control_rnz_v1' LIMIT 1
  `;
  if (!geofenceSessionMig.rows.length) {
    // Restore prior behaviour for all zones, then enable session control only on RNZ parks.
    await sql`
      UPDATE rnz_geofences
      SET
        suppress_recording = false,
        auto_stop_on_enter = false,
        auto_start_on_exit = false
    `;
    await sql`
      UPDATE rnz_geofences
      SET
        suppress_recording = true,
        auto_stop_on_enter = true,
        auto_start_on_exit = true
      WHERE lower(trim(name)) IN ('geofence', 'rowing nz')
    `;
    await sql`
      INSERT INTO rnz_schema_migrations (id) VALUES ('geofence_session_control_rnz_v1')
      ON CONFLICT (id) DO NOTHING
    `;
  }
  await sql`
    CREATE TABLE IF NOT EXISTS rnz_regatta_messages (
      id SERIAL PRIMARY KEY,
      device_id TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      cleared_at TIMESTAMPTZ NULL
    )
  `;
  await sql`
    CREATE INDEX IF NOT EXISTS idx_rnz_regatta_messages_active
      ON rnz_regatta_messages (device_id)
      WHERE cleared_at IS NULL
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS rnz_orgs (
      id SERIAL PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS org_id INTEGER REFERENCES rnz_orgs(id)`;
  await sql`ALTER TABLE rnz_sessions ADD COLUMN IF NOT EXISTS org_id INTEGER REFERENCES rnz_orgs(id)`;
  await sql`ALTER TABLE rnz_samples ADD COLUMN IF NOT EXISTS org_id INTEGER REFERENCES rnz_orgs(id)`;
  await sql`ALTER TABLE rnz_geofences ADD COLUMN IF NOT EXISTS org_id INTEGER REFERENCES rnz_orgs(id)`;
  await sql`ALTER TABLE rnz_regatta_messages ADD COLUMN IF NOT EXISTS org_id INTEGER REFERENCES rnz_orgs(id)`;
  await sql`ALTER TABLE rnz_idempotency ADD COLUMN IF NOT EXISTS org_id INTEGER REFERENCES rnz_orgs(id)`;

  await sql`
    CREATE TABLE IF NOT EXISTS rnz_hazard_entries (
      id BIGSERIAL PRIMARY KEY,
      org_id INTEGER NOT NULL REFERENCES rnz_orgs(id) ON DELETE CASCADE,
      geofence_id INTEGER NOT NULL REFERENCES rnz_geofences(id) ON DELETE CASCADE,
      unique_id TEXT NOT NULL,
      session_id TEXT,
      hazard_name TEXT NOT NULL,
      entered_at TIMESTAMPTZ NOT NULL,
      exited_at TIMESTAMPTZ,
      enter_lat DOUBLE PRECISION,
      enter_lon DOUBLE PRECISION,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`
    CREATE INDEX IF NOT EXISTS idx_rnz_hazard_entries_org_entered
      ON rnz_hazard_entries (org_id, entered_at DESC)
  `;
  await sql`
    CREATE INDEX IF NOT EXISTS idx_rnz_hazard_entries_open
      ON rnz_hazard_entries (org_id, unique_id, geofence_id)
      WHERE exited_at IS NULL
  `;
  const hazardKindMig = await sql`
    SELECT 1 AS ok FROM rnz_schema_migrations WHERE id = 'geofence_hazard_kind_rnz_v1' LIMIT 1
  `;
  if (!hazardKindMig.rows.length) {
    // Promote known hazard zones (e.g. Pylons) that already use entry notifications.
    await sql`
      UPDATE rnz_geofences
      SET kind = 'hazard',
          updated_at = NOW()
      WHERE kind IS DISTINCT FROM 'hazard'
        AND (
          name ILIKE '%pylon%'
          OR (notify_on_enter = true AND name ILIKE '%hazard%')
        )
    `;
    await sql`
      INSERT INTO rnz_schema_migrations (id) VALUES ('geofence_hazard_kind_rnz_v1')
      ON CONFLICT (id) DO NOTHING
    `;
  }

  await sql`
    CREATE TABLE IF NOT EXISTS rnz_timing_lines (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      line_type TEXT NOT NULL DEFAULT 'split',
      lat1 DOUBLE PRECISION NOT NULL,
      lon1 DOUBLE PRECISION NOT NULL,
      lat2 DOUBLE PRECISION NOT NULL,
      lon2 DOUBLE PRECISION NOT NULL,
      distance_m DOUBLE PRECISION,
      sort_order INTEGER NOT NULL DEFAULT 0,
      course_group TEXT,
      course_bearing_deg DOUBLE PRECISION,
      enabled BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`ALTER TABLE rnz_timing_lines ADD COLUMN IF NOT EXISTS org_id INTEGER REFERENCES rnz_orgs(id)`;
  await sql`
    CREATE INDEX IF NOT EXISTS idx_rnz_timing_lines_org
      ON rnz_timing_lines (org_id, sort_order ASC, distance_m ASC NULLS LAST)
  `;

  if (!globalThis.__rnzRegistryGpsBackfill) {
    globalThis.__rnzRegistryGpsBackfill = true;
    // Do not block API cold starts — this scan can be large and exceed Vercel maxDuration.
    void sql`
      UPDATE rnz_devices d
      SET last_gps_t_ms = s.t_ms,
          last_lat = s.latitude,
          last_lon = s.longitude,
          last_gps_accuracy = s.accuracy,
          last_gps_speed = s.speed
      FROM (
        SELECT DISTINCT ON (unique_id)
          unique_id, t_ms, latitude, longitude, accuracy, speed
        FROM rnz_samples
        WHERE latitude IS NOT NULL AND longitude IS NOT NULL
        ORDER BY unique_id, t_ms DESC
      ) s
      WHERE d.unique_id = s.unique_id
        AND (d.last_gps_t_ms IS NULL OR d.last_gps_t_ms < s.t_ms)
    `.catch((err) => {
      console.error('[db] GPS registry backfill failed:', err);
      globalThis.__rnzRegistryGpsBackfill = false;
    });
  }

  await sql`
    INSERT INTO rnz_schema_migrations (id) VALUES ('core_schema_v2')
    ON CONFLICT (id) DO NOTHING
  `;
  schemaReady = true;
}

function orgDisplayName(slug) {
  if (slug === 'default') return 'Default';
  return String(slug)
    .replace(/-/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Upsert org rows from ORG_TOKENS / INGEST_TOKEN env. Returns true if any env config was applied. */
async function upsertOrgsFromEnv(sql) {
  const { hashToken } = require('./org-auth');
  const fromJson = parseOrgTokensEnv();
  if (fromJson && Object.keys(fromJson).length) {
    for (const [slug, token] of Object.entries(fromJson)) {
      const plain = String(token ?? '').trim();
      if (!plain) continue;
      await sql`
        INSERT INTO rnz_orgs (slug, name, token_hash)
        VALUES (${String(slug)}, ${orgDisplayName(slug)}, ${hashToken(plain)})
        ON CONFLICT (slug) DO UPDATE SET
          token_hash = EXCLUDED.token_hash,
          name = EXCLUDED.name
      `;
    }
    return true;
  }
  const legacy = String(process.env.INGEST_TOKEN || '').trim();
  if (legacy) {
    await sql`
      INSERT INTO rnz_orgs (slug, name, token_hash)
      VALUES ('default', 'Default', ${hashToken(legacy)})
      ON CONFLICT (slug) DO UPDATE SET
        token_hash = EXCLUDED.token_hash,
        name = EXCLUDED.name
    `;
    return true;
  }
  return false;
}

async function ensureOrgsBootstrapped() {
  if (orgBootstrapDone) return;
  if (!hasDb()) {
    orgBootstrapDone = true;
    return;
  }
  await initSchema();
  const sql = await getSql();
  if (!sql) {
    orgBootstrapDone = true;
    return;
  }

  const { hashToken } = require('./org-auth');

  const syncedFromEnv = await upsertOrgsFromEnv(sql);

  const countRows = await sql`SELECT COUNT(*)::int AS n FROM rnz_orgs`;
  let orgCount = Number(countRows.rows[0]?.n) || 0;

  if (orgCount === 0 && !syncedFromEnv) {
    await sql`
      INSERT INTO rnz_orgs (slug, name, token_hash)
      VALUES ('default', 'Default', ${hashToken('__open__')})
      ON CONFLICT (slug) DO NOTHING
    `;
    orgCount = Number(
      (await sql`SELECT COUNT(*)::int AS n FROM rnz_orgs`).rows[0]?.n,
    );
  }

  const defaultRows = await sql`
    SELECT id FROM rnz_orgs WHERE slug = 'default' ORDER BY id ASC LIMIT 1
  `;
  let defaultOrgId = defaultRows.rows[0]?.id;
  if (!defaultOrgId) {
    const first = await sql`SELECT id FROM rnz_orgs ORDER BY id ASC LIMIT 1`;
    defaultOrgId = first.rows[0]?.id;
  }

  // One-time backfill only — scanning rnz_samples on every cold start caused 504s.
  const orgBackfillMig = await sql`
    SELECT 1 AS ok FROM rnz_schema_migrations WHERE id = 'org_id_null_backfill_v1' LIMIT 1
  `;
  if (defaultOrgId && !orgBackfillMig.rows.length) {
    await sql`UPDATE rnz_devices SET org_id = ${defaultOrgId} WHERE org_id IS NULL`;
    await sql`UPDATE rnz_sessions SET org_id = ${defaultOrgId} WHERE org_id IS NULL`;
    await sql`UPDATE rnz_samples SET org_id = ${defaultOrgId} WHERE org_id IS NULL`;
    await sql`UPDATE rnz_geofences SET org_id = ${defaultOrgId} WHERE org_id IS NULL`;
    await sql`UPDATE rnz_regatta_messages SET org_id = ${defaultOrgId} WHERE org_id IS NULL`;
    await sql`UPDATE rnz_idempotency SET org_id = ${defaultOrgId} WHERE org_id IS NULL`;
    await sql`ALTER TABLE rnz_devices ALTER COLUMN org_id SET NOT NULL`.catch(() => {});
    await sql`ALTER TABLE rnz_sessions ALTER COLUMN org_id SET NOT NULL`.catch(() => {});
    await sql`ALTER TABLE rnz_samples ALTER COLUMN org_id SET NOT NULL`.catch(() => {});
    await sql`ALTER TABLE rnz_devices DROP CONSTRAINT IF EXISTS rnz_devices_unique_id_key`;
    await sql`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_rnz_devices_org_unique
        ON rnz_devices (org_id, unique_id)
    `;
    await sql`
      CREATE INDEX IF NOT EXISTS idx_rnz_samples_org_time
        ON rnz_samples (org_id, unique_id, t_ms DESC)
    `;
    await sql`
      CREATE INDEX IF NOT EXISTS idx_rnz_geofences_org
        ON rnz_geofences (org_id, name)
    `;
    await sql`
      INSERT INTO rnz_schema_migrations (id) VALUES ('org_id_null_backfill_v1')
      ON CONFLICT (id) DO NOTHING
    `;
  }

  await ensureCapsizeNotifyEmailsTable();
  await ensureCapsizeDayLogTable();
  await ensureWorkoutLibraryTable();
  await ensureWorkoutAssignmentTable();
  await ensureFleetConfigTables();
  // Production DBs skip full initSchema DDL; keep incremental columns applied.
  await ensureWalkupSessionColumns();
  await ensureHazardRegisterSchema();
  await ensureCapsizeDeviceColumns();

  orgBootstrapDone = true;
}

/**
 * Sticky capsize columns on rnz_devices.
 * initSchema early-returns on existing production DBs, so these must be
 * applied here or /api/devices and /api/map-positions fail and the live
 * fleet blinks on/off.
 */
async function ensureCapsizeDeviceColumns() {
  if (!hasDb()) return;
  const sql = await getSql();
  if (!sql) return;
  try {
    await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS capsize_alert_active BOOLEAN NOT NULL DEFAULT false`;
    await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS capsize_alert_at TIMESTAMPTZ`;
    await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS capsize_cleared_at TIMESTAMPTZ`;
    await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS capsize_hold_until_upright BOOLEAN NOT NULL DEFAULT false`;
    await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS capsize_responding BOOLEAN NOT NULL DEFAULT false`;
    await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS capsize_responding_by TEXT`;
    await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS capsize_responding_at TIMESTAMPTZ`;
    await sql`ALTER TABLE rnz_devices ADD COLUMN IF NOT EXISTS capsize_responding_source TEXT`;
  } catch (err) {
    console.warn(
      '[db] capsize device columns skipped:',
      err && err.message ? err.message : err,
    );
  }
}

/** Walk-up logbook columns — must run even when initSchema early-returns. */
async function ensureWalkupSessionColumns() {
  if (!hasDb()) return;
  const sql = await getSql();
  if (!sql) return;
  await sql`ALTER TABLE rnz_sessions ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'recorder'`;
  await sql`ALTER TABLE rnz_sessions ADD COLUMN IF NOT EXISTS rower_name TEXT`;
  try {
    await sql`
      CREATE INDEX IF NOT EXISTS idx_rnz_sessions_open_walkup
        ON rnz_sessions (org_id, unique_id)
        WHERE ended_at IS NULL AND source = 'walkup'
    `;
  } catch (err) {
    console.warn('[db] walkup index skipped:', err && err.message ? err.message : err);
  }
}

/** Hazard register table + kind promotion — runs on existing production DBs. */
async function ensureHazardRegisterSchema() {
  if (!hasDb()) return;
  const sql = await getSql();
  if (!sql) return;
  await sql`
    CREATE TABLE IF NOT EXISTS rnz_schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  // Production skips full initSchema DDL — ensure kind exists before SELECT/INSERT.
  await sql`ALTER TABLE rnz_geofences ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'boat_park'`.catch(
    (err) => {
      console.warn('[db] geofence kind column skipped:', err && err.message ? err.message : err);
    },
  );
  await sql`
    CREATE TABLE IF NOT EXISTS rnz_hazard_entries (
      id BIGSERIAL PRIMARY KEY,
      org_id INTEGER NOT NULL REFERENCES rnz_orgs(id) ON DELETE CASCADE,
      geofence_id INTEGER NOT NULL REFERENCES rnz_geofences(id) ON DELETE CASCADE,
      unique_id TEXT NOT NULL,
      session_id TEXT,
      hazard_name TEXT NOT NULL,
      entered_at TIMESTAMPTZ NOT NULL,
      exited_at TIMESTAMPTZ,
      enter_lat DOUBLE PRECISION,
      enter_lon DOUBLE PRECISION,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`
    CREATE INDEX IF NOT EXISTS idx_rnz_hazard_entries_org_entered
      ON rnz_hazard_entries (org_id, entered_at DESC)
  `;
  await sql`
    CREATE INDEX IF NOT EXISTS idx_rnz_hazard_entries_open
      ON rnz_hazard_entries (org_id, unique_id, geofence_id)
      WHERE exited_at IS NULL
  `;
  const hazardKindMig = await sql`
    SELECT 1 AS ok FROM rnz_schema_migrations WHERE id = 'geofence_hazard_kind_rnz_v1' LIMIT 1
  `;
  if (!hazardKindMig.rows.length) {
    await sql`
      UPDATE rnz_geofences
      SET kind = 'hazard',
          updated_at = NOW()
      WHERE kind IS DISTINCT FROM 'hazard'
        AND (
          name ILIKE '%pylon%'
          OR (notify_on_enter = true AND name ILIKE '%hazard%')
        )
    `.catch((err) => {
      console.warn('[db] hazard kind promote skipped:', err && err.message ? err.message : err);
    });
    await sql`
      INSERT INTO rnz_schema_migrations (id) VALUES ('geofence_hazard_kind_rnz_v1')
      ON CONFLICT (id) DO NOTHING
    `;
  }
}

async function ensureCapsizeNotifyEmailsTable() {
  if (!hasDb()) return;
  const sql = await getSql();
  if (!sql) return;
  await sql`
    CREATE TABLE IF NOT EXISTS rnz_capsize_notify_emails (
      org_id INTEGER NOT NULL REFERENCES rnz_orgs(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (org_id, email)
    )
  `;
  await sql`
    CREATE INDEX IF NOT EXISTS idx_rnz_capsize_notify_emails_org
      ON rnz_capsize_notify_emails (org_id)
  `;
}

async function ensureCapsizeDayLogTable() {
  if (!hasDb()) return;
  const sql = await getSql();
  if (!sql) return;
  await sql`
    CREATE TABLE IF NOT EXISTS rnz_capsize_day_log (
      id TEXT PRIMARY KEY,
      org_id INTEGER NOT NULL REFERENCES rnz_orgs(id) ON DELETE CASCADE,
      day_key TEXT NOT NULL,
      device_id TEXT NOT NULL,
      name TEXT,
      lat DOUBLE PRECISION,
      lon DOUBLE PRECISION,
      started_at TIMESTAMPTZ NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      acked_at TIMESTAMPTZ,
      acked_by TEXT,
      ack_source TEXT
    )
  `;
  await sql`ALTER TABLE rnz_capsize_day_log ADD COLUMN IF NOT EXISTS responding_at TIMESTAMPTZ`;
  await sql`ALTER TABLE rnz_capsize_day_log ADD COLUMN IF NOT EXISTS responding_by TEXT`;
  await sql`ALTER TABLE rnz_capsize_day_log ADD COLUMN IF NOT EXISTS responding_source TEXT`;
  await sql`
    CREATE INDEX IF NOT EXISTS idx_rnz_capsize_day_log_org_day
      ON rnz_capsize_day_log (org_id, day_key, started_at DESC)
  `;
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_rnz_capsize_day_log_active
      ON rnz_capsize_day_log (org_id, day_key, device_id)
      WHERE status = 'active'
  `;
  try {
    await sql`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_rnz_capsize_day_log_open
        ON rnz_capsize_day_log (org_id, day_key, device_id)
        WHERE status IN ('active', 'responding', 'acknowledged')
    `;
  } catch (err) {
    console.error('[db] open capsize day-log index failed:', err);
  }
}

function mapCapsizeDayLogRow(row) {
  if (!row) return null;
  const startedAt = row.started_at ? new Date(row.started_at).getTime() : null;
  const ackedAt = row.acked_at ? new Date(row.acked_at).getTime() : null;
  return {
    id: String(row.id),
    deviceId: String(row.device_id),
    name: String(row.name || row.device_id),
    lat: row.lat != null && Number.isFinite(Number(row.lat)) ? Number(row.lat) : null,
    lon: row.lon != null && Number.isFinite(Number(row.lon)) ? Number(row.lon) : null,
    startedAt: Number.isFinite(startedAt) ? startedAt : Date.now(),
    status: String(row.status || 'active'),
    ackedAt: Number.isFinite(ackedAt) ? ackedAt : undefined,
    ackedBy: row.acked_by ? String(row.acked_by) : undefined,
    ackSource: row.ack_source ? String(row.ack_source) : undefined,
    respondingAt: row.responding_at ? new Date(row.responding_at).getTime() : undefined,
    respondingBy: row.responding_by ? String(row.responding_by) : undefined,
    respondingSource: row.responding_source ? String(row.responding_source) : undefined,
  };
}

async function listCapsizeDayLog(orgId, dayKey) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  await ensureCapsizeDayLogTable();
  const rows = await sql`
    SELECT id, device_id, name, lat, lon, started_at, status, acked_at, acked_by, ack_source,
           responding_at, responding_by, responding_source
    FROM rnz_capsize_day_log
    WHERE org_id = ${orgId} AND day_key = ${dayKey}
    ORDER BY started_at DESC
  `;
  return rows.rows.map(mapCapsizeDayLogRow);
}

async function upsertCapsizeDayLogActive(orgId, input) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  await ensureCapsizeDayLogTable();
  const deviceId = String(input.deviceId || '').trim();
  if (!deviceId) return null;
  const startedAtMs =
    input.startedAt != null && Number.isFinite(Number(input.startedAt))
      ? Number(input.startedAt)
      : Date.now();
  const dayKey = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Pacific/Auckland',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(startedAtMs));
  const name = String(input.name || deviceId).trim() || deviceId;
  const lat = input.lat != null && Number.isFinite(Number(input.lat)) ? Number(input.lat) : null;
  const lon = input.lon != null && Number.isFinite(Number(input.lon)) ? Number(input.lon) : null;

  const recent = await sql`
    SELECT id, device_id, name, lat, lon, started_at, status, acked_at, acked_by, ack_source,
           responding_at, responding_by, responding_source
    FROM rnz_capsize_day_log
    WHERE org_id = ${orgId}
      AND day_key = ${dayKey}
      AND device_id = ${deviceId}
      AND status = 'cleared'
      AND acked_at IS NOT NULL
      AND acked_at > NOW() - INTERVAL '60 seconds'
    ORDER BY acked_at DESC
    LIMIT 1
  `;
  if (recent.rows[0]) return mapCapsizeDayLogRow(recent.rows[0]);

  const updated = await sql`
    UPDATE rnz_capsize_day_log
    SET
      name = COALESCE(${name}, name),
      lat = COALESCE(${lat}, lat),
      lon = COALESCE(${lon}, lon)
    WHERE org_id = ${orgId}
      AND day_key = ${dayKey}
      AND device_id = ${deviceId}
      AND status IN ('active', 'responding', 'acknowledged')
    RETURNING id, device_id, name, lat, lon, started_at, status, acked_at, acked_by, ack_source,
              responding_at, responding_by, responding_source
  `;
  if (updated.rows[0]) return mapCapsizeDayLogRow(updated.rows[0]);

  const id = `${dayKey}:${deviceId}:${startedAtMs}`;
  try {
    const inserted = await sql`
      INSERT INTO rnz_capsize_day_log (
        id, org_id, day_key, device_id, name, lat, lon, started_at, status
      )
      VALUES (
        ${id},
        ${orgId},
        ${dayKey},
        ${deviceId},
        ${name},
        ${lat},
        ${lon},
        to_timestamp(${startedAtMs} / 1000.0),
        'active'
      )
      RETURNING id, device_id, name, lat, lon, started_at, status, acked_at, acked_by, ack_source,
                responding_at, responding_by, responding_source
    `;
    return mapCapsizeDayLogRow(inserted.rows[0]);
  } catch (err) {
    const existing = await sql`
      SELECT id, device_id, name, lat, lon, started_at, status, acked_at, acked_by, ack_source,
             responding_at, responding_by, responding_source
      FROM rnz_capsize_day_log
      WHERE org_id = ${orgId}
        AND day_key = ${dayKey}
        AND device_id = ${deviceId}
        AND status IN ('active', 'responding', 'acknowledged')
      ORDER BY started_at DESC
      LIMIT 1
    `;
    if (existing.rows[0]) return mapCapsizeDayLogRow(existing.rows[0]);
    throw err;
  }
}

async function setCapsizeDayLogStatus(orgId, deviceIds, status, ackedBy, ackSource) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  await ensureCapsizeDayLogTable();
  const dayKey = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Pacific/Auckland',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const ids = Array.isArray(deviceIds) ? deviceIds.map((id) => String(id)).filter(Boolean) : null;
  if (ids && !ids.length) return 0;
  const responding = status === 'responding' || status === 'acknowledged';
  const nextStatus = responding ? 'responding' : status;
  if (!ids) {
    const rows = responding
      ? await sql`
          UPDATE rnz_capsize_day_log
          SET
            status = ${nextStatus},
            acked_at = NOW(),
            acked_by = ${ackedBy},
            ack_source = ${ackSource},
            responding_at = COALESCE(responding_at, NOW()),
            responding_by = ${ackedBy},
            responding_source = ${ackSource}
          WHERE org_id = ${orgId}
            AND day_key = ${dayKey}
            AND status IN ('active', 'responding', 'acknowledged')
          RETURNING id
        `
      : await sql`
          UPDATE rnz_capsize_day_log
          SET
            status = ${nextStatus},
            acked_at = NOW(),
            acked_by = ${ackedBy},
            ack_source = ${ackSource}
          WHERE org_id = ${orgId}
            AND day_key = ${dayKey}
            AND status IN ('active', 'responding', 'acknowledged')
          RETURNING id
        `;
    return rows.rowCount ?? rows.rows.length ?? 0;
  }
  let count = 0;
  for (const id of ids) {
    const rows = responding
      ? await sql`
          UPDATE rnz_capsize_day_log
          SET
            status = ${nextStatus},
            acked_at = NOW(),
            acked_by = ${ackedBy},
            ack_source = ${ackSource},
            responding_at = COALESCE(responding_at, NOW()),
            responding_by = ${ackedBy},
            responding_source = ${ackSource}
          WHERE org_id = ${orgId}
            AND day_key = ${dayKey}
            AND status IN ('active', 'responding', 'acknowledged')
            AND device_id = ${id}
          RETURNING id
        `
      : await sql`
          UPDATE rnz_capsize_day_log
          SET
            status = ${nextStatus},
            acked_at = NOW(),
            acked_by = ${ackedBy},
            ack_source = ${ackSource}
          WHERE org_id = ${orgId}
            AND day_key = ${dayKey}
            AND status IN ('active', 'responding', 'acknowledged')
            AND device_id = ${id}
          RETURNING id
        `;
    count += rows.rowCount ?? rows.rows.length ?? 0;
  }
  return count;
}

async function acknowledgeCapsizeDayLog(orgId, deviceIds, ackedBy, ackSource) {
  return setCapsizeDayLogStatus(orgId, deviceIds, 'responding', ackedBy, ackSource);
}

async function markCapsizeDayLogCleared(orgId, deviceIds, ackedBy, ackSource) {
  return setCapsizeDayLogStatus(orgId, deviceIds, 'cleared', ackedBy, ackSource);
}

async function ensureWorkoutLibraryTable() {
  if (!hasDb()) return;
  const sql = await getSql();
  if (!sql) return;
  await sql`
    CREATE TABLE IF NOT EXISTS rnz_workout_library (
      org_id INTEGER PRIMARY KEY REFERENCES rnz_orgs(id) ON DELETE CASCADE,
      payload JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
}

async function listWorkoutLibrary(orgId) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  await ensureWorkoutLibraryTable();
  const rows = await sql`
    SELECT payload FROM rnz_workout_library WHERE org_id = ${orgId} LIMIT 1
  `;
  const payload = rows.rows[0]?.payload;
  return Array.isArray(payload) ? payload : [];
}

async function saveWorkoutLibrary(orgId, workouts) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  await ensureWorkoutLibraryTable();
  const payload = JSON.stringify(Array.isArray(workouts) ? workouts : []);
  await sql.query(
    `INSERT INTO rnz_workout_library (org_id, payload, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (org_id) DO UPDATE
     SET payload = EXCLUDED.payload, updated_at = NOW()`,
    [orgId, payload],
  );
}

async function ensureWorkoutAssignmentTable() {
  if (!hasDb()) return;
  const sql = await getSql();
  if (!sql) return;
  await sql`
    CREATE TABLE IF NOT EXISTS rnz_workout_assignment (
      org_id INTEGER PRIMARY KEY REFERENCES rnz_orgs(id) ON DELETE CASCADE,
      payload JSONB,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
}

async function getWorkoutAssignment(orgId) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  await ensureWorkoutAssignmentTable();
  const rows = await sql`
    SELECT payload FROM rnz_workout_assignment WHERE org_id = ${orgId} LIMIT 1
  `;
  const payload = rows.rows[0]?.payload;
  return payload && typeof payload === 'object' ? payload : null;
}

async function saveWorkoutAssignment(orgId, assignment) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  await ensureWorkoutAssignmentTable();
  const payload = assignment == null ? null : JSON.stringify(assignment);
  await sql.query(
    `INSERT INTO rnz_workout_assignment (org_id, payload, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (org_id) DO UPDATE
     SET payload = EXCLUDED.payload, updated_at = NOW()`,
    [orgId, payload],
  );
}

async function ensureFleetConfigTables() {
  if (!hasDb()) return;
  const sql = await getSql();
  if (!sql) return;
  await sql`
    CREATE TABLE IF NOT EXISTS rnz_coaches (
      id SERIAL PRIMARY KEY,
      org_id INTEGER NOT NULL REFERENCES rnz_orgs(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (org_id, name)
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS rnz_boats (
      id SERIAL PRIMARY KEY,
      org_id INTEGER NOT NULL REFERENCES rnz_orgs(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      boat_class TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      enabled BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (org_id, name, boat_class)
    )
  `;
  await sql`
    CREATE INDEX IF NOT EXISTS idx_rnz_coaches_org
      ON rnz_coaches (org_id, sort_order, name)
  `;
  await sql`
    CREATE INDEX IF NOT EXISTS idx_rnz_boats_org
      ON rnz_boats (org_id, sort_order, name)
  `;
  await sql`ALTER TABLE rnz_sessions ADD COLUMN IF NOT EXISTS boat_id INTEGER REFERENCES rnz_boats(id)`;
  await sql`ALTER TABLE rnz_sessions ADD COLUMN IF NOT EXISTS boat_class TEXT`;
  await sql`
    ALTER TABLE rnz_orgs
    ADD COLUMN IF NOT EXISTS show_other_boats_on_map BOOLEAN NOT NULL DEFAULT false
  `;
  await sql`
    ALTER TABLE rnz_orgs
    ADD COLUMN IF NOT EXISTS predict_mode TEXT NOT NULL DEFAULT 'rowing'
  `;
}

const {
  DEFAULT_COACHES,
  DEFAULT_BOATS,
  normalizeCoach,
  normalizeBoat,
  defaultOrgClientSettings,
  memoryDefaults,
} = require('./fleet-config-defaults');

/** @type {Map<number, { showOtherBoatsOnMap: boolean, predictMode: string }>} */
const memoryOrgClientSettings = new Map();

function parseOrgPredictMode(mode) {
  const { parseGpsOutlierMode } = require('./gps-outlier');
  return parseGpsOutlierMode(mode);
}

async function ensureFleetConfigSeed(orgId) {
  if (!hasDb()) return;
  await ensureFleetConfigTables();
  const sql = await getSql();
  const coachCount = await sql`
    SELECT COUNT(*)::int AS n FROM rnz_coaches WHERE org_id = ${orgId}
  `;
  if (Number(coachCount.rows[0]?.n) === 0) {
    for (let i = 0; i < DEFAULT_COACHES.length; i++) {
      const name = DEFAULT_COACHES[i];
      await sql`
        INSERT INTO rnz_coaches (org_id, name, sort_order)
        VALUES (${orgId}, ${name}, ${i})
        ON CONFLICT (org_id, name) DO NOTHING
      `;
    }
  }
  const boatCount = await sql`
    SELECT COUNT(*)::int AS n FROM rnz_boats WHERE org_id = ${orgId}
  `;
  if (Number(boatCount.rows[0]?.n) === 0) {
    for (let i = 0; i < DEFAULT_BOATS.length; i++) {
      const b = DEFAULT_BOATS[i];
      await sql`
        INSERT INTO rnz_boats (org_id, name, boat_class, sort_order, enabled)
        VALUES (${orgId}, ${b.name}, ${b.boatClass}, ${i}, true)
        ON CONFLICT (org_id, name, boat_class) DO NOTHING
      `;
    }
  }
}

async function listCoaches(orgId) {
  if (!hasDb()) return memoryDefaults().coaches;
  await ensureOrgsBootstrapped();
  await ensureFleetConfigSeed(orgId);
  const sql = await getSql();
  const rows = await sql`
    SELECT id, name, sort_order
    FROM rnz_coaches
    WHERE org_id = ${orgId}
    ORDER BY sort_order ASC, name ASC
  `;
  return rows.rows.map(normalizeCoach);
}

async function createCoach(orgId, body) {
  if (!hasDb()) return null;
  await ensureOrgsBootstrapped();
  const name = String(body.name ?? '').trim();
  if (!name) throw new Error('name is required');
  const sql = await getSql();
  const maxSort = await sql`
    SELECT COALESCE(MAX(sort_order), -1)::int AS n FROM rnz_coaches WHERE org_id = ${orgId}
  `;
  const sortOrder = Number(maxSort.rows[0]?.n ?? -1) + 1;
  const rows = await sql`
    INSERT INTO rnz_coaches (org_id, name, sort_order)
    VALUES (${orgId}, ${name}, ${sortOrder})
    ON CONFLICT (org_id, name) DO UPDATE SET name = EXCLUDED.name
    RETURNING id, name, sort_order
  `;
  return normalizeCoach(rows.rows[0]);
}

async function deleteCoach(orgId, id) {
  if (!hasDb()) return false;
  const sql = await getSql();
  const n = Number(id);
  if (!Number.isFinite(n)) return false;
  const del = await sql`DELETE FROM rnz_coaches WHERE org_id = ${orgId} AND id = ${n}`;
  return (del.rowCount ?? 0) > 0;
}

async function listBoats(orgId, { includeDisabled = false } = {}) {
  if (!hasDb()) return memoryDefaults().boats;
  await ensureOrgsBootstrapped();
  await ensureFleetConfigSeed(orgId);
  const sql = await getSql();
  const rows = includeDisabled
    ? await sql`
        SELECT id, name, boat_class, sort_order, enabled
        FROM rnz_boats
        WHERE org_id = ${orgId}
        ORDER BY sort_order ASC, name ASC
      `
    : await sql`
        SELECT id, name, boat_class, sort_order, enabled
        FROM rnz_boats
        WHERE org_id = ${orgId} AND enabled = true
        ORDER BY sort_order ASC, name ASC
      `;
  return rows.rows.map(normalizeBoat);
}

async function createBoat(orgId, body) {
  if (!hasDb()) return null;
  await ensureOrgsBootstrapped();
  const name = String(body.name ?? '').trim();
  const boatClass = String(body.boatClass ?? body.boat_class ?? '').trim();
  if (!name) throw new Error('name is required');
  if (!boatClass) throw new Error('boatClass is required');
  const sql = await getSql();
  const maxSort = await sql`
    SELECT COALESCE(MAX(sort_order), -1)::int AS n FROM rnz_boats WHERE org_id = ${orgId}
  `;
  const sortOrder = Number(maxSort.rows[0]?.n ?? -1) + 1;
  const rows = await sql`
    INSERT INTO rnz_boats (org_id, name, boat_class, sort_order, enabled)
    VALUES (${orgId}, ${name}, ${boatClass}, ${sortOrder}, true)
    RETURNING id, name, boat_class, sort_order, enabled
  `;
  return normalizeBoat(rows.rows[0]);
}

async function updateBoat(orgId, id, body) {
  if (!hasDb()) return null;
  const n = Number(id);
  if (!Number.isFinite(n)) return null;
  const sql = await getSql();
  const existing = await sql`
    SELECT id, name, boat_class, sort_order, enabled
    FROM rnz_boats WHERE org_id = ${orgId} AND id = ${n} LIMIT 1
  `;
  if (!existing.rows.length) return null;
  const row = existing.rows[0];
  const name = body.name != null ? String(body.name).trim() : row.name;
  const boatClass =
    body.boatClass != null
      ? String(body.boatClass).trim()
      : body.boat_class != null
        ? String(body.boat_class).trim()
        : row.boat_class;
  const enabled = body.enabled != null ? body.enabled !== false : row.enabled;
  const sortOrder =
    body.sortOrder != null && Number.isFinite(Number(body.sortOrder))
      ? Number(body.sortOrder)
      : row.sort_order;
  const updated = await sql`
    UPDATE rnz_boats
    SET name = ${name}, boat_class = ${boatClass}, enabled = ${enabled}, sort_order = ${sortOrder}
    WHERE org_id = ${orgId} AND id = ${n}
    RETURNING id, name, boat_class, sort_order, enabled
  `;
  return normalizeBoat(updated.rows[0]);
}

async function deleteBoat(orgId, id) {
  if (!hasDb()) return false;
  const n = Number(id);
  if (!Number.isFinite(n)) return false;
  const sql = await getSql();
  const del = await sql`DELETE FROM rnz_boats WHERE org_id = ${orgId} AND id = ${n}`;
  return (del.rowCount ?? 0) > 0;
}

function normalizeOrgClientSettings(row, fallback = defaultOrgClientSettings()) {
  return {
    showOtherBoatsOnMap:
      row?.showOtherBoatsOnMap != null
        ? Boolean(row.showOtherBoatsOnMap)
        : row?.show_other_boats_on_map != null
          ? Boolean(row.show_other_boats_on_map)
          : Boolean(fallback.showOtherBoatsOnMap),
    predictMode: parseOrgPredictMode(row?.predictMode ?? row?.predict_mode ?? fallback.predictMode),
  };
}

async function getOrgClientSettings(orgId) {
  const defaults = defaultOrgClientSettings();
  if (!hasDb()) {
    return normalizeOrgClientSettings(memoryOrgClientSettings.get(orgId) || {}, defaults);
  }
  await ensureOrgsBootstrapped();
  await ensureFleetConfigTables();
  const sql = await getSql();
  const rows = await sql`
    SELECT show_other_boats_on_map, predict_mode
    FROM rnz_orgs
    WHERE id = ${orgId}
    LIMIT 1
  `;
  const row = rows.rows[0];
  if (!row) return defaults;
  return normalizeOrgClientSettings(row, defaults);
}

async function setOrgClientSettings(orgId, patch = {}) {
  const current = await getOrgClientSettings(orgId);
  const next = normalizeOrgClientSettings(
    {
      showOtherBoatsOnMap:
        'showOtherBoatsOnMap' in patch ? patch.showOtherBoatsOnMap : current.showOtherBoatsOnMap,
      predictMode: 'predictMode' in patch ? patch.predictMode : current.predictMode,
    },
    current,
  );
  if (!hasDb()) {
    memoryOrgClientSettings.set(orgId, next);
    return next;
  }
  await ensureOrgsBootstrapped();
  await ensureFleetConfigTables();
  const sql = await getSql();
  const updated = await sql`
    UPDATE rnz_orgs
    SET show_other_boats_on_map = ${next.showOtherBoatsOnMap},
        predict_mode = ${next.predictMode}
    WHERE id = ${orgId}
    RETURNING show_other_boats_on_map, predict_mode
  `;
  if (!updated.rows.length) {
    throw new Error('Organisation not found');
  }
  return normalizeOrgClientSettings(updated.rows[0], next);
}

async function setShowOtherBoatsOnMap(orgId, enabled) {
  return setOrgClientSettings(orgId, { showOtherBoatsOnMap: enabled });
}

async function getFleetConfig(orgId) {
  const coaches = await listCoaches(orgId);
  const boats = await listBoats(orgId);
  const client = await getOrgClientSettings(orgId);
  return { coaches, boats, ...client };
}

async function listCapsizeNotifyEmails(orgId) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const rows = await sql`
    SELECT email
    FROM rnz_capsize_notify_emails
    WHERE org_id = ${orgId}
    ORDER BY email ASC
  `;
  return rows.rows.map((r) => String(r.email));
}

async function addCapsizeNotifyEmail(orgId, email) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const e = String(email || '')
    .trim()
    .toLowerCase();
  await sql`
    INSERT INTO rnz_capsize_notify_emails (org_id, email)
    VALUES (${orgId}, ${e})
    ON CONFLICT (org_id, email) DO NOTHING
  `;
  return listCapsizeNotifyEmails(orgId);
}

async function removeCapsizeNotifyEmail(orgId, email) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const e = String(email || '')
    .trim()
    .toLowerCase();
  await sql`
    DELETE FROM rnz_capsize_notify_emails
    WHERE org_id = ${orgId} AND email = ${e}
  `;
  return listCapsizeNotifyEmails(orgId);
}

async function findOrgByTokenHash(tokenHash) {
  if (!hasDb()) return null;
  await ensureOrgsBootstrapped();
  const sql = await getSql();
  const rows = await sql`
    SELECT id, slug, name FROM rnz_orgs WHERE token_hash = ${String(tokenHash)} LIMIT 1
  `;
  return rows.rows[0] || null;
}

async function getDefaultOrg() {
  if (!hasDb()) {
    return resolveMemoryOrgFromToken('') || { id: 1, slug: 'default', name: 'Default' };
  }
  await ensureOrgsBootstrapped();
  const sql = await getSql();
  const rows = await sql`
    SELECT id, slug, name FROM rnz_orgs WHERE slug = 'default' ORDER BY id ASC LIMIT 1
  `;
  if (rows.rows[0]) return rows.rows[0];
  const any = await sql`SELECT id, slug, name FROM rnz_orgs ORDER BY id ASC LIMIT 1`;
  return any.rows[0] || null;
}

async function isOrgAuthRequired() {
  if (!hasDb()) {
    return Boolean(process.env.INGEST_TOKEN || process.env.ORG_TOKENS);
  }
  if (parseOrgTokensEnv() || String(process.env.INGEST_TOKEN || '').trim()) {
    return true;
  }
  await ensureOrgsBootstrapped();
  const sql = await getSql();
  const rows = await sql`SELECT COUNT(*)::int AS n FROM rnz_orgs`;
  const n = Number(rows.rows[0]?.n) || 0;
  if (n === 0) return false;
  const open = await sql`
    SELECT 1 FROM rnz_orgs
    WHERE slug = 'default' AND token_hash = ${require('./org-auth').hashToken('__open__')}
    LIMIT 1
  `;
  if (open.rows.length) return false;
  return true;
}

/**
 * @param {string} slug
 * @param {string} name
 * @param {string} plainToken
 */
async function createOrg(slug, name, plainToken) {
  if (!hasDb()) throw new Error('Database required to create orgs');
  await ensureOrgsBootstrapped();
  const sql = await getSql();
  const { hashToken } = require('./org-auth');
  const s = String(slug).trim().toLowerCase();
  const n = String(name).trim() || s;
  const token = String(plainToken).trim();
  if (!s || !token) throw new Error('slug and token required');
  const rows = await sql`
    INSERT INTO rnz_orgs (slug, name, token_hash)
    VALUES (${s}, ${n}, ${hashToken(token)})
    ON CONFLICT (slug) DO UPDATE SET
      name = EXCLUDED.name,
      token_hash = EXCLUDED.token_hash
    RETURNING id, slug, name
  `;
  return rows.rows[0];
}

/** Create org only if slug is unused (admin UI). */
async function createOrgExclusive(slug, name, plainToken) {
  if (!hasDb()) throw new Error('Database required to create orgs');
  await ensureOrgsBootstrapped();
  const sql = await getSql();
  const { hashToken } = require('./org-auth');
  const s = String(slug).trim().toLowerCase();
  const n = String(name).trim() || s;
  const token = String(plainToken).trim();
  if (!s || !token) throw new Error('slug and token required');
  const rows = await sql`
    INSERT INTO rnz_orgs (slug, name, token_hash)
    VALUES (${s}, ${n}, ${hashToken(token)})
    ON CONFLICT (slug) DO NOTHING
    RETURNING id, slug, name, created_at
  `;
  if (!rows.rows[0]) throw new Error(`Club slug already exists: ${s}`);
  return rows.rows[0];
}

async function updateOrgName(slug, name) {
  if (!hasDb()) throw new Error('Database required to update orgs');
  await ensureOrgsBootstrapped();
  const sql = await getSql();
  const s = String(slug).trim().toLowerCase();
  const n = String(name).trim();
  if (!s || !n) throw new Error('slug and name required');
  const rows = await sql`
    UPDATE rnz_orgs
    SET name = ${n}
    WHERE slug = ${s}
    RETURNING id, slug, name, created_at
  `;
  if (!rows.rows[0]) throw new Error(`Club not found: ${s}`);
  return rows.rows[0];
}

async function rotateOrgToken(slug, plainToken) {
  if (!hasDb()) throw new Error('Database required to rotate org tokens');
  await ensureOrgsBootstrapped();
  const sql = await getSql();
  const { hashToken } = require('./org-auth');
  const s = String(slug).trim().toLowerCase();
  const token = String(plainToken).trim();
  if (!s || !token) throw new Error('slug and token required');
  const rows = await sql`
    UPDATE rnz_orgs
    SET token_hash = ${hashToken(token)}
    WHERE slug = ${s}
    RETURNING id, slug, name, created_at
  `;
  if (!rows.rows[0]) throw new Error(`Club not found: ${s}`);
  return rows.rows[0];
}

async function listOrgs() {
  if (!hasDb()) return [];
  await ensureOrgsBootstrapped();
  const sql = await getSql();
  const rows = await sql`SELECT id, slug, name, created_at FROM rnz_orgs ORDER BY name ASC`;
  return rows.rows;
}

/**
 * @returns {Promise<{ id: number, unique_id: string, athlete_id: string|null, name: string }>}
 */
async function ensureDevice(orgId, uniqueId, athleteId) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const name = String(uniqueId);
  const rows = await sql`
    INSERT INTO rnz_devices (org_id, unique_id, athlete_id, name, last_seen_at)
    VALUES (${orgId}, ${uniqueId}, ${athleteId || null}, ${name}, NOW())
    ON CONFLICT (org_id, unique_id) DO UPDATE SET
      last_seen_at = NOW(),
      athlete_id = COALESCE(EXCLUDED.athlete_id, rnz_devices.athlete_id)
    RETURNING id, unique_id, athlete_id, name
  `;
  return rows.rows[0];
}

async function upsertSession(orgId, sessionId, deviceRef, uniqueId, athleteId, boatMeta = {}) {
  const sql = await getSql();
  const boatId =
    boatMeta.boatId != null && Number.isFinite(Number(boatMeta.boatId))
      ? Number(boatMeta.boatId)
      : null;
  let boatClass =
    typeof boatMeta.boatClass === 'string' && boatMeta.boatClass.trim()
      ? boatMeta.boatClass.trim().slice(0, 16)
      : null;
  // Older recorders may send boatId without boatClass — resolve from fleet boats.
  if (!boatClass && boatId != null) {
    try {
      const boatRows = await sql`
        SELECT boat_class FROM rnz_boats
        WHERE org_id = ${orgId} AND id = ${boatId}
        LIMIT 1
      `;
      const fromBoat = String(boatRows.rows[0]?.boat_class || '').trim();
      if (fromBoat) boatClass = fromBoat.slice(0, 16);
    } catch {
      /* ignore lookup failures */
    }
  }
  const sourceRaw = String(boatMeta.source || '').trim().toLowerCase();
  const source =
    sourceRaw === 'manager' || sourceRaw === 'coach' || sourceRaw === 'walkup'
      ? sourceRaw
      : 'recorder';
  await sql`
    INSERT INTO rnz_sessions (org_id, session_id, device_ref, unique_id, athlete_id, boat_id, boat_class, source, started_at, updated_at)
    VALUES (${orgId}, ${sessionId}, ${deviceRef}, ${uniqueId}, ${athleteId || null}, ${boatId}, ${boatClass}, ${source}, NOW(), NOW())
    ON CONFLICT (session_id) DO UPDATE SET
      updated_at = NOW(),
      athlete_id = COALESCE(EXCLUDED.athlete_id, rnz_sessions.athlete_id),
      boat_id = COALESCE(EXCLUDED.boat_id, rnz_sessions.boat_id),
      boat_class = COALESCE(EXCLUDED.boat_class, rnz_sessions.boat_class),
      source = CASE
        WHEN rnz_sessions.source = 'walkup' THEN rnz_sessions.source
        ELSE COALESCE(EXCLUDED.source, rnz_sessions.source)
      END
  `;
}

/** Mark a session closed. Keeps the first ended_at if already set. */
async function endSession(orgId, sessionId, endedAtMs) {
  if (!hasDb()) return false;
  await ensureOrgsBootstrapped();
  const sql = await getSql();
  const endedAt =
    endedAtMs != null && Number.isFinite(Number(endedAtMs))
      ? new Date(Number(endedAtMs))
      : new Date();
  const upd = await sql`
    UPDATE rnz_sessions
    SET ended_at = COALESCE(ended_at, ${endedAt}::timestamptz),
        updated_at = NOW()
    WHERE org_id = ${orgId} AND session_id = ${sessionId}
  `;
  return (upd.rowCount ?? 0) > 0;
}

/** Lightweight ended_at lookup — do not pull samples. */
async function getSessionEndedAtMs(orgId, sessionId) {
  if (!hasDb() || !sessionId) return null;
  const sql = await getSql();
  const rows = await sql`
    SELECT (EXTRACT(EPOCH FROM ended_at) * 1000)::bigint AS ended_at_ms
    FROM rnz_sessions
    WHERE org_id = ${orgId} AND session_id = ${String(sessionId)}
    LIMIT 1
  `;
  const v = Number(rows.rows[0]?.ended_at_ms);
  return Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * Public walk-up check-in: start a no-GPS logbook session for a named rower + boat.
 * @returns {Promise<{ sessionId: string, deviceId: string, rowerName: string, startedAt: string }>}
 */
async function startWalkupSession(orgId, opts = {}) {
  if (!hasDb()) throw new Error('Database required for walk-up sessions');
  await ensureOrgsBootstrapped();
  const deviceId = String(opts.deviceId || '').trim();
  const rowerName = String(opts.rowerName || '').trim().slice(0, 80);
  if (!deviceId) throw new Error('Boat is required');
  if (!rowerName) throw new Error('Name is required');

  const sql = await getSql();
  // One open walk-up per boat — close any prior open walk-up on this device.
  await sql`
    UPDATE rnz_sessions
    SET ended_at = COALESCE(ended_at, NOW()),
        updated_at = NOW()
    WHERE org_id = ${orgId}
      AND unique_id = ${deviceId}
      AND source = 'walkup'
      AND ended_at IS NULL
  `;

  const dev = await ensureDevice(orgId, deviceId, rowerName);
  const sessionId = `walkup-${orgId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await sql`
    INSERT INTO rnz_sessions (
      org_id, session_id, device_ref, unique_id, athlete_id, rower_name, source, started_at, updated_at
    )
    VALUES (
      ${orgId}, ${sessionId}, ${dev.id}, ${deviceId}, ${rowerName}, ${rowerName}, 'walkup', NOW(), NOW()
    )
  `;
  await sql`
    UPDATE rnz_devices
    SET last_seen_at = NOW(),
        athlete_id = COALESCE(${rowerName}, athlete_id)
    WHERE org_id = ${orgId} AND unique_id = ${deviceId}
  `;
  return {
    sessionId,
    deviceId,
    rowerName,
    startedAt: new Date().toISOString(),
  };
}

/**
 * @returns {Promise<{ sessionId: string, deviceId: string, rowerName: string, startedAt: string, endedAt: string } | null>}
 */
async function endWalkupSession(orgId, sessionId) {
  if (!hasDb()) return null;
  await ensureOrgsBootstrapped();
  const sql = await getSql();
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  const rows = await sql`
    UPDATE rnz_sessions
    SET ended_at = COALESCE(ended_at, NOW()),
        updated_at = NOW()
    WHERE org_id = ${orgId}
      AND session_id = ${sid}
      AND source = 'walkup'
    RETURNING session_id, unique_id, rower_name, athlete_id, started_at, ended_at
  `;
  const row = rows.rows[0];
  if (!row) return null;
  return {
    sessionId: String(row.session_id),
    deviceId: String(row.unique_id),
    rowerName: String(row.rower_name || row.athlete_id || ''),
    startedAt: new Date(row.started_at).toISOString(),
    endedAt: new Date(row.ended_at).toISOString(),
  };
}

/**
 * Open walk-up sessions (no GPS) for Manager on-water tickets.
 * @returns {Promise<Array<{ sessionId: string, deviceId: string, rowerName: string, startedAtMs: number }>>}
 */
async function listOpenWalkupSessions(orgId) {
  if (!hasDb()) return [];
  try {
    await ensureOrgsBootstrapped();
    const sql = await getSql();
    const rows = await sql`
      SELECT session_id, unique_id, rower_name, athlete_id, started_at, updated_at
      FROM rnz_sessions
      WHERE org_id = ${orgId}
        AND source = 'walkup'
        AND ended_at IS NULL
      ORDER BY started_at DESC
      LIMIT 200
    `;
    return rows.rows.map((row) => ({
      sessionId: String(row.session_id),
      deviceId: String(row.unique_id),
      rowerName: String(row.rower_name || row.athlete_id || '').trim() || null,
      startedAtMs: new Date(row.started_at).getTime(),
      updatedAtMs: new Date(row.updated_at || row.started_at).getTime(),
    }));
  } catch (err) {
    console.error('[db] listOpenWalkupSessions failed:', err);
    return [];
  }
}

/**
 * Touch open walk-up sessions so they stay "online" while the check-in page is open.
 */
async function heartbeatWalkupSession(orgId, sessionId) {
  if (!hasDb()) return false;
  await ensureOrgsBootstrapped();
  const sql = await getSql();
  const sid = String(sessionId || '').trim();
  if (!sid) return false;
  const rows = await sql`
    UPDATE rnz_sessions
    SET updated_at = NOW()
    WHERE org_id = ${orgId}
      AND session_id = ${sid}
      AND source = 'walkup'
      AND ended_at IS NULL
    RETURNING unique_id
  `;
  const row = rows.rows[0];
  if (!row) return false;
  await sql`
    UPDATE rnz_devices
    SET last_seen_at = NOW()
    WHERE org_id = ${orgId} AND unique_id = ${row.unique_id}
  `;
  return true;
}

/**
 * @param {import('@vercel/postgres').QueryResultRow} row
 */
function derivedFromRow(row) {
  /** @type {Record<string, unknown>} */
  const derived = {};
  if (row.stroke_rate != null) derived.strokeRate = Number(row.stroke_rate);
  if (row.capsize === true) derived.capsize = true;
  if (row.tilt_deg != null) derived.tiltDeg = Number(row.tilt_deg);
  if (row.battery_pct != null) derived.batteryPct = Number(row.battery_pct);
  if (row.heartbeat === true) derived.heartbeat = true;
  return Object.keys(derived).length ? derived : undefined;
}

/**
 * @param {Array<{ t: number, gps?: object, motion?: object, hr?: object, derived?: object }>} samples
 */
async function insertSamples(orgId, sessionId, deviceRef, uniqueId, samples) {
  const sql = await getSql();
  const packed = samples.map((s) => {
    const d = s.derived || {};
    return {
      t_ms: Number(s.t),
      latitude: s.gps?.lat ?? null,
      longitude: s.gps?.lon ?? null,
      accuracy: s.gps?.acc ?? null,
      speed: s.gps?.spd ?? null,
      course: s.gps?.hdg ?? null,
      compass_deg: s.gps?.compass ?? null,
      altitude: s.gps?.alt ?? null,
      hr: s.hr?.bpm ?? null,
      ax: s.motion?.ax ?? null,
      ay: s.motion?.ay ?? null,
      az: s.motion?.az ?? null,
      stroke_rate: d.strokeRate ?? null,
      capsize: d.capsize === true ? true : d.capsize === false ? false : null,
      tilt_deg: d.tiltDeg ?? null,
      battery_pct:
        d.batteryPct != null && Number.isFinite(Number(d.batteryPct))
          ? Math.round(Number(d.batteryPct))
          : null,
      heartbeat: d.heartbeat === true ? true : null,
      gps_fix_ms:
        s.gps?.fixMs != null && Number.isFinite(Number(s.gps.fixMs))
          ? Number(s.gps.fixMs)
          : null,
      gps_provider:
        typeof s.gps?.provider === 'string' && s.gps.provider.trim()
          ? s.gps.provider.trim().slice(0, 32)
          : null,
      gps_sample_source:
        typeof s.gps?.sampleSource === 'string' && s.gps.sampleSource.trim()
          ? s.gps.sampleSource.trim().slice(0, 32)
          : null,
    };
  });
  await sql`
    INSERT INTO rnz_samples (
      org_id, session_id, device_ref, unique_id, t_ms,
      latitude, longitude, accuracy, speed, course, compass_deg, altitude,
      hr, ax, ay, az, stroke_rate, capsize, tilt_deg, battery_pct, heartbeat, gps_fix_ms,
      gps_provider, gps_sample_source
    )
    SELECT
      ${orgId}::int, ${sessionId}::text, ${deviceRef}::int, ${uniqueId}::text,
      x.t_ms, x.latitude, x.longitude, x.accuracy, x.speed, x.course, x.compass_deg, x.altitude,
      x.hr, x.ax, x.ay, x.az, x.stroke_rate, x.capsize, x.tilt_deg, x.battery_pct, x.heartbeat,
      x.gps_fix_ms, x.gps_provider, x.gps_sample_source
    FROM jsonb_to_recordset(${JSON.stringify(packed)}::jsonb) AS x(
      t_ms bigint,
      latitude double precision,
      longitude double precision,
      accuracy double precision,
      speed double precision,
      course double precision,
      compass_deg double precision,
      altitude double precision,
      hr integer,
      ax double precision,
      ay double precision,
      az double precision,
      stroke_rate double precision,
      capsize boolean,
      tilt_deg double precision,
      battery_pct smallint,
      heartbeat boolean,
      gps_fix_ms bigint,
      gps_provider text,
      gps_sample_source text
    )
  `;
}

function gpsDistanceMeters(aLat, aLon, bLat, bLon) {
  const dLatM = (aLat - bLat) * 111320;
  const dLonM = (aLon - bLon) * 111320 * Math.cos(((aLat + bLat) / 2) * (Math.PI / 180));
  return Math.hypot(dLatM, dLonM);
}

/** Registry speed from position delta only — never phone gps.spd. */
function mergeGpsSpeedMps(derived) {
  if (derived == null || !Number.isFinite(Number(derived)) || Number(derived) <= 0) {
    return null;
  }
  return Math.round(Math.min(Math.max(Number(derived), 0), 12) * 100) / 100;
}

function derivedGpsSpeedMps(prev, next) {
  if (!prev || !next) return null;
  const dt = (Number(next.t) - Number(prev.t)) / 1000;
  if (!Number.isFinite(dt) || dt < 1 || dt > 45) return null;
  const dist = gpsDistanceMeters(prev.lat, prev.lon, next.lat, next.lon);
  if (!Number.isFinite(dist) || dist < 2) return null;
  const derived = dist / dt;
  return derived > 12 ? null : derived;
}

/**
 * @param {Array<{ t: number, gps?: object }>} samples
 */
async function updateDeviceLatestGps(orgId, uniqueId, samples) {
  const {
    isGpsFixOutlier,
    isGpsFixForMapPosition,
    pickEffectiveSampleTimeMs,
    gpsOutlierLimitsForMode,
    shouldKeepManagerWatchLivePin,
    shouldPreferManagerWatchLivePin,
  } = require('./gps-outlier');
  const orgSettings = await getOrgClientSettings(orgId);
  const outlierOpts = gpsOutlierLimitsForMode(orgSettings.predictMode);
  const sql = await getSql();
  const prevRows = await sql`
    SELECT last_gps_t_ms, last_lat, last_lon, last_gps_accuracy,
           last_gps_fix_ms, last_gps_sample_source
    FROM rnz_devices
    WHERE org_id = ${orgId} AND unique_id = ${String(uniqueId)}
    LIMIT 1
  `;
  const prev = prevRows.rows[0];
  const registryPrev =
    prev?.last_lat != null && prev?.last_lon != null
      ? {
          t: Number(prev.last_gps_t_ms),
          lat: Number(prev.last_lat),
          lon: Number(prev.last_lon),
          acc:
            prev.last_gps_accuracy != null && Number.isFinite(Number(prev.last_gps_accuracy))
              ? Number(prev.last_gps_accuracy)
              : null,
          fixMs:
            prev.last_gps_fix_ms != null && Number.isFinite(Number(prev.last_gps_fix_ms))
              ? Number(prev.last_gps_fix_ms)
              : null,
          sampleSource: prev.last_gps_sample_source || null,
        }
      : null;
  let best = null;
  const now = Date.now();
  for (const s of samples) {
    const lat = s.gps?.lat;
    const lon = s.gps?.lon;
    if (lat == null || lon == null) continue;
    const sampleSource =
      typeof s.gps?.sampleSource === 'string' && s.gps.sampleSource.trim()
        ? s.gps.sampleSource.trim().slice(0, 32)
        : null;
    const next = { lat: Number(lat), lon: Number(lon) };
    if (!isGpsFixForMapPosition(sampleSource, { prev: best || registryPrev, next })) {
      continue;
    }
    const fixMs =
      s.gps?.fixMs != null && Number.isFinite(Number(s.gps.fixMs))
        ? Number(s.gps.fixMs)
        : null;
    const t = pickEffectiveSampleTimeMs(s.t, fixMs, now, sampleSource, {
      spd: s.gps?.spd,
      lastKnown: s.gps?.lastKnown,
    });
    if (!Number.isFinite(t)) continue;
    const candidate = {
      t,
      fixMs,
      sampleSource,
    };
    const pinPrev = best || registryPrev;
    if (shouldKeepManagerWatchLivePin(pinPrev, candidate, now)) {
      continue;
    }
    if (
      !best ||
      t >= best.t ||
      sampleSource === 'last_known' ||
      shouldPreferManagerWatchLivePin(pinPrev, candidate)
    ) {
      best = {
        t,
        fixMs,
        lat: Number(lat),
        lon: Number(lon),
        acc:
          s.gps?.acc != null && Number.isFinite(Number(s.gps.acc))
            ? Number(s.gps.acc)
            : null,
        compass:
          s.gps?.compass != null && Number.isFinite(Number(s.gps.compass))
            ? Number(s.gps.compass)
            : null,
        provider:
          typeof s.gps?.provider === 'string' && s.gps.provider.trim()
            ? s.gps.provider.trim().slice(0, 32)
            : null,
        sampleSource:
          typeof s.gps?.sampleSource === 'string' && s.gps.sampleSource.trim()
            ? s.gps.sampleSource.trim().slice(0, 32)
            : null,
        spd: null,
      };
    }
  }
  if (!best) return;
  if (registryPrev) {
    if (isGpsFixOutlier(registryPrev, best, outlierOpts)) {
      return;
    }
    const derived = derivedGpsSpeedMps(registryPrev, best);
    if (derived != null) best.spd = mergeGpsSpeedMps(derived);
  }
  // last_known keeps satellite t/fixMs (no restamp-to-now). Bump write t
  // only enough to replace the previous pin when coords moved. manager_watch
  // replaces a newer fused/window_avg the same way — the GPS fixMs stays put.
  const replacingFused =
    best.sampleSource === 'manager_watch' &&
    registryPrev &&
    registryPrev.sampleSource !== 'manager_watch' &&
    registryPrev.sampleSource !== 'last_known';
  const writeT =
    (best.sampleSource === 'last_known' || replacingFused) &&
    registryPrev?.t != null &&
    Number.isFinite(registryPrev.t) &&
    best.t < registryPrev.t
      ? registryPrev.t
      : best.t;
  await sql`
    UPDATE rnz_devices
    SET last_gps_t_ms = ${writeT},
        last_gps_fix_ms = ${best.fixMs ?? null},
        last_lat = ${best.lat},
        last_lon = ${best.lon},
        last_gps_accuracy = ${best.acc},
        last_gps_speed = ${best.spd},
        last_gps_compass = ${best.compass ?? null},
        last_gps_provider = ${best.provider ?? null},
        last_gps_sample_source = ${best.sampleSource ?? null},
        last_gps_ingest_at = NOW()
    WHERE org_id = ${orgId}
      AND unique_id = ${String(uniqueId)}
      AND (last_gps_t_ms IS NULL OR last_gps_t_ms <= ${writeT})
  `;
}

/** Auto-clear sticky map alerts older than this (ms). */
const CAPSIZE_ALERT_MAX_AGE_MS = 12 * 60 * 60 * 1000;
/** Backfill motion-only capsize samples from last GPS within this window (ms). */
const CAPSIZE_GPS_BACKFILL_MAX_AGE_MS = 60 * 1000;
/**
 * Legacy: sustained rowing used to auto-clear sticky alerts.
 * Disabled — tip-then-right (and tip-then-row) must still need coach Acknowledge;
 * only Acknowledge + 12h max-age clear sticky.
 */
const CAPSIZE_ROWING_AUTO_CLEAR_ENABLED = false;
const CAPSIZE_ROWING_CLEAR_MS = 5 * 60 * 1000;
const CAPSIZE_ROWING_MIN_SPEED_MPS = 1.2;
/** Latest rowing fix must be this recent for auto-clear (ms). */
const CAPSIZE_ROWING_RECENT_MS = 3 * 60 * 1000;

function sampleHasCapsizeFlag(sample) {
  return sample?.derived?.capsize === true || sample?.capsize === true;
}

function sampleGpsFix(sample) {
  if (!sample?.gps) return null;
  const lat = Number(sample.gps.lat);
  const lon = Number(sample.gps.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (Math.abs(lat) < 1e-4 && Math.abs(lon) < 1e-4) return null;
  const t = Number(sample.t);
  if (!Number.isFinite(t)) return null;
  return {
    t,
    lat,
    lon,
    acc:
      sample.gps.acc != null && Number.isFinite(Number(sample.gps.acc))
        ? Number(sample.gps.acc)
        : null,
    spd:
      sample.gps.spd != null && Number.isFinite(Number(sample.gps.spd))
        ? Number(sample.gps.spd)
        : null,
    hdg:
      sample.gps.hdg != null && Number.isFinite(Number(sample.gps.hdg))
        ? Number(sample.gps.hdg)
        : null,
  };
}

function nearestGpsFix(sampleT, fixes, maxAgeMs) {
  let best = null;
  let bestDt = Infinity;
  for (const fix of fixes) {
    const dt = Math.abs(fix.t - sampleT);
    if (dt > maxAgeMs || dt >= bestDt) continue;
    best = fix;
    bestDt = dt;
  }
  return best;
}

function attachGpsToSample(sample, fix) {
  if (!fix) return;
  sample.gps = {
    lat: fix.lat,
    lon: fix.lon,
    ...(fix.acc != null ? { acc: fix.acc } : {}),
    ...(fix.spd != null ? { spd: fix.spd } : {}),
    ...(fix.hdg != null ? { hdg: fix.hdg } : {}),
  };
}

async function listDeviceGpsFixes(orgId, uniqueId, fromMs, toMs) {
  const sql = await getSql();
  const from = Number(fromMs);
  const to = Number(toMs);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return [];
  const rows = await sql`
    SELECT t_ms, latitude, longitude, accuracy, speed, course
    FROM rnz_samples
    WHERE org_id = ${orgId}
      AND unique_id = ${String(uniqueId)}
      AND t_ms >= ${from}
      AND t_ms <= ${to}
      AND latitude IS NOT NULL
      AND longitude IS NOT NULL
    ORDER BY t_ms ASC
    LIMIT 800
  `;
  return rows.rows.map((row) => ({
    t: Number(row.t_ms),
    lat: Number(row.latitude),
    lon: Number(row.longitude),
    acc:
      row.accuracy != null && Number.isFinite(Number(row.accuracy))
        ? Number(row.accuracy)
        : null,
    spd: row.speed != null && Number.isFinite(Number(row.speed)) ? Number(row.speed) : null,
    hdg: row.course != null && Number.isFinite(Number(row.course)) ? Number(row.course) : null,
  }));
}

async function markCapsizeSample(orgId, uniqueId, tMs, pin = {}) {
  const sql = await getSql();
  const t = Number(tMs);
  if (!Number.isFinite(t)) return 0;
  const lat = pin.lat != null && Number.isFinite(Number(pin.lat)) ? Number(pin.lat) : null;
  const lon = pin.lon != null && Number.isFinite(Number(pin.lon)) ? Number(pin.lon) : null;
  const rows = await sql`
    UPDATE rnz_samples
    SET capsize = true,
        latitude = COALESCE(latitude, ${lat}),
        longitude = COALESCE(longitude, ${lon})
    WHERE org_id = ${orgId}
      AND unique_id = ${String(uniqueId)}
      AND t_ms = ${t}
    RETURNING id
  `;
  return rows.rows.length;
}

async function fetchDeviceLastGps(orgId, uniqueId) {
  const sql = await getSql();
  const rows = await sql`
    SELECT last_gps_t_ms, last_lat, last_lon, last_gps_accuracy
    FROM rnz_devices
    WHERE org_id = ${orgId} AND unique_id = ${String(uniqueId)}
    LIMIT 1
  `;
  const row = rows.rows[0];
  if (!row?.last_gps_t_ms || row.last_lat == null || row.last_lon == null) return null;
  return {
    t: Number(row.last_gps_t_ms),
    lat: Number(row.last_lat),
    lon: Number(row.last_lon),
    acc:
      row.last_gps_accuracy != null && Number.isFinite(Number(row.last_gps_accuracy))
        ? Number(row.last_gps_accuracy)
        : null,
    spd: null,
    hdg: null,
  };
}

/** Attach last-known GPS to motion-only capsize samples (server-side; no app update). */
async function backfillCapsizeGpsOnSamples(orgId, uniqueId, samples) {
  if (!samples.length) return;
  let needs = false;
  for (const s of samples) {
    if (sampleHasCapsizeFlag(s) && !sampleGpsFix(s)) {
      needs = true;
      break;
    }
  }
  if (!needs) return;

  /** @type {Array<{ t: number, lat: number, lon: number, acc: number|null, spd: number|null, hdg: number|null }>} */
  const batchFixes = [];
  for (const s of samples) {
    const fix = sampleGpsFix(s);
    if (fix) batchFixes.push(fix);
  }
  const deviceFix = await fetchDeviceLastGps(orgId, uniqueId);

  for (const s of samples) {
    if (!sampleHasCapsizeFlag(s) || sampleGpsFix(s)) continue;
    const t = Number(s.t);
    if (!Number.isFinite(t)) continue;
    const fromBatch = nearestGpsFix(t, batchFixes, CAPSIZE_GPS_BACKFILL_MAX_AGE_MS);
    const fromDevice =
      deviceFix && Math.abs(deviceFix.t - t) <= CAPSIZE_GPS_BACKFILL_MAX_AGE_MS
        ? deviceFix
        : null;
    let fix = fromBatch || fromDevice;
    if (fromBatch && fromDevice) {
      fix =
        Math.abs(fromBatch.t - t) <= Math.abs(fromDevice.t - t) ? fromBatch : fromDevice;
    }
    attachGpsToSample(s, fix);
  }
}

async function expireStaleCapsizeAlertsDb(orgId) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const rows = await sql`
    UPDATE rnz_devices
    SET capsize_alert_active = false,
        capsize_alert_at = NULL,
        capsize_cleared_at = NOW(),
        capsize_responding = false,
        capsize_responding_by = NULL,
        capsize_responding_at = NULL,
        capsize_responding_source = NULL
    WHERE org_id = ${orgId}
      AND capsize_alert_active = true
      AND capsize_alert_at IS NOT NULL
      AND capsize_alert_at < NOW() - INTERVAL '12 hours'
    RETURNING unique_id
  `;
  return rows.rows.map((row) => String(row.unique_id));
}

/**
 * Clear active alert when the boat rows normally for CAPSIZE_ROWING_CLEAR_MS after the last capsize sample.
 * Currently disabled (CAPSIZE_ROWING_AUTO_CLEAR_ENABLED) so sticky stays until Acknowledge.
 * @returns {Promise<boolean>}
 */
async function evaluateCapsizeAutoClear(orgId, uniqueId) {
  if (!CAPSIZE_ROWING_AUTO_CLEAR_ENABLED) return false;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const meta = await sql`
    SELECT capsize_alert_active, capsize_alert_at
    FROM rnz_devices
    WHERE org_id = ${orgId} AND unique_id = ${String(uniqueId)}
    LIMIT 1
  `;
  const row = meta.rows[0];
  if (!row?.capsize_alert_active || !row.capsize_alert_at) return false;

  const alertAtMs = new Date(row.capsize_alert_at).getTime();
  if (!Number.isFinite(alertAtMs)) return false;
  const now = Date.now();
  if (now - alertAtMs < CAPSIZE_ROWING_CLEAR_MS) return false;

  const sampleRows = await sql`
    SELECT t_ms, latitude, longitude, speed, capsize
    FROM rnz_samples
    WHERE org_id = ${orgId}
      AND unique_id = ${String(uniqueId)}
      AND t_ms >= ${alertAtMs}
    ORDER BY t_ms ASC
    LIMIT 10000
  `;

  let lastCapsizeT = alertAtMs;
  /** @type {number[]} */
  const rowingTimes = [];
  for (const s of sampleRows.rows) {
    const t = Number(s.t_ms);
    if (!Number.isFinite(t)) continue;
    if (s.capsize === true) {
      lastCapsizeT = Math.max(lastCapsizeT, t);
      continue;
    }
    if (s.latitude == null || s.longitude == null) continue;
    const spd = s.speed != null ? Number(s.speed) : null;
    if (spd != null && spd >= CAPSIZE_ROWING_MIN_SPEED_MPS) {
      rowingTimes.push(t);
    }
  }

  if (rowingTimes.length < 2) return false;
  const afterCapsize = rowingTimes.filter((t) => t >= lastCapsizeT);
  if (afterCapsize.length < 2) return false;
  const spanMs = afterCapsize[afterCapsize.length - 1] - afterCapsize[0];
  if (spanMs < CAPSIZE_ROWING_CLEAR_MS) return false;
  if (now - afterCapsize[afterCapsize.length - 1] > CAPSIZE_ROWING_RECENT_MS) return false;

  await clearCapsizeAlertDb(orgId, uniqueId);
  return true;
}

/**
 * Expire old alerts and optionally auto-clear after sustained normal rowing.
 * @returns {Promise<string[]>} cleared device unique_ids
 */
async function maintainCapsizeAlerts(orgId, uniqueId, opts = {}) {
  /** @type {string[]} */
  const cleared = await expireStaleCapsizeAlertsDb(orgId);
  if (opts.raisedCapsize || !uniqueId) return cleared;
  if (await evaluateCapsizeAutoClear(orgId, uniqueId)) {
    cleared.push(String(uniqueId));
  }
  return cleared;
}

async function setCapsizeHoldUntilUpright(orgId, uniqueId, hold) {
  if (!hasDb() || !uniqueId) return;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  await sql`
    UPDATE rnz_devices
    SET capsize_hold_until_upright = ${Boolean(hold)}
    WHERE org_id = ${orgId} AND unique_id = ${String(uniqueId)}
  `;
}

async function getCapsizeHoldUntilUpright(orgId, uniqueId) {
  if (!hasDb() || !uniqueId) return false;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const rows = await sql`
    SELECT capsize_hold_until_upright
    FROM rnz_devices
    WHERE org_id = ${orgId} AND unique_id = ${String(uniqueId)}
    LIMIT 1
  `;
  return Boolean(rows.rows[0]?.capsize_hold_until_upright);
}

async function raiseCapsizeAlert(orgId, uniqueId, sampleTms) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  if (await getCapsizeHoldUntilUpright(orgId, uniqueId)) return;
  const t =
    sampleTms != null && Number.isFinite(Number(sampleTms))
      ? Number(sampleTms)
      : Date.now();
  // Shared across Vercel instances — block re-arm for 60s after crew-safe.
  const rearmCooldownMs = 60_000;
  // Bump capsize_alert_at on each new tip. Keep an in-flight "on the way" claim.
  await sql`
    UPDATE rnz_devices
    SET capsize_alert_active = true,
        capsize_alert_at = GREATEST(
          COALESCE(capsize_alert_at, to_timestamp(${t} / 1000.0)),
          to_timestamp(${t} / 1000.0)
        ),
        capsize_responding = CASE WHEN capsize_alert_active THEN capsize_responding ELSE false END,
        capsize_responding_by = CASE WHEN capsize_alert_active THEN capsize_responding_by ELSE NULL END,
        capsize_responding_at = CASE WHEN capsize_alert_active THEN capsize_responding_at ELSE NULL END,
        capsize_responding_source = CASE WHEN capsize_alert_active THEN capsize_responding_source ELSE NULL END
    WHERE org_id = ${orgId}
      AND unique_id = ${String(uniqueId)}
      AND (
        capsize_cleared_at IS NULL
        OR (
          ${t} > (EXTRACT(EPOCH FROM capsize_cleared_at) * 1000)
          AND capsize_cleared_at < NOW() - (${rearmCooldownMs} * INTERVAL '1 millisecond')
        )
      )
  `;
}

async function clearCapsizeAlertDb(orgId, uniqueId) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  if (uniqueId) {
    await sql`
      UPDATE rnz_devices
      SET capsize_alert_active = false,
          capsize_alert_at = NULL,
          capsize_cleared_at = NOW(),
          capsize_responding = false,
          capsize_responding_by = NULL,
          capsize_responding_at = NULL,
          capsize_responding_source = NULL
      WHERE org_id = ${orgId} AND unique_id = ${String(uniqueId)}
    `;
    return;
  }
  await sql`
    UPDATE rnz_devices
    SET capsize_alert_active = false,
        capsize_alert_at = NULL,
        capsize_cleared_at = NOW(),
        capsize_responding = false,
        capsize_responding_by = NULL,
        capsize_responding_at = NULL,
        capsize_responding_source = NULL
    WHERE org_id = ${orgId} AND capsize_alert_active = true
  `;
}

async function markCapsizeRespondingDb(orgId, uniqueId, ackedBy, ackSource) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const by = String(ackedBy || '').trim() || null;
  const source = String(ackSource || '').trim() || null;
  if (uniqueId) {
    await sql`
      UPDATE rnz_devices
      SET capsize_responding = true,
          capsize_responding_by = ${by},
          capsize_responding_at = NOW(),
          capsize_responding_source = ${source}
      WHERE org_id = ${orgId}
        AND unique_id = ${String(uniqueId)}
        AND capsize_alert_active = true
    `;
    return;
  }
  await sql`
    UPDATE rnz_devices
    SET capsize_responding = true,
        capsize_responding_by = ${by},
        capsize_responding_at = NOW(),
        capsize_responding_source = ${source}
    WHERE org_id = ${orgId} AND capsize_alert_active = true
  `;
}

/** Wall-clock ms of last Acknowledge clear (0 if never). */
async function getCapsizeClearedAtMs(orgId, uniqueId) {
  if (!hasDb() || !uniqueId) return 0;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const rows = await sql`
    SELECT capsize_cleared_at
    FROM rnz_devices
    WHERE org_id = ${orgId} AND unique_id = ${String(uniqueId)}
    LIMIT 1
  `;
  const at = rows.rows[0]?.capsize_cleared_at;
  if (!at) return 0;
  const ms = new Date(at).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

async function getCapsizeAlerts(orgId) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const rows = await sql`
    SELECT unique_id, capsize_alert_at, capsize_responding, capsize_responding_by,
           capsize_responding_at, capsize_responding_source
    FROM rnz_devices
    WHERE org_id = ${orgId} AND capsize_alert_active = true
  `;
  const map = new Map();
  for (const row of rows.rows) {
    const responding = Boolean(row.capsize_responding);
    map.set(String(row.unique_id), {
      active: true,
      atMs: row.capsize_alert_at ? new Date(row.capsize_alert_at).getTime() : null,
      phase: responding ? 'responding' : 'active',
      respondingBy: row.capsize_responding_by ? String(row.capsize_responding_by) : null,
      respondingSource: row.capsize_responding_source
        ? String(row.capsize_responding_source)
        : null,
      respondingAt: row.capsize_responding_at
        ? new Date(row.capsize_responding_at).getTime()
        : null,
    });
  }
  return map;
}

async function persistBatch(orgId, sessionId, deviceId, athleteId, samples, boatMeta = {}) {
  if (!hasDb() || !samples.length) return { ok: false, cleared: [] };
  const { reconcileSampleTimes } = require('./gps-outlier');
  reconcileSampleTimes(samples);
  await ensureOrgsBootstrapped();
  const dev = await ensureDevice(orgId, deviceId, athleteId);
  await upsertSession(orgId, sessionId, dev.id, deviceId, athleteId, boatMeta);
  await backfillCapsizeGpsOnSamples(orgId, deviceId, samples);
  await insertSamples(orgId, sessionId, dev.id, deviceId, samples);
  await updateDeviceLatestGps(orgId, deviceId, samples);
  // capsizeCleared (phone upright) is telemetry/local UX only — do not clear sticky DB alert.
  // Tip samples in the same batch (or tip-only reconnect) still raise; clear only via crew-safe / max-age.
  // Athlete recall clears via ingest-store → clearCapsizeAlert; this path only holds re-arm until upright.
  let maxCapsizeT = null;
  let recalled = false;
  let uprightClear = false;
  for (const sample of samples) {
    const derived = sample?.derived || {};
    if (derived.capsizeRecalled === true) recalled = true;
    if (derived.capsizeCleared === true) uprightClear = true;
    if (sample?.derived?.capsize === true) {
      const t = Number(sample.t);
      if (Number.isFinite(t) && (maxCapsizeT == null || t > maxCapsizeT)) maxCapsizeT = t;
    }
  }
  if (recalled) await setCapsizeHoldUntilUpright(orgId, deviceId, true);
  const hold = recalled || (await getCapsizeHoldUntilUpright(orgId, deviceId));
  const raisedCapsize = maxCapsizeT != null && !recalled && !hold;
  if (raisedCapsize) await raiseCapsizeAlert(orgId, deviceId, maxCapsizeT);
  if (uprightClear) await setCapsizeHoldUntilUpright(orgId, deviceId, false);
  const cleared = await maintainCapsizeAlerts(orgId, deviceId, { raisedCapsize });
  return { ok: true, cleared };
}

async function resolveDevice(orgId, deviceIdParam, uniqueIdParam) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  if (uniqueIdParam) {
    const rows = await sql`
      SELECT id, unique_id, athlete_id, name FROM rnz_devices
      WHERE org_id = ${orgId} AND unique_id = ${uniqueIdParam} LIMIT 1
    `;
    return rows.rows[0] || null;
  }
  const n = Number(deviceIdParam);
  if (Number.isFinite(n)) {
    const rows = await sql`
      SELECT id, unique_id, athlete_id, name FROM rnz_devices
      WHERE org_id = ${orgId} AND id = ${n} LIMIT 1
    `;
    return rows.rows[0] || null;
  }
  return null;
}

/** Prefer magnetometer bow heading; fall back to GPS course when moving. */
function resolveCourseFromRow(row) {
  const compass =
    row.compass_deg != null && Number.isFinite(Number(row.compass_deg))
      ? Number(row.compass_deg)
      : null;
  if (compass != null) return compass;
  const spd =
    row.speed != null && Number.isFinite(Number(row.speed)) ? Number(row.speed) : 0;
  const hdg =
    row.course != null && Number.isFinite(Number(row.course)) ? Number(row.course) : null;
  if (spd >= 1.2 && hdg != null) return hdg;
  return hdg ?? 0;
}

/**
 * Infer boat class from device name / uniqueId (e.g. "W1x Emma" → "W1x").
 * Used when outing identity was never set so RowSafe/Manager still have a label.
 * @param {string|null|undefined} uniqueId
 * @returns {string|null}
 */
function inferBoatClassFromDeviceId(uniqueId) {
  const raw = String(uniqueId || '').trim();
  if (!raw) return null;
  const re = /(?:^|[^A-Z0-9])([BJL]?)([MW])([1248])([X+\-])(?=[^A-Z0-9]|$)/i;
  const m = re.exec(raw);
  if (!m) return null;
  const prefix = (m[1] || '').toUpperCase();
  const gender = m[2].toUpperCase();
  const seats = m[3];
  let type = m[4];
  if (type === 'X' || type === 'x') type = 'x';
  else if (type === '+') type = '+';
  else type = '-';
  return `${prefix}${gender}${seats}${type}`;
}

/**
 * Live snapshot freshness for RowSafe: prefer wall-clock GPS / last ingest over
 * sample `t_ms`, which can lag far behind when the phone clock is skewed.
 * @param {{ t_ms?: number|null, last_gps_fix_ms?: number|null, last_seen_ms?: number|null, live_t_ms?: number|null }} row
 */
function resolveLiveFixMs(row) {
  const candidates = [row.live_t_ms, row.last_gps_fix_ms, row.last_seen_ms, row.t_ms]
    .map((v) => Number(v))
    .filter((n) => Number.isFinite(n) && n > 0);
  return candidates.length ? Math.max(...candidates) : Date.now();
}

function rowToTraccarPosition(row) {
  const sampleMs = Number(row.t_ms);
  const liveMs = resolveLiveFixMs(row);
  const fix = new Date(liveMs).toISOString();
  const attrs = {};
  if (Number.isFinite(sampleMs) && sampleMs > 0 && Math.abs(sampleMs - liveMs) > 2000) {
    attrs.sampleTms = sampleMs;
  }
  if (row.hr != null) {
    attrs.hr = row.hr;
    attrs.heartRate = row.hr;
  }
  if (row.ax != null) {
    attrs.ax = row.ax;
    attrs.ay = row.ay;
    attrs.az = row.az;
  }
  if (row.stroke_rate != null) attrs.strokeRate = Number(row.stroke_rate);
  if (row.capsize === true) attrs.capsize = true;
  if (row.tilt_deg != null) attrs.tiltDeg = Number(row.tilt_deg);
  if (row.battery_pct != null) attrs.batteryPct = Number(row.battery_pct);
  if (row.heartbeat === true) attrs.heartbeat = true;
  if (row.compass_deg != null && Number.isFinite(Number(row.compass_deg))) {
    attrs.compass = Number(row.compass_deg);
  }
  return {
    id: Number(row.id),
    deviceId: Number(row.device_ref),
    latitude: row.latitude,
    longitude: row.longitude,
    altitude: row.altitude ?? 0,
    speed: row.speed ?? 0,
    course: resolveCourseFromRow(row),
    accuracy: row.accuracy ?? 0,
    fixTime: fix,
    deviceTime: fix,
    serverTime: fix,
    attributes: attrs,
    deviceName: row.unique_id,
  };
}

async function getRoutePositions(orgId, deviceRef, fromIso, toIso) {
  const sql = await getSql();
  const fromMs = new Date(fromIso).getTime();
  const toMs = new Date(toIso).getTime();
  const rows = await sql`
    SELECT id, device_ref, unique_id, t_ms, latitude, longitude, accuracy, speed, course, compass_deg, altitude, hr, ax, ay, az,
      stroke_rate, capsize, tilt_deg
    FROM rnz_samples
    WHERE org_id = ${orgId}
      AND device_ref = ${deviceRef}
      AND t_ms >= ${fromMs}
      AND t_ms <= ${toMs}
      AND latitude IS NOT NULL
      AND longitude IS NOT NULL
    ORDER BY t_ms ASC
    LIMIT 50000
  `;
  return rows.rows.map(rowToTraccarPosition);
}

async function getLatestTraccarPositions(orgId, onlineMs = 30000) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const now = Date.now();
  const staleCutoff = now - Math.max(onlineMs, 3600_000);
  const telCutoff = now - Math.max(onlineMs, 120_000);
  // GPS lat/lon/fix time from device registry (same source as /api/map-positions).
  // Latest sample row supplies telemetry only (stroke, compass, HR, etc.).
  const rows = await sql`
    SELECT DISTINCT ON (d.id)
      COALESCE(s.id, d.id) AS id,
      d.id AS device_ref,
      d.unique_id,
      d.last_gps_t_ms AS t_ms,
      d.last_gps_fix_ms,
      (EXTRACT(EPOCH FROM d.last_seen_at) * 1000)::bigint AS last_seen_ms,
      d.last_lat AS latitude,
      d.last_lon AS longitude,
      d.last_gps_accuracy AS accuracy,
      d.last_gps_speed AS speed,
      s.course,
      s.compass_deg,
      s.altitude,
      s.hr,
      s.ax,
      s.ay,
      s.az,
      s.stroke_rate,
      s.capsize,
      s.tilt_deg,
      s.battery_pct,
      s.heartbeat
    FROM rnz_devices d
    LEFT JOIN LATERAL (
      SELECT *
      FROM rnz_samples
      WHERE org_id = ${orgId}
        AND unique_id = d.unique_id
        AND t_ms >= ${telCutoff}
      ORDER BY t_ms DESC
      LIMIT 1
    ) s ON TRUE
    WHERE d.org_id = ${orgId}
      AND d.last_gps_t_ms IS NOT NULL
      AND d.last_lat IS NOT NULL
      AND d.last_lon IS NOT NULL
      AND GREATEST(
        COALESCE(d.last_gps_fix_ms, 0),
        COALESCE((EXTRACT(EPOCH FROM d.last_seen_at) * 1000)::bigint, 0),
        COALESCE(d.last_gps_t_ms, 0)
      ) >= ${staleCutoff}
    ORDER BY d.id
  `;
  // deviceId must match listRegistryDevices().id so RowSafe can join positions[d.id].
  return rows.rows.map((row) =>
    rowToTraccarPosition({
      id: Number(row.id),
      device_ref: Number(row.device_ref),
      unique_id: row.unique_id,
      t_ms: Number(row.t_ms),
      last_gps_fix_ms:
        row.last_gps_fix_ms != null && Number.isFinite(Number(row.last_gps_fix_ms))
          ? Number(row.last_gps_fix_ms)
          : null,
      last_seen_ms:
        row.last_seen_ms != null && Number.isFinite(Number(row.last_seen_ms))
          ? Number(row.last_seen_ms)
          : null,
      latitude: row.latitude,
      longitude: row.longitude,
      accuracy: row.accuracy,
      speed: row.speed,
      course: row.course,
      compass_deg: row.compass_deg,
      altitude: row.altitude,
      hr: row.hr,
      ax: row.ax,
      ay: row.ay,
      az: row.az,
      stroke_rate: row.stroke_rate,
      capsize: row.capsize === true,
      tilt_deg: row.tilt_deg,
      battery_pct: row.battery_pct,
      heartbeat: row.heartbeat === true,
    }),
  );
}

/**
 * Recent samples grouped by device (for dashboard when Postgres is enabled).
 * @returns {Promise<Map<string, { deviceId: string, athleteId: string|null, sessionId: string, samples: object[], lastSeenMs: number, firstSeenMs: number }>>}
 */
async function fetchRecentSamplesByDevice(orgId, windowMs) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const cutoff = Date.now() - windowMs;
  const rows = await sql`
    SELECT s.unique_id, s.session_id, s.t_ms,
      s.latitude, s.longitude, s.accuracy, s.speed, s.course, s.compass_deg, s.altitude,
      s.hr, s.ax, s.ay, s.az, s.stroke_rate, s.capsize, s.tilt_deg,
      s.battery_pct, s.heartbeat,
      d.athlete_id
    FROM rnz_samples s
    LEFT JOIN rnz_devices d ON d.org_id = s.org_id AND d.unique_id = s.unique_id
    WHERE s.org_id = ${orgId}
      AND s.t_ms >= ${cutoff}
    ORDER BY s.unique_id, s.t_ms ASC
    LIMIT 80000
  `;

  /** @type {Map<string, object>} */
  const byDevice = new Map();
  for (const row of rows.rows) {
    const uid = String(row.unique_id);
    let entry = byDevice.get(uid);
    const t = Number(row.t_ms);
    const sample = {
      t,
      gps:
        row.latitude != null
          ? {
              lat: row.latitude,
              lon: row.longitude,
              acc: row.accuracy,
              spd: row.speed,
              hdg: row.course,
              alt: row.altitude,
              ...(row.compass_deg != null && Number.isFinite(Number(row.compass_deg))
                ? { compass: Number(row.compass_deg) }
                : {}),
            }
          : undefined,
      hr: row.hr != null ? { bpm: row.hr } : undefined,
      motion:
        row.ax != null ? { ax: row.ax, ay: row.ay, az: row.az } : undefined,
    };
    const derived = derivedFromRow(row);
    if (derived) sample.derived = derived;
    if (!entry) {
      entry = {
        deviceId: uid,
        athleteId: row.athlete_id || null,
        sessionId: String(row.session_id),
        samples: [],
        lastSeenMs: t,
        firstSeenMs: t,
      };
      byDevice.set(uid, entry);
    }
    entry.samples.push(sample);
    if (t >= entry.lastSeenMs) {
      entry.lastSeenMs = t;
      entry.sessionId = String(row.session_id);
    }
    if (t < entry.firstSeenMs) entry.firstSeenMs = t;
    if (row.athlete_id) entry.athleteId = row.athlete_id;
  }
  return byDevice;
}

async function getLatestRowingTelemetry(orgId, windowMs = 120000) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const cutoff = Date.now() - windowMs;
  const rows = await sql`
    SELECT DISTINCT ON (unique_id)
      unique_id, t_ms, capsize, tilt_deg, stroke_rate
    FROM rnz_samples
    WHERE org_id = ${orgId}
      AND t_ms >= ${cutoff}
    ORDER BY unique_id, t_ms DESC
  `;
  const map = new Map();
  for (const row of rows.rows) {
    map.set(String(row.unique_id), {
      t: Number(row.t_ms),
      capsize: row.capsize === true,
      tiltDeg: row.tilt_deg != null ? Number(row.tilt_deg) : null,
      strokeRate: row.stroke_rate != null ? Number(row.stroke_rate) : null,
    });
  }
  return map;
}

/**
 * Latest battery reading per device (native reports ~every 10 min — no short window).
 * @returns {Promise<Map<string, { t: number, pct: number }>>}
 */
async function getLatestBatteryByDevice(orgId) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  // Battery is reported ~every 10 min — limit scan to recent samples (full-table DISTINCT ON timed out).
  const cutoff = Date.now() - 7 * 86400000;
  const rows = await sql`
    SELECT DISTINCT ON (unique_id)
      unique_id, t_ms, battery_pct
    FROM rnz_samples
    WHERE org_id = ${orgId}
      AND battery_pct IS NOT NULL
      AND t_ms >= ${cutoff}
    ORDER BY unique_id, t_ms DESC
  `;
  /** @type {Map<string, { t: number, pct: number }>} */
  const map = new Map();
  for (const row of rows.rows) {
    map.set(String(row.unique_id), {
      t: Number(row.t_ms),
      pct: Math.max(0, Math.min(100, Number(row.battery_pct))),
    });
  }
  return map;
}

/**
 * Latest stored stroke rate per device (attached to GPS uploads by native/WebView).
 * @returns {Promise<Map<string, { t: number, strokeRate: number }>>}
 */
async function getLatestStrokeByDevice(orgId, windowMs = 120000) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const cutoff = Date.now() - windowMs;
  const rows = await sql`
    SELECT DISTINCT ON (unique_id)
      unique_id, t_ms, stroke_rate
    FROM rnz_samples
    WHERE org_id = ${orgId}
      AND stroke_rate IS NOT NULL
      AND t_ms >= ${cutoff}
    ORDER BY unique_id, t_ms DESC
  `;
  /** @type {Map<string, { t: number, strokeRate: number }>} */
  const map = new Map();
  for (const row of rows.rows) {
    map.set(String(row.unique_id), {
      t: Number(row.t_ms),
      strokeRate: Number(row.stroke_rate),
    });
  }
  return map;
}

/**
 * Recent stroke-rate readings per device for dashboard median smoothing.
 * @returns {Promise<Map<string, { t: number, strokeRate: number }[]>>}
 */
async function getRecentStrokeRatesByDevice(orgId, windowMs = 15000, limitPerDevice = 20) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const cutoff = Date.now() - windowMs;
  const cap = Math.max(3, Math.min(Number(limitPerDevice) || 20, 40));
  const rows = await sql`
    SELECT unique_id, t_ms, stroke_rate FROM (
      SELECT unique_id, t_ms, stroke_rate,
        ROW_NUMBER() OVER (PARTITION BY unique_id ORDER BY t_ms DESC) AS rn
      FROM rnz_samples
      WHERE org_id = ${orgId}
        AND t_ms >= ${cutoff}
        AND stroke_rate IS NOT NULL
        AND stroke_rate >= ${15}
        AND stroke_rate <= ${50}
    ) sub
    WHERE rn <= ${cap}
    ORDER BY unique_id, t_ms ASC
  `;
  /** @type {Map<string, { t: number, strokeRate: number }[]>>} */
  const map = new Map();
  for (const row of rows.rows) {
    const uid = String(row.unique_id);
    let list = map.get(uid);
    if (!list) {
      list = [];
      map.set(uid, list);
    }
    list.push({
      t: Number(row.t_ms),
      strokeRate: Number(row.stroke_rate),
    });
  }
  return map;
}

/**
 * Recent motion samples per device for server-side stroke analysis (bounded per device).
 * @returns {Promise<Map<string, { t: number, motion: { ax: number, ay: number, az: number } }[]>>}
 */
async function getRecentMotionByDevice(orgId, windowMs = 90000, limitPerDevice = 90) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const cutoff = Date.now() - windowMs;
  const cap = Math.max(20, Math.min(Number(limitPerDevice) || 90, 200));
  const rows = await sql`
    SELECT unique_id, t_ms, ax, ay, az FROM (
      SELECT unique_id, t_ms, ax, ay, az,
        ROW_NUMBER() OVER (PARTITION BY unique_id ORDER BY t_ms DESC) AS rn
      FROM rnz_samples
      WHERE org_id = ${orgId}
        AND t_ms >= ${cutoff}
        AND ax IS NOT NULL
        AND ay IS NOT NULL
        AND az IS NOT NULL
    ) sub
    WHERE rn <= ${cap}
    ORDER BY unique_id, t_ms ASC
  `;
  /** @type {Map<string, { t: number, motion: { ax: number, ay: number, az: number } }[]>>} */
  const map = new Map();
  for (const row of rows.rows) {
    const uid = String(row.unique_id);
    let list = map.get(uid);
    if (!list) {
      list = [];
      map.set(uid, list);
    }
    list.push({
      t: Number(row.t_ms),
      motion: { ax: Number(row.ax), ay: Number(row.ay), az: Number(row.az) },
    });
  }
  return map;
}

/**
 * Recent GPS fixes per device for map speed smoothing (bounded per device).
 * @returns {Promise<Map<string, { t: number, lat: number, lon: number, acc: number|null, spd: number|null }[]>>}
 */
async function getRecentGpsFixesByDevice(orgId, windowMs = 120000, limitPerDevice = 8) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const cutoff = Date.now() - windowMs;
  const cap = Math.max(3, Math.min(Number(limitPerDevice) || 8, 40));
  const rows = await sql`
    SELECT unique_id, t_ms, latitude, longitude, accuracy, speed FROM (
      SELECT unique_id, t_ms, latitude, longitude, accuracy, speed,
        ROW_NUMBER() OVER (PARTITION BY unique_id ORDER BY t_ms DESC) AS rn
      FROM rnz_samples
      WHERE org_id = ${orgId}
        AND latitude IS NOT NULL
        AND longitude IS NOT NULL
        AND (
          t_ms >= ${cutoff}
          OR unique_id IN (
            SELECT unique_id FROM rnz_devices
            WHERE org_id = ${orgId}
              AND last_gps_ingest_at >= NOW() - INTERVAL '2 minutes'
          )
        )
    ) sub
    WHERE rn <= ${cap}
    ORDER BY unique_id, t_ms ASC
  `;
  /** @type {Map<string, { t: number, lat: number, lon: number, acc: number|null, spd: number|null }[]>>} */
  const map = new Map();
  for (const row of rows.rows) {
    const uid = String(row.unique_id);
    let list = map.get(uid);
    if (!list) {
      list = [];
      map.set(uid, list);
    }
    list.push({
      t: Number(row.t_ms),
      lat: Number(row.latitude),
      lon: Number(row.longitude),
      acc: row.accuracy != null ? Number(row.accuracy) : null,
      spd: row.speed != null && Number.isFinite(Number(row.speed)) ? Number(row.speed) : null,
    });
  }
  return map;
}

/**
 * Latest session row per device (for map hide-after boat-park auto-stop).
 * @returns {Promise<Map<string, { startedAtMs: number, endedAtMs: number|null }>>}
 */
async function getLatestSessionStateByDevice(orgId) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const rows = await sql`
    SELECT DISTINCT ON (unique_id)
      unique_id,
      started_at,
      ended_at,
      source,
      boat_class
    FROM rnz_sessions
    WHERE org_id = ${orgId}
    ORDER BY unique_id, started_at DESC
  `;
  const byDevice = new Map();
  for (const row of rows.rows) {
    byDevice.set(String(row.unique_id), {
      startedAtMs: new Date(row.started_at).getTime(),
      endedAtMs: row.ended_at ? new Date(row.ended_at).getTime() : null,
      source: row.source != null ? String(row.source) : null,
      boatClass: row.boat_class != null ? String(row.boat_class) : null,
    });
  }
  return byDevice;
}

/**
 * Latest outing crew labels per device (coach + boat) for Manager / RowSafe tickets.
 * Prefers an open session when one exists. Infers boatClass from unique_id when unset.
 * @returns {Promise<Map<string, {
 *   coach: string|null,
 *   rowerName: string|null,
 *   boatId: number|null,
 *   boatClass: string|null,
 *   boatName: string|null,
 *   source: string|null,
 *   sessionId: string|null,
 * }>>}
 */
async function getLatestSessionCrewMetaByDevice(orgId) {
  if (!hasDb()) return new Map();
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const rows = await sql`
    SELECT DISTINCT ON (s.unique_id)
      s.unique_id,
      s.session_id,
      s.athlete_id,
      s.rower_name,
      s.boat_id,
      COALESCE(NULLIF(TRIM(s.boat_class), ''), NULLIF(TRIM(b.boat_class), '')) AS boat_class,
      s.source,
      b.name AS boat_name
    FROM rnz_sessions s
    LEFT JOIN rnz_boats b
      ON b.org_id = s.org_id AND b.id = s.boat_id
    WHERE s.org_id = ${orgId}
    ORDER BY s.unique_id,
      (s.ended_at IS NULL) DESC,
      COALESCE(s.updated_at, s.started_at) DESC
  `;
  const byDevice = new Map();
  for (const row of rows.rows) {
    const uid = String(row.unique_id);
    const source = row.source != null ? String(row.source) : null;
    const rowerName = String(row.rower_name || '').trim() || null;
    // Recorder uploads store coach name in athlete_id. Walk-up stores the rower there —
    // do not treat that as coach (RowSafe / Manager would mis-label the athlete).
    const coach =
      source === 'walkup'
        ? null
        : String(row.athlete_id || '').trim() || null;
    const boatClass =
      String(row.boat_class || '').trim() || inferBoatClassFromDeviceId(uid) || null;
    const boatName = String(row.boat_name || '').trim() || null;
    const boatId =
      row.boat_id != null && Number.isFinite(Number(row.boat_id))
        ? Number(row.boat_id)
        : null;
    byDevice.set(uid, {
      coach,
      rowerName,
      boatId,
      boatClass,
      boatName,
      source,
      sessionId: row.session_id != null ? String(row.session_id) : null,
    });
  }
  return byDevice;
}

/**
 * Server ingest times per device (telemetry + last GPS batch).
 * @returns {Promise<Map<string, { lastSeenMs: number, lastGpsIngestMs: number|null }>>}
 */
async function getDeviceRegistryTimes(orgId) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const rows = await sql`
    SELECT unique_id, last_seen_at, last_gps_ingest_at FROM rnz_devices
    WHERE org_id = ${orgId}
  `;
  const byDevice = new Map();
  for (const row of rows.rows) {
    byDevice.set(String(row.unique_id), {
      lastSeenMs: new Date(row.last_seen_at).getTime(),
      lastGpsIngestMs: row.last_gps_ingest_at
        ? new Date(row.last_gps_ingest_at).getTime()
        : null,
    });
  }
  return byDevice;
}

/**
 * Server ingest time per device (updated on each persistBatch).
 * @returns {Promise<Map<string, number>>}
 */
async function getDeviceIngestTimes(orgId) {
  const registry = await getDeviceRegistryTimes(orgId);
  return new Map(
    [...registry.entries()].map(([id, row]) => [id, row.lastSeenMs]),
  );
}

/**
 * Latest GPS fix per device from registry (one row read — works across serverless instances).
 */
async function getRegistryMapPositions(orgId, onlineMs, staleMs) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const now = Date.now();
  const staleCutoff = now - staleMs;
  const rows = await sql`
    SELECT unique_id, athlete_id, last_seen_at,
      last_gps_t_ms, last_gps_fix_ms, last_lat, last_lon, last_gps_accuracy, last_gps_speed,
      last_gps_compass, last_gps_provider, last_gps_sample_source
    FROM rnz_devices
    WHERE org_id = ${orgId}
      AND last_gps_t_ms IS NOT NULL
      AND last_lat IS NOT NULL
      AND last_lon IS NOT NULL
      AND last_gps_t_ms >= ${staleCutoff}
  `;
  return rows.rows.map((row) => {
    const fixMs = Number(row.last_gps_t_ms);
    const gpsFixMs =
      row.last_gps_fix_ms != null && Number.isFinite(Number(row.last_gps_fix_ms))
        ? Number(row.last_gps_fix_ms)
        : null;
    const lastSeenMs = Math.max(
      fixMs,
      new Date(row.last_seen_at).getTime(),
    );
    const gpsFixAgeSec =
      gpsFixMs != null ? Math.max(0, Math.round((now - gpsFixMs) / 1000)) : null;
    const uploadLagSec =
      gpsFixMs != null ? Math.max(0, Math.round((fixMs - gpsFixMs) / 1000)) : null;
    return {
      deviceId: String(row.unique_id),
      athleteId: row.athlete_id || null,
      latitude: row.last_lat,
      longitude: row.last_lon,
      accuracy: row.last_gps_accuracy,
      speed: null,
      fixMs,
      fixAgeSec: Math.round((now - fixMs) / 1000),
      gpsFixMs,
      gpsFixAgeSec,
      uploadLagSec,
      lastSeenAgoSec: Math.round((now - lastSeenMs) / 1000),
      online: now - lastSeenMs <= onlineMs,
      hr: null,
      compass:
        row.last_gps_compass != null && Number.isFinite(Number(row.last_gps_compass))
          ? Number(row.last_gps_compass)
          : null,
      gpsProvider: row.last_gps_provider || null,
      gpsSampleSource: row.last_gps_sample_source || null,
    };
  });
}

/**
 * Latest GPS fix per device for dashboard map (within stale window).
 */
async function getMapPositions(orgId, onlineMs, staleMs) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const now = Date.now();
  const staleCutoff = now - staleMs;
  const rows = await sql`
    SELECT DISTINCT ON (s.unique_id)
      s.unique_id, s.latitude, s.longitude, s.accuracy, s.speed, s.course, s.t_ms, s.hr,
      d.last_seen_at, d.athlete_id
    FROM rnz_samples s
    JOIN rnz_devices d ON d.org_id = s.org_id AND d.unique_id = s.unique_id
    WHERE s.org_id = ${orgId}
      AND s.latitude IS NOT NULL AND s.longitude IS NOT NULL
      AND s.t_ms >= ${staleCutoff}
    ORDER BY s.unique_id, s.t_ms DESC
  `;
  return rows.rows.map((row) => {
    const fixMs = Number(row.t_ms);
    const lastSeenMs = Math.max(
      fixMs,
      new Date(row.last_seen_at).getTime(),
    );
    return {
      deviceId: String(row.unique_id),
      athleteId: row.athlete_id || null,
      latitude: row.latitude,
      longitude: row.longitude,
      accuracy: row.accuracy,
      speed: row.speed != null ? Number(row.speed) : null,
      course: row.course != null ? Number(row.course) : null,
      fixMs,
      fixAgeSec: Math.round((now - fixMs) / 1000),
      lastSeenAgoSec: Math.round((now - lastSeenMs) / 1000),
      online: now - lastSeenMs <= onlineMs,
      hr: row.hr,
    };
  });
}

/** @returns {Promise<Map<string, { t: number, lat: number, lon: number, acc: number|null }>>} */
async function getRegistryGpsByDevice(orgId) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const rows = await sql`
    SELECT unique_id, last_gps_t_ms, last_gps_fix_ms, last_lat, last_lon, last_gps_accuracy, last_gps_speed,
      last_gps_compass, last_gps_provider, last_gps_sample_source
    FROM rnz_devices
    WHERE org_id = ${orgId}
      AND last_gps_t_ms IS NOT NULL
      AND last_lat IS NOT NULL
      AND last_lon IS NOT NULL
  `;
  /** @type {Map<string, { t: number, fixMs?: number|null, lat: number, lon: number, acc: number|null }>} */
  const byDevice = new Map();
  for (const row of rows.rows) {
    const fixMs =
      row.last_gps_fix_ms != null && Number.isFinite(Number(row.last_gps_fix_ms))
        ? Number(row.last_gps_fix_ms)
        : null;
    byDevice.set(String(row.unique_id), {
      t: Number(row.last_gps_t_ms),
      ...(fixMs != null ? { fixMs } : {}),
      lat: row.last_lat,
      lon: row.last_lon,
      acc: row.last_gps_accuracy,
      compass:
        row.last_gps_compass != null && Number.isFinite(Number(row.last_gps_compass))
          ? Number(row.last_gps_compass)
          : null,
      provider: row.last_gps_provider || null,
      sampleSource: row.last_gps_sample_source || null,
      spd:
        row.last_gps_speed != null && Number.isFinite(Number(row.last_gps_speed))
          ? Number(row.last_gps_speed)
          : null,
    });
  }
  return byDevice;
}

async function listRegistryDevices(orgId) {
  const sql = await getSql();
  const [rows, crewMeta] = await Promise.all([
    sql`
      SELECT id, unique_id, athlete_id, name, first_seen_at, last_seen_at
      FROM rnz_devices
      WHERE org_id = ${orgId}
      ORDER BY last_seen_at DESC
    `,
    getLatestSessionCrewMetaByDevice(orgId).catch((err) => {
      console.error('[db] crew meta for registry failed:', err);
      return new Map();
    }),
  ]);
  return rows.rows.map((d) => {
    const uid = String(d.unique_id);
    const meta = crewMeta.get(uid);
    // Prefer session crew meta. Do not fall back to device.athlete_id for walk-up
    // (that column holds the rower name there).
    const coach =
      meta?.coach ||
      (meta?.source === 'walkup' ? '' : String(d.athlete_id || '').trim()) ||
      '';
    // Rower only — never mirror coach into athleteId (RowSafe labels athleteId as Athlete).
    const rowerName = meta?.rowerName || '';
    // Prefer real outing boat class; else infer from device id so RowSafe cards
    // still show identity without a selected fleet boat.
    const boatClass =
      meta?.boatClass || inferBoatClassFromDeviceId(uid) || '';
    const boatName = meta?.boatName || '';
    const displayName = String(d.name || d.unique_id).trim() || uid;
    return {
      id: Number(d.id),
      name: displayName,
      uniqueId: d.unique_id,
      status: 'online',
      lastUpdate: d.last_seen_at,
      disabled: false,
      attributes: {
        athleteId: rowerName,
        uniqueId: d.unique_id,
        name: displayName,
        coach,
        boatClass,
        // Omit empty boatName — RowSafe treats present empty strings as blank crew.
        ...(boatName ? { boatName } : {}),
        rowerName,
        boatId: meta?.boatId != null ? String(meta.boatId) : '',
        ...(meta?.sessionId ? { sessionId: meta.sessionId } : {}),
      },
    };
  });
}

/** Devices with sample time range (for dashboard history — not limited to live poll). */
async function listHistoryDevicesDetailed(orgId) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const rows = await sql`
    SELECT d.unique_id, d.name, d.last_seen_at,
      MIN(s.t_ms)::bigint AS first_sample_ms,
      MAX(s.t_ms)::bigint AS last_sample_ms,
      COUNT(s.id)::int AS sample_count
    FROM rnz_devices d
    INNER JOIN rnz_samples s ON s.org_id = d.org_id AND s.unique_id = d.unique_id
    WHERE d.org_id = ${orgId}
    GROUP BY d.id, d.unique_id, d.name, d.last_seen_at
    ORDER BY MAX(s.t_ms) DESC
  `;
  return rows.rows.map((r) => ({
    uniqueId: String(r.unique_id),
    name: r.name || r.unique_id,
    lastUpdate: r.last_seen_at,
    firstSampleMs: Number(r.first_sample_ms),
    lastSampleMs: Number(r.last_sample_ms),
    sampleCount: Number(r.sample_count),
  }));
}

async function getTraccarSnapshot(orgId, onlineMs = 120000) {
  const { listTraccarGeofences } = require('./geofence');
  const devices = await listRegistryDevices(orgId);
  const positions = await getLatestTraccarPositions(orgId, onlineMs);
  let geofences = [];
  try {
    geofences = listTraccarGeofences(await listGeofences(orgId));
  } catch (err) {
    console.error('[db] geofence list for snapshot failed:', err);
  }
  return { devices, positions, geofences, groups: [] };
}

async function listSessions(orgId, uniqueId, limit = 100) {
  const sql = await getSql();
  // Resolve boat_class from fleet boats when session row only stored boat_id.
  const rows = uniqueId
    ? await sql`
        SELECT s.session_id, s.unique_id, s.athlete_id,
          COALESCE(NULLIF(TRIM(s.boat_class), ''), NULLIF(TRIM(b.boat_class), '')) AS boat_class,
          s.started_at, s.ended_at, s.updated_at,
          (SELECT COUNT(*)::int FROM rnz_samples WHERE session_id = s.session_id AND org_id = ${orgId}) AS sample_count
        FROM rnz_sessions s
        LEFT JOIN rnz_boats b ON b.org_id = s.org_id AND b.id = s.boat_id
        WHERE s.org_id = ${orgId} AND s.unique_id = ${uniqueId}
        ORDER BY s.started_at DESC
        LIMIT ${limit}
      `
    : await sql`
        SELECT s.session_id, s.unique_id, s.athlete_id,
          COALESCE(NULLIF(TRIM(s.boat_class), ''), NULLIF(TRIM(b.boat_class), '')) AS boat_class,
          s.started_at, s.ended_at, s.updated_at,
          (SELECT COUNT(*)::int FROM rnz_samples WHERE session_id = s.session_id AND org_id = ${orgId}) AS sample_count
        FROM rnz_sessions s
        LEFT JOIN rnz_boats b ON b.org_id = s.org_id AND b.id = s.boat_id
        WHERE s.org_id = ${orgId}
        ORDER BY s.started_at DESC
        LIMIT ${limit}
      `;
  return rows.rows;
}

function logbookDayKey(ms, timeZone) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

/**
 * Day-grouped session log for RowSafe (distance, duration, capsize).
 * @param {number} orgId
 * @param {{ days?: number, timeZone?: string }} [opts]
 */
async function getLogbook(orgId, opts = {}) {
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const days = Math.min(Math.max(Number(opts.days) || 45, 1), 120);
  const timeZone = String(opts.timeZone || 'Pacific/Auckland');
  const cutoff = new Date(Date.now() - days * 86400000);
  const cutoffMs = cutoff.getTime();

  const rows = await sql`
    WITH recent_sessions AS (
      SELECT
        s.session_id,
        s.unique_id,
        s.athlete_id,
        s.rower_name,
        s.source,
        s.started_at,
        s.ended_at,
        s.updated_at,
        COALESCE(NULLIF(d.name, ''), s.unique_id) AS device_name
      FROM rnz_sessions s
      LEFT JOIN rnz_devices d
        ON d.org_id = s.org_id AND d.unique_id = s.unique_id
      WHERE s.org_id = ${orgId}
        AND (
          s.started_at >= ${cutoff}
          OR s.updated_at >= ${cutoff}
        )
      ORDER BY COALESCE(s.updated_at, s.started_at) DESC
      LIMIT 400
    ),
    gps_tagged AS (
      SELECT
        sm.session_id,
        sm.t_ms,
        sm.latitude,
        sm.longitude,
        to_char(
          timezone(${timeZone}, to_timestamp(sm.t_ms / 1000.0)),
          'YYYY-MM-DD'
        ) AS day_key
      FROM rnz_samples sm
      INNER JOIN recent_sessions rs ON rs.session_id = sm.session_id
      WHERE sm.org_id = ${orgId}
        AND sm.latitude IS NOT NULL
        AND sm.longitude IS NOT NULL
        AND sm.t_ms >= ${cutoffMs}
    ),
    gps AS (
      SELECT
        session_id,
        day_key,
        t_ms,
        latitude,
        longitude,
        LAG(latitude) OVER (PARTITION BY session_id, day_key ORDER BY t_ms) AS prev_lat,
        LAG(longitude) OVER (PARTITION BY session_id, day_key ORDER BY t_ms) AS prev_lon,
        LAG(t_ms) OVER (PARTITION BY session_id, day_key ORDER BY t_ms) AS prev_t
      FROM gps_tagged
    ),
    dist AS (
      SELECT
        session_id,
        day_key,
        COALESCE(SUM(
          CASE
            WHEN prev_lat IS NULL OR prev_lon IS NULL THEN NULL
            WHEN prev_t IS NULL OR (t_ms - prev_t) > 30000 THEN NULL
            WHEN (
              6371000 * 2 * ASIN(LEAST(1.0, SQRT(
                POWER(SIN(RADIANS(latitude - prev_lat) / 2), 2) +
                COS(RADIANS(prev_lat)) * COS(RADIANS(latitude)) *
                POWER(SIN(RADIANS(longitude - prev_lon) / 2), 2)
              )))
            ) > 200 THEN NULL
            ELSE (
              6371000 * 2 * ASIN(LEAST(1.0, SQRT(
                POWER(SIN(RADIANS(latitude - prev_lat) / 2), 2) +
                COS(RADIANS(prev_lat)) * COS(RADIANS(latitude)) *
                POWER(SIN(RADIANS(longitude - prev_lon) / 2), 2)
              )))
            )
          END
        ), 0)::double precision AS distance_m,
        MIN(t_ms) AS first_t_ms,
        MAX(t_ms) AS last_t_ms
      FROM gps
      GROUP BY session_id, day_key
    ),
    caps AS (
      SELECT
        sm.session_id,
        to_char(
          timezone(${timeZone}, to_timestamp(sm.t_ms / 1000.0)),
          'YYYY-MM-DD'
        ) AS day_key,
        BOOL_OR(sm.capsize IS TRUE) AS had_capsize
      FROM rnz_samples sm
      INNER JOIN recent_sessions rs ON rs.session_id = sm.session_id
      WHERE sm.org_id = ${orgId}
        AND sm.t_ms >= ${cutoffMs}
      GROUP BY sm.session_id, day_key
    ),
    walkup_days AS (
      SELECT
        rs.session_id,
        to_char(
          timezone(${timeZone}, rs.started_at),
          'YYYY-MM-DD'
        ) AS day_key,
        (EXTRACT(EPOCH FROM rs.started_at) * 1000)::bigint AS first_t_ms,
        (EXTRACT(EPOCH FROM COALESCE(rs.ended_at, rs.updated_at, rs.started_at)) * 1000)::bigint AS last_t_ms
      FROM recent_sessions rs
      WHERE rs.source = 'walkup'
    )
    SELECT
      rs.session_id,
      rs.unique_id,
      rs.athlete_id,
      rs.rower_name,
      rs.source,
      rs.started_at,
      rs.ended_at,
      rs.updated_at,
      rs.device_name,
      COALESCE(dist.day_key, wd.day_key) AS day_key,
      COALESCE(dist.distance_m, 0) AS distance_m,
      COALESCE(dist.first_t_ms, wd.first_t_ms) AS first_t_ms,
      COALESCE(dist.last_t_ms, wd.last_t_ms) AS last_t_ms,
      COALESCE(caps.had_capsize, false) AS had_capsize
    FROM recent_sessions rs
    LEFT JOIN dist ON dist.session_id = rs.session_id
    LEFT JOIN walkup_days wd ON wd.session_id = rs.session_id
    LEFT JOIN caps
      ON caps.session_id = rs.session_id
      AND caps.day_key = COALESCE(dist.day_key, wd.day_key)
    WHERE dist.session_id IS NOT NULL OR rs.source = 'walkup'
    ORDER BY COALESCE(dist.first_t_ms, wd.first_t_ms) DESC NULLS LAST, rs.started_at DESC
  `;

  /** @type {Map<string, object>} */
  const byDay = new Map();
  for (const row of rows.rows) {
    const startMs = row.first_t_ms != null
      ? Number(row.first_t_ms)
      : new Date(row.started_at).getTime();
    const endMs = row.last_t_ms != null
      ? Number(row.last_t_ms)
      : row.ended_at
        ? new Date(row.ended_at).getTime()
        : row.updated_at
          ? new Date(row.updated_at).getTime()
          : startMs;
    const day = row.day_key
      || logbookDayKey(Number.isFinite(startMs) ? startMs : Date.now(), timeZone);
    const distanceM = Math.max(0, Number(row.distance_m) || 0);
    const onWaterMs = Math.max(0, (Number.isFinite(endMs) ? endMs : startMs) - startMs);
    const hadCapsize = row.had_capsize === true;
    const isWalkup = String(row.source || '') === 'walkup';
    const rowerName = row.rower_name || row.athlete_id || null;
    const session = {
      sessionId: String(row.session_id),
      uniqueId: String(row.unique_id),
      crew: String(row.device_name || row.unique_id),
      athleteId: rowerName,
      rowerName: rowerName,
      source: isWalkup ? 'walkup' : 'recorder',
      noGps: isWalkup,
      startedAt: new Date(Number.isFinite(startMs) ? startMs : row.started_at).toISOString(),
      endedAt: new Date(Number.isFinite(endMs) ? endMs : startMs).toISOString(),
      capsize: hadCapsize,
      distanceM: Math.round(distanceM),
      onWaterMs,
    };
    let dayRow = byDay.get(day);
    if (!dayRow) {
      dayRow = {
        date: day,
        sessionCount: 0,
        capsizeCount: 0,
        distanceM: 0,
        onWaterMs: 0,
        sessions: [],
      };
      byDay.set(day, dayRow);
    }
    dayRow.sessionCount += 1;
    if (hadCapsize) dayRow.capsizeCount += 1;
    dayRow.distanceM += session.distanceM;
    dayRow.onWaterMs += onWaterMs;
    dayRow.sessions.push(session);
  }

  const daysOut = [...byDay.values()].sort((a, b) => (a.date < b.date ? 1 : -1));
  for (const day of daysOut) {
    day.sessions.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  }
  return { timeZone, days: daysOut };
}

/**
 * @param {import('@vercel/postgres').QueryResultRow[]} rows
 */
function buildDashboardHistoryFromRows(rows, meta = {}) {
  /** @type {object[]} */
  const track = [];
  /** @type {object[]} */
  const capsizeEvents = [];
  let gpsCount = 0;

  for (const row of rows) {
    const t = Number(row.t_ms);
    const hasGps = row.latitude != null && row.longitude != null;
    if (hasGps) gpsCount++;
    track.push({
      t,
      lat: hasGps ? row.latitude : null,
      lon: hasGps ? row.longitude : null,
      acc: hasGps && row.accuracy != null ? Number(row.accuracy) : null,
      speed: row.speed != null ? Number(row.speed) : null,
      hr: row.hr != null ? Number(row.hr) : null,
      strokeRate:
        row.stroke_rate != null ? Number(row.stroke_rate) : null,
      capsize: row.capsize === true,
      tiltDeg: row.tilt_deg != null ? Number(row.tilt_deg) : null,
      compass:
        row.compass_deg != null && Number.isFinite(Number(row.compass_deg))
          ? Number(row.compass_deg)
          : null,
      fixMs:
        row.gps_fix_ms != null && Number.isFinite(Number(row.gps_fix_ms))
          ? Number(row.gps_fix_ms)
          : null,
      gpsProvider: row.gps_provider || null,
      gpsSampleSource: row.gps_sample_source || null,
    });
    if (row.capsize === true && hasGps) {
      capsizeEvents.push({
        t,
        lat: row.latitude,
        lon: row.longitude,
        tiltDeg: row.tilt_deg != null ? Number(row.tilt_deg) : null,
      });
    }
  }

  /** Collapse rapid capsize samples into incidents (~60s). */
  const incidents = [];
  for (const ev of capsizeEvents) {
    const prev = incidents[incidents.length - 1];
    if (prev && ev.t - prev.t < 60000) continue;
    incidents.push(ev);
  }

  const MAX_TRACK_POINTS = 4000;
  let trackOut = track;
  let downsampled = false;
  if (track.length > MAX_TRACK_POINTS) {
    const step = Math.ceil(track.length / MAX_TRACK_POINTS);
    trackOut = [];
    for (let i = 0; i < track.length; i += step) trackOut.push(track[i]);
    if (trackOut[trackOut.length - 1] !== track[track.length - 1]) {
      trackOut.push(track[track.length - 1]);
    }
    downsampled = true;
  }

  return {
    ...meta,
    track: trackOut,
    capsizeEvents: incidents,
    capsizeSampleCount: capsizeEvents.length,
    pointCount: track.length,
    gpsCount,
    downsampled,
  };
}

async function getDashboardHistory(orgId, uniqueId, fromIso, toIso) {
  if (!hasDb()) return null;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const fromMs = new Date(fromIso).getTime();
  const toMs = new Date(toIso).getTime();
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return null;

  const rows = await sql`
    SELECT t_ms, latitude, longitude, accuracy, speed, hr, stroke_rate, capsize, tilt_deg,
      compass_deg, gps_fix_ms, gps_provider, gps_sample_source
    FROM rnz_samples
    WHERE org_id = ${orgId}
      AND unique_id = ${String(uniqueId)}
      AND t_ms >= ${fromMs}
      AND t_ms <= ${toMs}
    ORDER BY t_ms ASC
    LIMIT 50000
  `;

  const sess = await sql`
    SELECT
      COALESCE(NULLIF(TRIM(s.boat_class), ''), NULLIF(TRIM(b.boat_class), '')) AS boat_class,
      s.athlete_id
    FROM rnz_sessions s
    LEFT JOIN rnz_boats b ON b.org_id = s.org_id AND b.id = s.boat_id
    WHERE s.org_id = ${orgId}
      AND s.unique_id = ${String(uniqueId)}
      AND s.started_at <= ${new Date(toMs)}
      AND (s.ended_at IS NULL OR s.ended_at >= ${new Date(fromMs)})
    ORDER BY s.started_at DESC
    LIMIT 1
  `;
  const sessRow = sess.rows[0];
  const boatClass = String(sessRow?.boat_class || '').trim() || null;

  return buildDashboardHistoryFromRows(rows.rows, {
    uniqueId: String(uniqueId),
    athleteId: sessRow?.athlete_id || null,
    boatClass,
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
  });
}

async function getDashboardHistoryBySession(orgId, sessionId) {
  if (!hasDb()) return null;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const meta = await sql`
    SELECT s.session_id, s.unique_id, s.athlete_id,
      COALESCE(NULLIF(TRIM(s.boat_class), ''), NULLIF(TRIM(b.boat_class), '')) AS boat_class,
      s.started_at, s.ended_at
    FROM rnz_sessions s
    LEFT JOIN rnz_boats b ON b.org_id = s.org_id AND b.id = s.boat_id
    WHERE s.org_id = ${orgId} AND s.session_id = ${String(sessionId)}
    LIMIT 1
  `;
  if (!meta.rows[0]) return null;
  const row = meta.rows[0];
  const samples = await sql`
    SELECT t_ms, latitude, longitude, accuracy, speed, hr, stroke_rate, capsize, tilt_deg,
      compass_deg, gps_fix_ms, gps_provider, gps_sample_source
    FROM rnz_samples
    WHERE org_id = ${orgId} AND session_id = ${String(sessionId)}
    ORDER BY t_ms ASC
    LIMIT 50000
  `;
  const fromMs = samples.rows.length
    ? Number(samples.rows[0].t_ms)
    : new Date(row.started_at).getTime();
  const toMs = samples.rows.length
    ? Number(samples.rows[samples.rows.length - 1].t_ms)
    : new Date(row.ended_at || row.started_at).getTime();
  const boatClass = String(row.boat_class || '').trim() || null;

  return buildDashboardHistoryFromRows(samples.rows, {
    sessionId: row.session_id,
    uniqueId: row.unique_id,
    athleteId: row.athlete_id || null,
    boatClass,
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
  });
}

async function getSessionFromDb(orgId, sessionId) {
  const sql = await getSql();
  const meta = await sql`
    SELECT * FROM rnz_sessions WHERE org_id = ${orgId} AND session_id = ${sessionId} LIMIT 1
  `;
  if (!meta.rows[0]) return null;
  const samples = await sql`
    SELECT t_ms AS t, latitude, longitude, accuracy, speed, course, compass_deg, altitude, hr, ax, ay, az,
      stroke_rate, capsize, tilt_deg, battery_pct, heartbeat, gps_fix_ms, gps_provider, gps_sample_source
    FROM rnz_samples
    WHERE org_id = ${orgId} AND session_id = ${sessionId}
    ORDER BY t_ms ASC
    LIMIT 50000
  `;
  const row = meta.rows[0];
  return {
    sessionId: row.session_id,
    deviceId: row.unique_id,
    athleteId: row.athlete_id,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    samples: samples.rows.map((s) => ({
      t: Number(s.t),
      gps:
        s.latitude != null
          ? {
              lat: s.latitude,
              lon: s.longitude,
              acc: s.accuracy,
              spd: s.speed,
              hdg: s.course,
              alt: s.altitude,
              ...(s.compass_deg != null && Number.isFinite(Number(s.compass_deg))
                ? { compass: Number(s.compass_deg) }
                : {}),
              ...(s.gps_fix_ms != null && Number.isFinite(Number(s.gps_fix_ms))
                ? { fixMs: Number(s.gps_fix_ms) }
                : {}),
              ...(s.gps_provider ? { provider: s.gps_provider } : {}),
              ...(s.gps_sample_source ? { sampleSource: s.gps_sample_source } : {}),
            }
          : undefined,
      hr: s.hr != null ? { bpm: s.hr } : undefined,
      motion:
        s.ax != null
          ? { ax: s.ax, ay: s.ay, az: s.az }
          : undefined,
      derived: derivedFromRow(s),
    })),
  };
}

async function getStorageStats(orgId) {
  if (!hasDb()) return null;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const fromEnv =
    process.env.POSTGRES_STORAGE_LIMIT_MB ?? process.env.STORAGE_LIMIT_MB;
  const parsed =
    fromEnv != null && String(fromEnv).trim() !== '' ? Number(fromEnv) : NaN;
  const limitMb =
    Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 512;
  const result = await sql`
    SELECT
      (SELECT COUNT(*)::int FROM rnz_devices WHERE org_id = ${orgId}) AS device_count,
      (SELECT COUNT(*)::int FROM rnz_sessions WHERE org_id = ${orgId}) AS session_count,
      (SELECT COUNT(*)::int FROM rnz_samples WHERE org_id = ${orgId}) AS sample_count,
      (SELECT MIN(t_ms)::bigint FROM rnz_samples WHERE org_id = ${orgId}) AS oldest_sample_ms,
      (SELECT MAX(t_ms)::bigint FROM rnz_samples WHERE org_id = ${orgId}) AS newest_sample_ms,
      pg_database_size(current_database())::bigint AS database_size_bytes,
      pg_total_relation_size('rnz_samples')::bigint AS samples_table_bytes
  `;
  const r = result.rows[0];
  const usedBytes =
    r.database_size_bytes != null ? Number(r.database_size_bytes) : null;
  const limitBytes =
    limitMb != null && Number.isFinite(limitMb) && limitMb > 0
      ? Math.round(limitMb * 1024 * 1024)
      : null;
  return {
    deviceCount: Number(r.device_count) || 0,
    sessionCount: Number(r.session_count) || 0,
    sampleCount: Number(r.sample_count) || 0,
    oldestSampleMs:
      r.oldest_sample_ms != null ? Number(r.oldest_sample_ms) : null,
    newestSampleMs:
      r.newest_sample_ms != null ? Number(r.newest_sample_ms) : null,
    usedBytes,
    samplesTableBytes:
      r.samples_table_bytes != null ? Number(r.samples_table_bytes) : null,
    storageLimitBytes: limitBytes,
    storageUsedPct:
      usedBytes != null && limitBytes != null && limitBytes > 0
        ? Math.round((usedBytes / limitBytes) * 1000) / 10
        : null,
  };
}

async function deleteSession(orgId, sessionId) {
  if (!hasDb()) return null;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const sid = String(sessionId);
  const delSamples = await sql`
    DELETE FROM rnz_samples WHERE org_id = ${orgId} AND session_id = ${sid}
  `;
  const delSession = await sql`
    DELETE FROM rnz_sessions WHERE org_id = ${orgId} AND session_id = ${sid}
  `;
  return {
    samplesDeleted: delSamples.rowCount ?? 0,
    sessionsDeleted: delSession.rowCount ?? 0,
  };
}

async function deleteDeviceData(orgId, uniqueId) {
  if (!hasDb()) return null;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const uid = String(uniqueId);
  const delSamples = await sql`
    DELETE FROM rnz_samples WHERE org_id = ${orgId} AND unique_id = ${uid}
  `;
  const delSessions = await sql`
    DELETE FROM rnz_sessions WHERE org_id = ${orgId} AND unique_id = ${uid}
  `;
  const delDevice = await sql`
    DELETE FROM rnz_devices WHERE org_id = ${orgId} AND unique_id = ${uid}
  `;
  return {
    samplesDeleted: delSamples.rowCount ?? 0,
    sessionsDeleted: delSessions.rowCount ?? 0,
    devicesDeleted: delDevice.rowCount ?? 0,
  };
}

async function deleteSamplesInRange(orgId, uniqueId, fromMs, toMs) {
  if (!hasDb()) return null;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const uid = String(uniqueId);
  const delSamples = await sql`
    DELETE FROM rnz_samples
    WHERE org_id = ${orgId}
      AND unique_id = ${uid}
      AND t_ms >= ${fromMs}
      AND t_ms <= ${toMs}
  `;
  const delEmptySessions = await sql`
    DELETE FROM rnz_sessions s
    WHERE s.org_id = ${orgId}
      AND s.unique_id = ${uid}
      AND NOT EXISTS (
        SELECT 1 FROM rnz_samples x WHERE x.org_id = ${orgId} AND x.session_id = s.session_id
      )
  `;
  return {
    samplesDeleted: delSamples.rowCount ?? 0,
    sessionsDeleted: delEmptySessions.rowCount ?? 0,
  };
}

async function deleteAllStoredData(orgId) {
  if (!hasDb()) return null;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const delSamples = await sql`DELETE FROM rnz_samples WHERE org_id = ${orgId}`;
  const delSessions = await sql`DELETE FROM rnz_sessions WHERE org_id = ${orgId}`;
  const delDevices = await sql`DELETE FROM rnz_devices WHERE org_id = ${orgId}`;
  const delGeofences = await sql`DELETE FROM rnz_geofences WHERE org_id = ${orgId}`;
  const delTimingLines = await sql`DELETE FROM rnz_timing_lines WHERE org_id = ${orgId}`;
  const delMessages = await sql`DELETE FROM rnz_regatta_messages WHERE org_id = ${orgId}`;
  return {
    samplesDeleted: delSamples.rowCount ?? 0,
    sessionsDeleted: delSessions.rowCount ?? 0,
    devicesDeleted: delDevices.rowCount ?? 0,
    geofencesDeleted: delGeofences.rowCount ?? 0,
    timingLinesDeleted: delTimingLines.rowCount ?? 0,
    messagesDeleted: delMessages.rowCount ?? 0,
  };
}

async function getIdempotency(orgId, key, ttlMs = 10 * 60 * 1000) {
  if (!hasDb()) return null;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const scopedKey = `${orgId}:${String(key)}`;
  const rows = await sql`
    SELECT response, created_at
    FROM rnz_idempotency
    WHERE org_id = ${orgId} AND key = ${scopedKey}
    LIMIT 1
  `;
  const row = rows.rows[0];
  if (!row) return null;
  const createdMs = new Date(row.created_at).getTime();
  if (!Number.isFinite(createdMs) || Date.now() - createdMs > ttlMs) return null;
  return row.response || null;
}

async function setIdempotency(orgId, key, response) {
  if (!hasDb()) return;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const scopedKey = `${orgId}:${String(key)}`;
  await sql`
    INSERT INTO rnz_idempotency (org_id, key, created_at, response)
    VALUES (${orgId}, ${scopedKey}, NOW(), ${JSON.stringify(response)}::jsonb)
    ON CONFLICT (key) DO UPDATE SET
      created_at = NOW(),
      response = EXCLUDED.response
  `;
  await sql`
    DELETE FROM rnz_idempotency
    WHERE created_at < NOW() - INTERVAL '30 minutes'
  `;
}

const {
  normalizeGeofence,
  normalizeGeofenceKind,
  normalizePolygonInput,
  polygonCentroid,
  polygonBoundingRadiusM,
  economyIntervalSecFromInput,
  sessionDwellSecFromInput,
  boolFromInput,
  findHazardZonesAt,
} = require('./geofence');

async function listGeofences(orgId) {
  if (!hasDb()) return [];
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const rows = await sql`
    SELECT id, name, kind, shape_type, center_lat, center_lon, radius_m, polygon_coords, enabled,
           economy_gps_interval_sec, economy_upload_interval_sec, disable_capsize,
           suppress_recording, auto_stop_on_enter, auto_start_on_exit, session_dwell_sec,
           notify_on_enter, entry_notify_message,
           created_at, updated_at
    FROM rnz_geofences
    WHERE org_id = ${orgId}
    ORDER BY name ASC
  `;
  return rows.rows.map(normalizeGeofence);
}

async function createGeofence(orgId, body) {
  if (!hasDb()) return null;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const name = String(body.name ?? '').trim();
  if (!name) throw new Error('name is required');
  const kind = normalizeGeofenceKind(body.kind, 'boat_park');
  const economyInterval = economyIntervalSecFromInput(body);
  const economyGps = economyInterval;
  const economyUpload = economyInterval;
  const disableCapsize = body.disableCapsize !== false;
  const suppressRecording = boolFromInput(body, 'suppressRecording', 'suppress_recording', false);
  const autoStopOnEnter = boolFromInput(body, 'autoStopOnEnter', 'auto_stop_on_enter', false);
  const autoStartOnExit = boolFromInput(body, 'autoStartOnExit', 'auto_start_on_exit', false);
  // Hazards default to phone entry notification (e.g. Pylons).
  const notifyOnEnter = boolFromInput(
    body,
    'notifyOnEnter',
    'notify_on_enter',
    kind === 'hazard',
  );
  const entryNotifyMessage =
    body.entryNotifyMessage != null
      ? String(body.entryNotifyMessage).trim()
      : body.entry_notify_message != null
        ? String(body.entry_notify_message).trim()
        : '';
  const sessionDwellSec = sessionDwellSecFromInput(body);
  const enabled = body.enabled !== false;
  const shapeType =
    String(body.shapeType ?? 'circle').toLowerCase() === 'polygon' ? 'polygon' : 'circle';

  let centerLat;
  let centerLon;
  let radiusM;
  let polygonRing = null;

  if (shapeType === 'polygon') {
    const ring = normalizePolygonInput(body.polygonCoords);
    if (ring.length < 3) {
      throw new Error('polygonCoords requires at least 3 points');
    }
    const centroid = polygonCentroid(ring);
    centerLat = centroid.lat;
    centerLon = centroid.lon;
    radiusM = polygonBoundingRadiusM(ring);
    polygonRing = ring;
  } else {
    centerLat = Number(body.centerLat);
    centerLon = Number(body.centerLon);
    radiusM = Number(body.radiusM);
    if (!Number.isFinite(centerLat) || !Number.isFinite(centerLon)) {
      throw new Error('centerLat and centerLon are required');
    }
    if (!Number.isFinite(radiusM) || radiusM <= 0) {
      throw new Error('radiusM must be a positive number');
    }
  }

  const rows =
    shapeType === 'polygon'
      ? await sql`
    INSERT INTO rnz_geofences (
      org_id, name, kind, shape_type, center_lat, center_lon, radius_m, polygon_coords, enabled,
      economy_gps_interval_sec, economy_upload_interval_sec, disable_capsize,
      suppress_recording, auto_stop_on_enter, auto_start_on_exit, session_dwell_sec,
      notify_on_enter, entry_notify_message
    )
    VALUES (
      ${orgId}, ${name}, ${kind}, ${shapeType}, ${centerLat}, ${centerLon}, ${radiusM},
      ${JSON.stringify(polygonRing)}::jsonb, ${enabled},
      ${economyGps}, ${economyUpload}, ${disableCapsize},
      ${suppressRecording}, ${autoStopOnEnter}, ${autoStartOnExit}, ${sessionDwellSec},
      ${notifyOnEnter}, ${entryNotifyMessage || null}
    )
    RETURNING id, name, kind, shape_type, center_lat, center_lon, radius_m, polygon_coords, enabled,
              economy_gps_interval_sec, economy_upload_interval_sec, disable_capsize,
              suppress_recording, auto_stop_on_enter, auto_start_on_exit, session_dwell_sec,
              notify_on_enter, entry_notify_message,
              created_at, updated_at
  `
      : await sql`
    INSERT INTO rnz_geofences (
      org_id, name, kind, shape_type, center_lat, center_lon, radius_m, polygon_coords, enabled,
      economy_gps_interval_sec, economy_upload_interval_sec, disable_capsize,
      suppress_recording, auto_stop_on_enter, auto_start_on_exit, session_dwell_sec,
      notify_on_enter, entry_notify_message
    )
    VALUES (
      ${orgId}, ${name}, ${kind}, ${shapeType}, ${centerLat}, ${centerLon}, ${radiusM}, NULL, ${enabled},
      ${economyGps}, ${economyUpload}, ${disableCapsize},
      ${suppressRecording}, ${autoStopOnEnter}, ${autoStartOnExit}, ${sessionDwellSec},
      ${notifyOnEnter}, ${entryNotifyMessage || null}
    )
    RETURNING id, name, kind, shape_type, center_lat, center_lon, radius_m, polygon_coords, enabled,
              economy_gps_interval_sec, economy_upload_interval_sec, disable_capsize,
              suppress_recording, auto_stop_on_enter, auto_start_on_exit, session_dwell_sec,
              notify_on_enter, entry_notify_message,
              created_at, updated_at
  `;
  return normalizeGeofence(rows.rows[0]);
}

async function updateGeofenceSettings(orgId, id, body = {}) {
  if (!hasDb()) return null;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const n = Number(id);
  if (!Number.isFinite(n)) throw new Error('Invalid geofence id');

  const hasInterval =
    body.economyIntervalSec != null ||
    body.economyGpsIntervalSec != null ||
    body.economyUploadIntervalSec != null;
  const economyInterval = hasInterval ? economyIntervalSecFromInput(body) : null;
  const disableCapsize =
    body.disableCapsize === true
      ? true
      : body.disableCapsize === false
        ? false
        : null;
  const suppressRecording =
    body.suppressRecording === true
      ? true
      : body.suppressRecording === false
        ? false
        : body.suppress_recording === true
          ? true
          : body.suppress_recording === false
            ? false
            : null;
  const autoStopOnEnter =
    body.autoStopOnEnter === true
      ? true
      : body.autoStopOnEnter === false
        ? false
        : body.auto_stop_on_enter === true
          ? true
          : body.auto_stop_on_enter === false
            ? false
            : null;
  const autoStartOnExit =
    body.autoStartOnExit === true
      ? true
      : body.autoStartOnExit === false
        ? false
        : body.auto_start_on_exit === true
          ? true
          : body.auto_start_on_exit === false
            ? false
            : null;
  const sessionDwellSec =
    body.sessionDwellSec != null || body.session_dwell_sec != null
      ? sessionDwellSecFromInput(body)
      : null;
  const notifyOnEnter =
    body.notifyOnEnter === true
      ? true
      : body.notifyOnEnter === false
        ? false
        : body.notify_on_enter === true
          ? true
          : body.notify_on_enter === false
            ? false
            : null;
  const entryNotifyMessage =
    body.entryNotifyMessage != null || body.entry_notify_message != null
      ? String(body.entryNotifyMessage ?? body.entry_notify_message ?? '').trim()
      : null;
  const name = body.name != null ? String(body.name).trim() : null;
  const kind =
    body.kind != null || body.Kind != null
      ? normalizeGeofenceKind(body.kind ?? body.Kind)
      : null;

  let centerLat = null;
  let centerLon = null;
  let radiusM = null;
  let polygonRing = null;
  let shapeType = null;

  if (body.polygonCoords != null) {
    const ring = normalizePolygonInput(body.polygonCoords);
    if (ring.length < 3) throw new Error('polygonCoords requires at least 3 points');
    const centroid = polygonCentroid(ring);
    centerLat = centroid.lat;
    centerLon = centroid.lon;
    radiusM = polygonBoundingRadiusM(ring);
    polygonRing = ring;
    shapeType = 'polygon';
  } else if (
    body.centerLat != null ||
    body.centerLon != null ||
    body.radiusM != null
  ) {
    const cur = await sql`
      SELECT center_lat, center_lon, radius_m FROM rnz_geofences
      WHERE org_id = ${orgId} AND id = ${n} LIMIT 1
    `;
    if (!cur.rows[0]) return null;
    centerLat = Number(body.centerLat ?? cur.rows[0].center_lat);
    centerLon = Number(body.centerLon ?? cur.rows[0].center_lon);
    radiusM = Number(body.radiusM ?? cur.rows[0].radius_m);
    if (!Number.isFinite(centerLat) || !Number.isFinite(centerLon)) {
      throw new Error('centerLat and centerLon are required');
    }
    if (!Number.isFinite(radiusM) || radiusM <= 0) {
      throw new Error('radiusM must be a positive number');
    }
    shapeType = 'circle';
    polygonRing = null;
  }

  const rows = await sql`
    UPDATE rnz_geofences
    SET
      name = COALESCE(${name || null}, name),
      kind = COALESCE(${kind}, kind),
      shape_type = COALESCE(${shapeType}, shape_type),
      center_lat = COALESCE(${centerLat}, center_lat),
      center_lon = COALESCE(${centerLon}, center_lon),
      radius_m = COALESCE(${radiusM}, radius_m),
      polygon_coords = CASE
        WHEN ${polygonRing != null} THEN ${JSON.stringify(polygonRing)}::jsonb
        WHEN ${shapeType === 'circle'} THEN NULL
        ELSE polygon_coords
      END,
      economy_gps_interval_sec = COALESCE(${economyInterval}, economy_gps_interval_sec),
      economy_upload_interval_sec = COALESCE(${economyInterval}, economy_upload_interval_sec),
      disable_capsize = COALESCE(${disableCapsize}, disable_capsize),
      suppress_recording = COALESCE(${suppressRecording}, suppress_recording),
      auto_stop_on_enter = COALESCE(${autoStopOnEnter}, auto_stop_on_enter),
      auto_start_on_exit = COALESCE(${autoStartOnExit}, auto_start_on_exit),
      session_dwell_sec = COALESCE(${sessionDwellSec}, session_dwell_sec),
      notify_on_enter = COALESCE(${notifyOnEnter}, notify_on_enter),
      entry_notify_message = COALESCE(${entryNotifyMessage}, entry_notify_message),
      updated_at = NOW()
    WHERE org_id = ${orgId} AND id = ${n}
    RETURNING id, name, kind, shape_type, center_lat, center_lon, radius_m, polygon_coords, enabled,
              economy_gps_interval_sec, economy_upload_interval_sec, disable_capsize,
              suppress_recording, auto_stop_on_enter, auto_start_on_exit, session_dwell_sec,
              notify_on_enter, entry_notify_message,
              created_at, updated_at
  `;
  if (!rows.rows.length) return null;
  return normalizeGeofence(rows.rows[0]);
}

/**
 * Open/close hazard-zone visits from the latest GPS fix.
 * @param {number} orgId
 * @param {string} uniqueId
 * @param {string|null|undefined} sessionId
 * @param {number} lat
 * @param {number} lon
 * @param {number} [tMs]
 */
async function syncHazardPresence(orgId, uniqueId, sessionId, lat, lon, tMs) {
  if (!hasDb()) return;
  const uid = String(uniqueId || '').trim();
  const la = Number(lat);
  const lo = Number(lon);
  if (!uid || !Number.isFinite(la) || !Number.isFinite(lo)) return;

  const geofences = await listGeofences(orgId);
  const inside = findHazardZonesAt(la, lo, geofences);
  const insideIds = new Set(inside.map((g) => Number(g.id)).filter((id) => Number.isFinite(id)));
  const at = Number.isFinite(Number(tMs)) ? new Date(Number(tMs)) : new Date();
  const sid = sessionId != null ? String(sessionId) : null;
  const sql = await getSql();

  for (const g of inside) {
    const gid = Number(g.id);
    if (!Number.isFinite(gid)) continue;
    const existing = await sql`
      SELECT id FROM rnz_hazard_entries
      WHERE org_id = ${orgId}
        AND geofence_id = ${gid}
        AND unique_id = ${uid}
        AND exited_at IS NULL
      LIMIT 1
    `;
    if (existing.rows.length) {
      if (sid) {
        await sql`
          UPDATE rnz_hazard_entries
          SET session_id = COALESCE(session_id, ${sid}), updated_at = NOW()
          WHERE id = ${existing.rows[0].id}
        `;
      }
      continue;
    }
    await sql`
      INSERT INTO rnz_hazard_entries (
        org_id, geofence_id, unique_id, session_id, hazard_name,
        entered_at, enter_lat, enter_lon
      )
      VALUES (
        ${orgId}, ${gid}, ${uid}, ${sid}, ${String(g.name || 'Hazard')},
        ${at}, ${la}, ${lo}
      )
    `;
  }

  if (insideIds.size === 0) {
    await sql`
      UPDATE rnz_hazard_entries
      SET exited_at = ${at}, updated_at = NOW()
      WHERE org_id = ${orgId}
        AND unique_id = ${uid}
        AND exited_at IS NULL
    `;
    return;
  }

  const openRows = await sql`
    SELECT id, geofence_id FROM rnz_hazard_entries
    WHERE org_id = ${orgId}
      AND unique_id = ${uid}
      AND exited_at IS NULL
  `;
  for (const row of openRows.rows) {
    if (insideIds.has(Number(row.geofence_id))) continue;
    await sql`
      UPDATE rnz_hazard_entries
      SET exited_at = ${at}, updated_at = NOW()
      WHERE id = ${row.id}
    `;
  }
}

/**
 * Enabled hazard geofences for the RowSafe register (zones, not visit log).
 * @param {number} orgId
 */
async function listHazardZones(orgId) {
  if (!hasDb()) return [];
  const all = await listGeofences(orgId);
  return all
    .filter((g) => g && g.enabled !== false && normalizeGeofenceKind(g.kind) === 'hazard')
    .map((g) => ({
      id: g.id,
      name: g.name,
      kind: 'hazard',
      shapeType: g.shapeType,
      centerLat: g.centerLat,
      centerLon: g.centerLon,
      radiusM: g.radiusM,
      notifyOnEnter: g.notifyOnEnter === true,
      entryNotifyMessage: g.entryNotifyMessage || '',
    }));
}

/**
 * Day-grouped hazard-zone visits for RowSafe.
 * @param {number} orgId
 * @param {{ days?: number, timeZone?: string }} [opts]
 */
async function getHazardRegister(orgId, opts = {}) {
  if (!hasDb()) return { timeZone: 'Pacific/Auckland', days: [], zones: [] };
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const days = Math.min(Math.max(Number(opts.days) || 45, 1), 120);
  const timeZone = String(opts.timeZone || 'Pacific/Auckland');
  const cutoff = new Date(Date.now() - days * 86400000);
  const zones = await listHazardZones(orgId).catch((err) => {
    console.error('[db] listHazardZones failed:', err);
    return [];
  });

  const rows = await sql`
    SELECT
      h.id,
      h.geofence_id,
      h.unique_id,
      h.session_id,
      h.hazard_name,
      h.entered_at,
      h.exited_at,
      h.enter_lat,
      h.enter_lon,
      COALESCE(NULLIF(d.name, ''), h.unique_id) AS device_name,
      to_char(timezone(${timeZone}, h.entered_at), 'YYYY-MM-DD') AS day_key
    FROM rnz_hazard_entries h
    LEFT JOIN rnz_devices d
      ON d.org_id = h.org_id AND d.unique_id = h.unique_id
    WHERE h.org_id = ${orgId}
      AND h.entered_at >= ${cutoff}
    ORDER BY h.entered_at DESC
    LIMIT 1000
  `;

  /** @type {Map<string, object>} */
  const byDay = new Map();
  for (const row of rows.rows) {
    const enteredMs = new Date(row.entered_at).getTime();
    const exitedMs = row.exited_at ? new Date(row.exited_at).getTime() : null;
    const day = row.day_key || logbookDayKey(Number.isFinite(enteredMs) ? enteredMs : Date.now(), timeZone);
    const durationMs =
      exitedMs != null && Number.isFinite(exitedMs) && Number.isFinite(enteredMs)
        ? Math.max(0, exitedMs - enteredMs)
        : null;
    const entry = {
      id: Number(row.id),
      geofenceId: Number(row.geofence_id),
      uniqueId: String(row.unique_id),
      sessionId: row.session_id != null ? String(row.session_id) : null,
      hazardName: String(row.hazard_name || 'Hazard'),
      crew: String(row.device_name || row.unique_id),
      enteredAt: new Date(Number.isFinite(enteredMs) ? enteredMs : Date.now()).toISOString(),
      exitedAt:
        exitedMs != null && Number.isFinite(exitedMs)
          ? new Date(exitedMs).toISOString()
          : null,
      durationMs,
      enterLat: row.enter_lat != null ? Number(row.enter_lat) : null,
      enterLon: row.enter_lon != null ? Number(row.enter_lon) : null,
      open: row.exited_at == null,
    };
    let dayRow = byDay.get(day);
    if (!dayRow) {
      dayRow = {
        date: day,
        entryCount: 0,
        openCount: 0,
        entries: [],
      };
      byDay.set(day, dayRow);
    }
    dayRow.entryCount += 1;
    if (entry.open) dayRow.openCount += 1;
    dayRow.entries.push(entry);
  }

  const daysOut = [...byDay.values()].sort((a, b) => (a.date < b.date ? 1 : -1));
  for (const day of daysOut) {
    day.entries.sort((a, b) => String(b.enteredAt).localeCompare(String(a.enteredAt)));
  }
  return { timeZone, days: daysOut, zones };
}

async function deleteGeofence(orgId, id) {
  if (!hasDb()) return false;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const n = Number(id);
  if (!Number.isFinite(n)) return false;
  const del = await sql`DELETE FROM rnz_geofences WHERE org_id = ${orgId} AND id = ${n}`;
  return (del.rowCount ?? 0) > 0;
}

const {
  normalizeTimingLine,
  validateEndpoints,
  normalizeLineType,
  courseBearingFromLine,
  generateSplitLines,
  generateCourseFromStartFinish,
} = require('./timing-line');

async function listTimingLines(orgId) {
  if (!hasDb()) return [];
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const rows = await sql`
    SELECT id, name, line_type, lat1, lon1, lat2, lon2, distance_m, sort_order,
           course_group, course_bearing_deg, enabled, created_at, updated_at
    FROM rnz_timing_lines
    WHERE org_id = ${orgId}
    ORDER BY course_group ASC NULLS LAST, sort_order ASC, distance_m ASC NULLS LAST, name ASC
  `;
  return rows.rows.map(normalizeTimingLine);
}

async function createTimingLine(orgId, body) {
  if (!hasDb()) return null;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const name = String(body.name ?? '').trim();
  if (!name) throw new Error('name is required');
  const { lat1, lon1, lat2, lon2 } = validateEndpoints(
    body.lat1,
    body.lon1,
    body.lat2,
    body.lon2,
  );
  const lineType = normalizeLineType(body.lineType ?? body.line_type);
  const distanceM =
    body.distanceM != null || body.distance_m != null
      ? Number(body.distanceM ?? body.distance_m)
      : null;
  const sortOrder = Number(body.sortOrder ?? body.sort_order ?? 0);
  const courseGroup =
    body.courseGroup != null || body.course_group != null
      ? String(body.courseGroup ?? body.course_group).trim() || null
      : null;
  const courseBearingDeg =
    body.courseBearingDeg != null || body.course_bearing_deg != null
      ? Number(body.courseBearingDeg ?? body.course_bearing_deg)
      : null;
  const enabled = body.enabled !== false;

  const rows = await sql`
    INSERT INTO rnz_timing_lines (
      org_id, name, line_type, lat1, lon1, lat2, lon2, distance_m, sort_order,
      course_group, course_bearing_deg, enabled
    )
    VALUES (
      ${orgId}, ${name}, ${lineType}, ${lat1}, ${lon1}, ${lat2}, ${lon2},
      ${Number.isFinite(distanceM) ? distanceM : null}, ${sortOrder},
      ${courseGroup}, ${Number.isFinite(courseBearingDeg) ? courseBearingDeg : null}, ${enabled}
    )
    RETURNING id, name, line_type, lat1, lon1, lat2, lon2, distance_m, sort_order,
              course_group, course_bearing_deg, enabled, created_at, updated_at
  `;
  return normalizeTimingLine(rows.rows[0]);
}

async function generateTimingSplitCourse(orgId, body) {
  if (!hasDb()) return [];
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const courseGroup = String(body.courseGroup ?? body.courseName ?? 'Course').trim() || 'Course';

  const hasFinishLineIds =
    body.startLineId != null &&
    body.finishLineId != null &&
    Number.isFinite(Number(body.startLineId)) &&
    Number.isFinite(Number(body.finishLineId));
  const hasFinishCoords =
    body.finishLat1 != null ||
    body.finish_lat1 != null ||
    body.finishLon1 != null ||
    body.finish_lon1 != null;

  let specs;
  if (hasFinishLineIds) {
    const startLineId = Number(body.startLineId);
    const finishLineId = Number(body.finishLineId);
    const startRow = await sql`
      SELECT lat1, lon1, lat2, lon2 FROM rnz_timing_lines
      WHERE org_id = ${orgId} AND id = ${startLineId} LIMIT 1
    `;
    const finishRow = await sql`
      SELECT lat1, lon1, lat2, lon2 FROM rnz_timing_lines
      WHERE org_id = ${orgId} AND id = ${finishLineId} LIMIT 1
    `;
    if (!startRow.rows[0] || !finishRow.rows[0]) {
      throw new Error('Selected start or finish line not found');
    }
    specs = generateCourseFromStartFinish({
      startLat1: startRow.rows[0].lat1,
      startLon1: startRow.rows[0].lon1,
      startLat2: startRow.rows[0].lat2,
      startLon2: startRow.rows[0].lon2,
      finishLat1: finishRow.rows[0].lat1,
      finishLon1: finishRow.rows[0].lon1,
      finishLat2: finishRow.rows[0].lat2,
      finishLon2: finishRow.rows[0].lon2,
      courseGroup,
      courseDirection: body.courseDirection === 'left' ? 'left' : 'right',
      courseBearingDeg: body.courseBearingDeg ?? body.course_bearing_deg,
      targetDistanceM:
        body.adjustToDistance === false || body.adjustToDistance === 'false'
          ? null
          : body.totalDistanceM ?? body.totalDistance,
      splitCount: body.splitCount ?? body.splitLines ?? body.numSplits,
      parallelLines: body.parallelLines !== false && body.parallelLines !== 'false',
    });
  } else if (hasFinishCoords) {
    const { lat1, lon1, lat2, lon2 } = validateEndpoints(
      body.lat1 ?? body.startLat1,
      body.lon1 ?? body.startLon1,
      body.lat2 ?? body.startLat2,
      body.lon2 ?? body.startLon2,
    );
    const finish = validateEndpoints(
      body.finishLat1 ?? body.finish_lat1,
      body.finishLon1 ?? body.finish_lon1,
      body.finishLat2 ?? body.finish_lat2,
      body.finishLon2 ?? body.finish_lon2,
    );
    specs = generateCourseFromStartFinish({
      startLat1: lat1,
      startLon1: lon1,
      startLat2: lat2,
      startLon2: lon2,
      finishLat1: finish.lat1,
      finishLon1: finish.lon1,
      finishLat2: finish.lat2,
      finishLon2: finish.lon2,
      courseGroup,
      courseDirection: body.courseDirection === 'left' ? 'left' : 'right',
      courseBearingDeg: body.courseBearingDeg ?? body.course_bearing_deg,
      targetDistanceM:
        body.adjustToDistance === false || body.adjustToDistance === 'false'
          ? null
          : body.totalDistanceM ?? body.totalDistance,
      splitCount: body.splitCount ?? body.splitLines ?? body.numSplits,
      parallelLines: body.parallelLines !== false && body.parallelLines !== 'false',
    });
  } else {
    const { lat1, lon1, lat2, lon2 } = validateEndpoints(
      body.lat1 ?? body.startLat1,
      body.lon1 ?? body.startLon1,
      body.lat2 ?? body.startLat2,
      body.lon2 ?? body.startLon2,
    );
    let courseBearingDeg = Number(body.courseBearingDeg ?? body.course_bearing_deg);
    if (!Number.isFinite(courseBearingDeg)) {
      const dir = body.courseDirection === 'left' ? 'left' : 'right';
      courseBearingDeg = courseBearingFromLine(lat1, lon1, lat2, lon2, dir);
    }
    specs = generateSplitLines({
      startLat1: lat1,
      startLon1: lon1,
      startLat2: lat2,
      startLon2: lon2,
      courseBearingDeg,
      totalDistanceM: body.totalDistanceM ?? body.totalDistance ?? 2000,
      courseGroup,
      splitCount: body.splitCount ?? body.splitLines ?? body.numSplits,
      splitIntervalM: body.splitIntervalM ?? body.splitInterval,
    });
  }

  await sql`DELETE FROM rnz_timing_lines WHERE org_id = ${orgId} AND course_group = ${courseGroup}`;

  const created = [];
  for (const spec of specs) {
    const row = await createTimingLine(orgId, spec);
    if (row) created.push(row);
  }
  return created;
}

async function updateTimingLine(orgId, id, body = {}) {
  if (!hasDb()) return null;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const n = Number(id);
  if (!Number.isFinite(n)) throw new Error('Invalid timing line id');

  let lat1 = null;
  let lon1 = null;
  let lat2 = null;
  let lon2 = null;
  if (
    body.lat1 != null ||
    body.lon1 != null ||
    body.lat2 != null ||
    body.lon2 != null
  ) {
    const cur = await sql`
      SELECT lat1, lon1, lat2, lon2 FROM rnz_timing_lines
      WHERE org_id = ${orgId} AND id = ${n} LIMIT 1
    `;
    if (!cur.rows[0]) return null;
    const pts = validateEndpoints(
      body.lat1 ?? cur.rows[0].lat1,
      body.lon1 ?? cur.rows[0].lon1,
      body.lat2 ?? cur.rows[0].lat2,
      body.lon2 ?? cur.rows[0].lon2,
    );
    lat1 = pts.lat1;
    lon1 = pts.lon1;
    lat2 = pts.lat2;
    lon2 = pts.lon2;
  }

  const name = body.name != null ? String(body.name).trim() : null;
  const lineType = body.lineType != null ? normalizeLineType(body.lineType) : null;
  const distanceM =
    body.distanceM != null || body.distance_m != null
      ? Number(body.distanceM ?? body.distance_m)
      : null;
  const sortOrder =
    body.sortOrder != null || body.sort_order != null
      ? Number(body.sortOrder ?? body.sort_order)
      : null;
  const enabled =
    body.enabled === true ? true : body.enabled === false ? false : null;
  const courseBearingDeg =
    body.courseBearingDeg != null || body.course_bearing_deg != null
      ? Number(body.courseBearingDeg ?? body.course_bearing_deg)
      : null;

  const rows = await sql`
    UPDATE rnz_timing_lines
    SET
      name = COALESCE(${name || null}, name),
      line_type = COALESCE(${lineType}, line_type),
      lat1 = COALESCE(${lat1}, lat1),
      lon1 = COALESCE(${lon1}, lon1),
      lat2 = COALESCE(${lat2}, lat2),
      lon2 = COALESCE(${lon2}, lon2),
      distance_m = COALESCE(${Number.isFinite(distanceM) ? distanceM : null}, distance_m),
      sort_order = COALESCE(${Number.isFinite(sortOrder) ? sortOrder : null}, sort_order),
      course_bearing_deg = COALESCE(${Number.isFinite(courseBearingDeg) ? courseBearingDeg : null}, course_bearing_deg),
      enabled = COALESCE(${enabled}, enabled),
      updated_at = NOW()
    WHERE org_id = ${orgId} AND id = ${n}
    RETURNING id, name, line_type, lat1, lon1, lat2, lon2, distance_m, sort_order,
              course_group, course_bearing_deg, enabled, created_at, updated_at
  `;
  if (!rows.rows.length) return null;
  return normalizeTimingLine(rows.rows[0]);
}

async function deleteTimingLine(orgId, id) {
  if (!hasDb()) return false;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const n = Number(id);
  if (!Number.isFinite(n)) return false;
  const del = await sql`DELETE FROM rnz_timing_lines WHERE org_id = ${orgId} AND id = ${n}`;
  return (del.rowCount ?? 0) > 0;
}

async function deleteTimingCourseGroup(orgId, courseGroup) {
  if (!hasDb()) return 0;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const del = await sql`
    DELETE FROM rnz_timing_lines
    WHERE org_id = ${orgId} AND course_group = ${String(courseGroup)}
  `;
  return del.rowCount ?? 0;
}

const { normalizeRegattaMessage } = require('./regatta-message');

async function getActiveRegattaMessage(orgId, deviceId) {
  if (!hasDb()) return null;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const id = String(deviceId ?? '').trim();
  if (!id) return null;
  const rows = await sql`
    SELECT id, device_id, text, created_at
    FROM rnz_regatta_messages
    WHERE org_id = ${orgId} AND device_id = ${id} AND cleared_at IS NULL
    ORDER BY created_at DESC
    LIMIT 1
  `;
  return normalizeRegattaMessage(rows.rows[0]);
}

async function listActiveRegattaMessages(orgId) {
  if (!hasDb()) return [];
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const rows = await sql`
    SELECT DISTINCT ON (device_id) id, device_id, text, created_at
    FROM rnz_regatta_messages
    WHERE org_id = ${orgId} AND cleared_at IS NULL
    ORDER BY device_id ASC, created_at DESC
  `;
  return rows.rows.map(normalizeRegattaMessage).filter(Boolean);
}

async function setRegattaMessage(orgId, deviceId, text) {
  if (!hasDb()) return null;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const id = String(deviceId ?? '').trim();
  const msg = String(text ?? '').trim();
  if (!id || !msg) return null;

  await sql`
    UPDATE rnz_regatta_messages
    SET cleared_at = NOW()
    WHERE org_id = ${orgId} AND device_id = ${id} AND cleared_at IS NULL
  `;

  const ins = await sql`
    INSERT INTO rnz_regatta_messages (org_id, device_id, text)
    VALUES (${orgId}, ${id}, ${msg})
    RETURNING id, device_id, text, created_at
  `;
  return normalizeRegattaMessage(ins.rows[0]);
}

async function broadcastRegattaMessage(orgId, text, deviceIds = null) {
  if (!hasDb()) return [];
  let ids = Array.isArray(deviceIds)
    ? [...new Set(deviceIds.map((id) => String(id ?? '').trim()).filter(Boolean))]
    : [];
  if (!ids.length) {
    const devices = await listRegistryDevices(orgId);
    ids = devices.map((d) => String(d.uniqueId ?? '').trim()).filter(Boolean);
  }
  const messages = [];
  for (const deviceId of ids) {
    const message = await setRegattaMessage(orgId, deviceId, text);
    if (message) messages.push(message);
  }
  return messages;
}

async function clearRegattaMessage(orgId, deviceId) {
  if (!hasDb()) return false;
  const sql = await getSql();
  await ensureOrgsBootstrapped();
  const id = String(deviceId ?? '').trim();
  if (!id) return false;
  const upd = await sql`
    UPDATE rnz_regatta_messages
    SET cleared_at = NOW()
    WHERE org_id = ${orgId} AND device_id = ${id} AND cleared_at IS NULL
  `;
  return (upd.rowCount ?? 0) > 0;
}

module.exports = {
  hasDb,
  initSchema,
  ensureOrgsBootstrapped,
  findOrgByTokenHash,
  getDefaultOrg,
  isOrgAuthRequired,
  createOrg,
  createOrgExclusive,
  updateOrgName,
  rotateOrgToken,
  listOrgs,
  resolveMemoryOrgFromToken,
  persistBatch,
  endSession,
  getSessionEndedAtMs,
  startWalkupSession,
  endWalkupSession,
  listOpenWalkupSessions,
  heartbeatWalkupSession,
  raiseCapsizeAlert,
  setCapsizeHoldUntilUpright,
  getCapsizeHoldUntilUpright,
  clearCapsizeAlertDb,
  markCapsizeRespondingDb,
  getCapsizeClearedAtMs,
  listDeviceGpsFixes,
  markCapsizeSample,
  getCapsizeAlerts,
  maintainCapsizeAlerts,
  expireStaleCapsizeAlertsDb,
  CAPSIZE_ALERT_MAX_AGE_MS,
  fetchRecentSamplesByDevice,
  getLatestRowingTelemetry,
  getLatestBatteryByDevice,
  getLatestStrokeByDevice,
  getRecentStrokeRatesByDevice,
  getRecentMotionByDevice,
  getRecentGpsFixesByDevice,
  getDeviceIngestTimes,
  getDeviceRegistryTimes,
  getLatestSessionStateByDevice,
  getLatestSessionCrewMetaByDevice,
  inferBoatClassFromDeviceId,
  getMapPositions,
  getRegistryMapPositions,
  getRegistryGpsByDevice,
  getTraccarSnapshot,
  getRoutePositions,
  resolveDevice,
  listRegistryDevices,
  listHistoryDevicesDetailed,
  listSessions,
  getLogbook,
  getSessionFromDb,
  getDashboardHistory,
  getDashboardHistoryBySession,
  getStorageStats,
  deleteSession,
  deleteDeviceData,
  deleteSamplesInRange,
  deleteAllStoredData,
  getIdempotency,
  setIdempotency,
  listGeofences,
  createGeofence,
  updateGeofenceSettings,
  deleteGeofence,
  syncHazardPresence,
  getHazardRegister,
  listHazardZones,
  listTimingLines,
  createTimingLine,
  generateTimingSplitCourse,
  updateTimingLine,
  deleteTimingLine,
  deleteTimingCourseGroup,
  getActiveRegattaMessage,
  listActiveRegattaMessages,
  setRegattaMessage,
  broadcastRegattaMessage,
  clearRegattaMessage,
  ensureCapsizeNotifyEmailsTable,
  ensureCapsizeDayLogTable,
  listCapsizeDayLog,
  upsertCapsizeDayLogActive,
  acknowledgeCapsizeDayLog,
  markCapsizeDayLogCleared,
  listWorkoutLibrary,
  saveWorkoutLibrary,
  getWorkoutAssignment,
  saveWorkoutAssignment,
  listCapsizeNotifyEmails,
  addCapsizeNotifyEmail,
  removeCapsizeNotifyEmail,
  getFleetConfig,
  getOrgClientSettings,
  setOrgClientSettings,
  setShowOtherBoatsOnMap,
  listCoaches,
  createCoach,
  deleteCoach,
  listBoats,
  createBoat,
  updateBoat,
  deleteBoat,
};
