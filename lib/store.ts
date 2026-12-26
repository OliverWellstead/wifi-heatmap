import { Pool } from 'pg';
import { computeQuality, roundTo } from './quality';
import {
  normalizeKind,
  type ApiKeyRecord,
  type MeasurementKind,
  type RecentTest,
  type SaveInput,
  type Snapshot,
  type SnapshotPoint,
  type SnapshotStats,
  type SubscriptionRecord,
  type TestResult,
} from './types';

/** Optional time window (ms since epoch) for a snapshot view. */
export type Range = { from?: number | null; to?: number | null };

const SCHEMA = `
  create table if not exists measurements (
    id bigserial primary key,
    created_at timestamptz not null default now(),
    lat double precision,
    lng double precision,
    download_mbps real not null,
    latency_ms real not null,
    jitter_ms real not null,
    quality smallint not null check (quality between 0 and 100),
    connection text,
    radius_km real,
    samples integer not null default 1
  );
  alter table measurements add column if not exists radius_km real;
  alter table measurements add column if not exists samples integer not null default 1;
  alter table measurements add column if not exists kind text;
  alter table measurements add column if not exists note text;
  create index if not exists measurements_created_at_idx on measurements (created_at desc);
  create index if not exists measurements_geo_idx on measurements (lat, lng);
  create table if not exists subscriptions (
    user_sub text primary key,
    stripe_customer_id text,
    stripe_subscription_id text,
    status text not null default 'inactive',
    current_period_end bigint,
    updated_at bigint not null default 0
  );
  create index if not exists subscriptions_customer_idx on subscriptions (stripe_customer_id);
  create index if not exists subscriptions_subscription_idx on subscriptions (stripe_subscription_id);
  create table if not exists api_keys (
    id text primary key,
    user_sub text not null,
    key_hash text not null unique,
    prefix text not null,
    created_at bigint not null,
    revoked_at bigint,
    day text,
    day_count integer not null default 0,
    last_used_at bigint
  );
  create index if not exists api_keys_user_idx on api_keys (user_sub);
`;

/**
 * No rows are ever deleted. When the table gets very dense or the read query
 * starts to slow down, the map shows wider averaged cells (1 decimal place,
 * about 11 km) instead of 2-decimal cells (about 1 km).
 */
const DENSE_ROWS = 10_000;
const SLOW_MS = 500;
const MAX_POINTS = 4000;
const COARSE_HOLD_MS = 10 * 60_000;

let coarseUntil = 0;

/** A row counts as a Wi-Fi test unless it is a mobile-data check or a no-signal mark. */
function isWifiTest(kind: string | null | undefined, connection: string | null | undefined): boolean {
  return (kind ?? 'test') === 'test' && connection !== 'mobile' && connection !== 'none';
}

function pgRange(range: Range | undefined): { clause: string; values: number[] } {
  const clauses: string[] = [];
  const values: number[] = [];
  if (range?.from != null) {
    clauses.push(`created_at >= to_timestamp(${values.length + 1} / 1000.0)`);
    values.push(range.from);
  }
  if (range?.to != null) {
    clauses.push(`created_at <= to_timestamp(${values.length + 1} / 1000.0)`);
    values.push(range.to);
  }
  return { clause: clauses.length > 0 ? ` and ${clauses.join(' and ')}` : '', values };
}

function d1Range(range: Range | undefined): { clause: string; values: number[] } {
  const clauses: string[] = [];
  const values: number[] = [];
  if (range?.from != null) {
    clauses.push('created_at >= ?');
    values.push(range.from);
  }
  if (range?.to != null) {
    clauses.push('created_at <= ?');
    values.push(range.to);
  }
  return { clause: clauses.length > 0 ? ` and ${clauses.join(' and ')}` : '', values };
}

function pointsSql(decimals: 2 | 1, range?: Range): { text: string; values: number[] } {
  const r = pgRange(range);
  const wifi = "coalesce(kind, 'test') = 'test' and coalesce(connection, '') not in ('mobile', 'none')";
  const w = 'coalesce(samples, 1)';
  return {
    text: `
  select round(lat::numeric, ${decimals})::float8 as lat,
         round(lng::numeric, ${decimals})::float8 as lng,
         coalesce(round((sum(quality::numeric * ${w}) filter (where ${wifi}) / nullif(sum(${w}) filter (where ${wifi}), 0))::numeric)::int, 0) as q,
         coalesce(round((sum(download_mbps::numeric * ${w}) filter (where ${wifi}) / nullif(sum(${w}) filter (where ${wifi}), 0))::numeric, 1)::float8, 0) as d,
         coalesce(round((sum(latency_ms::numeric * ${w}) filter (where ${wifi}) / nullif(sum(${w}) filter (where ${wifi}), 0))::numeric, 1)::float8, 0) as l,
         coalesce(sum(${w}), 0)::int as n,
         (max(extract(epoch from created_at)) * 1000)::float8 as ts,
         coalesce(round((sum(coalesce(radius_km, 1)::numeric * ${w}) / nullif(sum(${w}), 0))::numeric, 2)::float8, 1) as r,
         coalesce(sum(${w}) filter (where ${wifi}), 0)::int as wt,
         coalesce(sum(${w}) filter (where kind = 'nosignal'), 0)::int as nn
  from measurements
  where lat is not null and lng is not null${r.clause}
  group by 1, 2
  order by n desc
  limit ${MAX_POINTS}
`,
    values: r.values,
  };
}

function statsSql(range?: Range): { text: string; values: number[] } {
  const r = pgRange(range);
  const wifi = "coalesce(kind, 'test') = 'test' and coalesce(connection, '') not in ('mobile', 'none')";
  const w = 'coalesce(samples, 1)';
  return {
    text: `
  select coalesce(sum(${w}), 0)::int as tests,
         coalesce(round((sum(download_mbps::numeric * ${w}) filter (where ${wifi}) / nullif(sum(${w}) filter (where ${wifi}), 0))::numeric, 1)::float8, 0) as avg_download,
         coalesce(round((sum(latency_ms::numeric * ${w}) filter (where ${wifi}) / nullif(sum(${w}) filter (where ${wifi}), 0))::numeric, 1)::float8, 0) as avg_latency,
         coalesce(round((percentile_cont(0.5) within group (order by case when ${wifi} then quality end))::numeric), 0)::int as median_quality
  from measurements
  where lat is not null and lng is not null${r.clause}
`,
    values: r.values,
  };
}

function recentSql(range?: Range): { text: string; values: number[] } {
  const r = pgRange(range);
  return {
    text: `
  select id::text as id,
         (extract(epoch from created_at) * 1000)::float8 as ts,
         quality as q,
         round(download_mbps::numeric, 1)::float8 as d,
         round(latency_ms::numeric, 1)::float8 as l,
         (lat is not null) as mapped,
         coalesce(kind, 'test') as kind
  from measurements
  where true${r.clause}
  order by created_at desc
  limit 12
`,
    values: r.values,
  };
}

type Row = {
  id: number;
  ts: number;
  lat: number | null;
  lng: number | null;
  downloadMbps: number;
  latencyMs: number;
  jitterMs: number;
  quality: number;
  connection: string | null;
  radiusKm: number | null;
  kind: MeasurementKind | null;
  note: string | null;
  samples: number;
};

type Cell = {
  lat: number;
  lng: number;
  qSum: number;
  dSum: number;
  lSum: number;
  rSum: number;
  n: number;
  ts: number;
  /** Wi-Fi test count and no-signal count. */
  wt: number;
  nn: number;
};

let poolPromise: Promise<Pool | null> | null = null;
let schemaReady = false;

/** Cloudflare Workers cannot reuse a socket across requests. */
function isWorkersRuntime(): boolean {
  return typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
}

function getPool(): Promise<Pool | null> {
  if (isWorkersRuntime()) return initPool();
  if (!poolPromise) poolPromise = initPool();
  return poolPromise;
}

async function closePool(pool: Pool | null): Promise<void> {
  if (!pool || !isWorkersRuntime()) return;
  try {
    await pool.end();
  } catch {
    // The request is done; nothing else to clean up.
  }
}

async function initPool(): Promise<Pool | null> {
  const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
  if (!connectionString) return null;

  let pool: Pool | null = null;
  try {
    const local = /localhost|127\.0\.0\.1/.test(connectionString);
    pool = new Pool({
      connectionString,
      max: isWorkersRuntime() ? 1 : 4,
      ssl: local ? undefined : { rejectUnauthorized: false },
      connectionTimeoutMillis: 8000,
    });
    pool.on('error', (error) => console.error('[signal] postgres pool error', error));
    if (!schemaReady) {
      await pool.query(SCHEMA);
      schemaReady = true;
    }
    return pool;
  } catch (error) {
    if (pool) await pool.end().catch(() => {});
    console.error('[signal] database unavailable, falling back to in-memory store', error);
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Cloudflare D1 store (Workers only, bound as SIGNAL_DB)              */
/* ------------------------------------------------------------------ */

type D1Prepared = {
  bind(...values: unknown[]): D1Prepared;
  all<T>(): Promise<{ results: T[] }>;
  first<T>(): Promise<T | null>;
  run(): Promise<unknown>;
};

type D1DatabaseLike = {
  prepare(sql: string): D1Prepared;
};

let d1SchemaReady = false;

/** Short cache so polls reuse one snapshot instead of scanning D1 again. */
const SNAPSHOT_TTL_MS = 25_000;
let snapshotCache: { key: string; at: number; value: Snapshot } | null = null;

function clearSnapshotCache(): void {
  snapshotCache = null;
}

async function getD1(): Promise<D1DatabaseLike | null> {
  if (!isWorkersRuntime()) return null;
  try {
    const { getCloudflareContext } = await import('@opennextjs/cloudflare');
    const env = getCloudflareContext().env as unknown as Record<string, unknown>;
    return (env.SIGNAL_DB as D1DatabaseLike | undefined) ?? null;
  } catch {
    return null;
  }
}

async function ensureD1Schema(db: D1DatabaseLike): Promise<void> {
  if (d1SchemaReady) return;
  await db
    .prepare(
      `create table if not exists measurements (
        id integer primary key autoincrement,
        created_at integer not null,
        lat real,
        lng real,
        download_mbps real not null,
        latency_ms real not null,
        jitter_ms real not null,
        quality integer not null check (quality between 0 and 100),
        connection text,
        radius_km real,
        samples integer not null default 1,
        kind text,
        note text
      )`,
    )
    .run();
  await db
    .prepare(
      'create index if not exists measurements_created_at_idx on measurements (created_at desc)',
    )
    .run();
  await db
    .prepare('create index if not exists measurements_geo_idx on measurements (lat, lng)')
    .run();
  for (const sql of [
    'alter table measurements add column radius_km real',
    'alter table measurements add column samples integer not null default 1',
    'alter table measurements add column kind text',
    'alter table measurements add column note text',
  ]) {
    try {
      await db.prepare(sql).run();
    } catch {
      // Column already exists.
    }
  }
  await db
    .prepare(
      `create table if not exists subscriptions (
        user_sub text primary key,
        stripe_customer_id text,
        stripe_subscription_id text,
        status text not null default 'inactive',
        current_period_end integer,
        updated_at integer not null default 0
      )`,
    )
    .run();
  await db
    .prepare('create index if not exists subscriptions_customer_idx on subscriptions (stripe_customer_id)')
    .run();
  await db
    .prepare(
      'create index if not exists subscriptions_subscription_idx on subscriptions (stripe_subscription_id)',
    )
    .run();
  await db
    .prepare(
      `create table if not exists api_keys (
        id text primary key,
        user_sub text not null,
        key_hash text not null unique,
        prefix text not null,
        created_at integer not null,
        revoked_at integer,
        day text,
        day_count integer not null default 0,
        last_used_at integer
      )`,
    )
    .run();
  await db.prepare('create index if not exists api_keys_user_idx on api_keys (user_sub)').run();
  d1SchemaReady = true;
}

function d1Stmt(db: D1DatabaseLike, sql: string, values: unknown[]): D1Prepared {
  const stmt = db.prepare(sql);
  return values.length > 0 ? stmt.bind(...values) : stmt;
}

async function d1Snapshot(db: D1DatabaseLike, range?: Range): Promise<Snapshot> {
  const cacheKey = `${range?.from ?? ''}:${range?.to ?? ''}`;
  if (snapshotCache && snapshotCache.key === cacheKey && Date.now() - snapshotCache.at < SNAPSHOT_TTL_MS) {
    return snapshotCache.value;
  }

  await ensureD1Schema(db);

  const started = Date.now();
  const coarseMode = started < coarseUntil;
  const r = d1Range(range);
  // One scan of the table; points, stats, median and recent are built here.
  const result = await d1Stmt(
    db,
    `select cast(id as text) as id, created_at as ts, lat, lng,
            download_mbps, latency_ms, quality, connection, radius_km, kind,
            coalesce(samples, 1) as samples
     from measurements
     where true${r.clause}`,
    r.values,
  ).all<Record<string, unknown>>();
  const rows: AggRow[] = result.results.map((row) => ({
    id: String(row.id),
    ts: Number(row.ts),
    lat: row.lat == null ? null : Number(row.lat),
    lng: row.lng == null ? null : Number(row.lng),
    downloadMbps: Number(row.download_mbps),
    latencyMs: Number(row.latency_ms),
    quality: Number(row.quality),
    connection: row.connection == null ? null : String(row.connection),
    radiusKm: row.radius_km == null ? null : Number(row.radius_km),
    kind: row.kind == null ? null : normalizeKind(row.kind),
    samples: Math.max(1, Math.round(Number(row.samples ?? 1))),
  }));

  const elapsed = Date.now() - started;
  const mapped = rows.filter((row) => row.lat != null && row.lng != null);
  let snapshot = aggregateRows(rows, coarseMode ? 1 : 2, 'd1');
  const dense = mapped.length > DENSE_ROWS || elapsed > SLOW_MS;
  if (!coarseMode && (dense || snapshot.points.length >= MAX_POINTS)) {
    // The fine grid is dense or slow. Average into wider cells from the same
    // rows and keep every raw row. Retry the fine grid after a short hold.
    snapshot = aggregateRows(rows, 1, 'd1');
    coarseUntil = Date.now() + COARSE_HOLD_MS;
  } else if (coarseMode && dense) {
    coarseUntil = Date.now() + COARSE_HOLD_MS;
  }

  snapshotCache = { key: cacheKey, at: Date.now(), value: snapshot };
  return snapshot;
}

/* ------------------------------------------------------------------ */
/* In-memory store — real results for this process only, no demo data. */
/* ------------------------------------------------------------------ */

const MEMORY: Row[] = [];
let memoryId = 1;

/* ------------------------------------------------------------------ */
/* Writes                                                              */
/* ------------------------------------------------------------------ */

/** Client timestamps are kept, but only inside a sane window around now. */
function clampTimestamp(at: number | null | undefined): number {
  const now = Date.now();
  if (at == null || !Number.isFinite(at)) return now;
  const earliest = now - 60 * 24 * 3600_000;
  return Math.min(now + 300_000, Math.max(earliest, Math.round(at)));
}

/** What a stored row looks like on the map: Wi-Fi test, no signal, or mobile data. */
function categoryOf(kind: MeasurementKind, connection: string | null): MeasurementKind {
  if (kind === 'test' && connection !== 'mobile' && connection !== 'none') return 'test';
  if (kind === 'nosignal') return 'nosignal';
  return 'mobile';
}

type MergedRow = {
  id: string | number;
  ts: number;
  downloadMbps: number;
  latencyMs: number;
  jitterMs: number;
  quality: number;
  radiusKm: number | null;
  samples: number;
};

type NewValues = {
  downloadMbps: number;
  latencyMs: number;
  jitterMs: number;
  quality: number;
  radiusKm: number | null;
  ts: number;
};

/** Averages a new test into the row that already sits on the same map point. */
function mergeIntoExisting(old: MergedRow, next: NewValues): MergedRow {
  const count = Math.max(1, Math.round(old.samples || 1));
  const samples = count + 1;
  const avg = (a: number, b: number, places: number) =>
    roundTo((a * count + b) / samples, places);
  return {
    id: old.id,
    ts: Math.max(old.ts, next.ts),
    downloadMbps: avg(old.downloadMbps, next.downloadMbps, 2),
    latencyMs: avg(old.latencyMs, next.latencyMs, 2),
    jitterMs: avg(old.jitterMs, next.jitterMs, 2),
    quality: Math.max(
      0,
      Math.min(100, Math.round((old.quality * count + next.quality) / samples)),
    ),
    radiusKm: avg(old.radiusKm ?? 1, next.radiusKm ?? 1, 2),
    samples,
  };
}

export async function saveMeasurement(input: SaveInput): Promise<TestResult> {
  const kind = normalizeKind(input.kind);
  // Only a real Wi-Fi speed test has a quality score; marks and probes are 0.
  const quality = kind === 'test' ? computeQuality(input) : 0;
  const lat =
    input.lat != null && Number.isFinite(input.lat) && Math.abs(input.lat) <= 90
      ? roundTo(input.lat, 2)
      : null;
  const lng =
    lat != null && input.lng != null && Number.isFinite(input.lng) && Math.abs(input.lng) <= 180
      ? roundTo(input.lng, 2)
      : null;

  const downloadMbps = roundTo(input.downloadMbps, 2);
  const latencyMs = roundTo(input.latencyMs, 2);
  const jitterMs = roundTo(input.jitterMs, 2);
  const connection = input.connection ? input.connection.slice(0, 24) : null;
  const note =
    typeof input.note === 'string' && input.note.trim().length > 0
      ? input.note.trim().slice(0, 140)
      : null;
  const radiusKm =
    input.radiusKm != null && Number.isFinite(input.radiusKm)
      ? Math.min(10, Math.max(1, input.radiusKm))
      : null;
  const ts = clampTimestamp(input.at);
  const category = categoryOf(kind, connection);
  const next: NewValues = { downloadMbps, latencyMs, jitterMs, quality, radiusKm, ts };
  const resultFor = (row: MergedRow): TestResult => ({
    id: row.id,
    ts: row.ts,
    downloadMbps: row.downloadMbps,
    latencyMs: row.latencyMs,
    jitterMs: row.jitterMs,
    quality: row.quality,
    lat,
    lng,
    k: category,
  });

  const d1 = await getD1();
  if (d1) {
    try {
      await ensureD1Schema(d1);
      if (lat != null && lng != null) {
        const existing = await d1
          .prepare(
            `select cast(id as text) as id, created_at as ts, download_mbps, latency_ms,
                    jitter_ms, quality, radius_km, coalesce(samples, 1) as samples
             from measurements
             where lat = ? and lng = ? and coalesce(kind, 'test') = ?
             order by id desc
             limit 1`,
          )
          .bind(lat, lng, category)
          .first<Record<string, unknown>>();
        if (existing) {
          const old: MergedRow = {
            id: String(existing.id),
            ts: Number(existing.ts),
            downloadMbps: Number(existing.download_mbps),
            latencyMs: Number(existing.latency_ms),
            jitterMs: Number(existing.jitter_ms),
            quality: Number(existing.quality),
            radiusKm: existing.radius_km == null ? null : Number(existing.radius_km),
            samples: Number(existing.samples ?? 1),
          };
          const merged = mergeIntoExisting(old, next);
          await d1
            .prepare(
              `update measurements
               set created_at = ?, download_mbps = ?, latency_ms = ?, jitter_ms = ?,
                   quality = ?, radius_km = ?, samples = ?
               where id = ?`,
            )
            .bind(
              merged.ts,
              merged.downloadMbps,
              merged.latencyMs,
              merged.jitterMs,
              merged.quality,
              merged.radiusKm,
              merged.samples,
              merged.id,
            )
            .run();
          clearSnapshotCache();
          return resultFor(merged);
        }
      }
      const row = await d1
        .prepare(
          `insert into measurements (created_at, lat, lng, download_mbps, latency_ms, jitter_ms, quality, connection, radius_km, kind, note, samples)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
           returning id`,
        )
        .bind(
          ts,
          lat,
          lng,
          downloadMbps,
          latencyMs,
          jitterMs,
          quality,
          connection,
          radiusKm,
          category,
          note,
        )
        .first<{ id: number | string }>();
      clearSnapshotCache();
      return resultFor({ ...next, id: String(row?.id ?? ts), samples: 1 });
    } catch (error) {
      console.error('[signal] d1 write failed, falling back', error);
    }
  }

  const pool = await getPool();
  if (pool) {
    try {
      if (lat != null && lng != null) {
        const { rows } = await pool.query<Record<string, unknown>>(
          `select id::text as id, (extract(epoch from created_at) * 1000)::float8 as ts,
                  download_mbps, latency_ms, jitter_ms, quality, radius_km,
                  coalesce(samples, 1) as samples
           from measurements
           where lat = $1 and lng = $2 and coalesce(kind, 'test') = $3
           order by id desc
           limit 1`,
          [lat, lng, category],
        );
        if (rows[0]) {
          const r = rows[0];
          const old: MergedRow = {
            id: String(r.id),
            ts: Number(r.ts),
            downloadMbps: Number(r.download_mbps),
            latencyMs: Number(r.latency_ms),
            jitterMs: Number(r.jitter_ms),
            quality: Number(r.quality),
            radiusKm: r.radius_km == null ? null : Number(r.radius_km),
            samples: Number(r.samples ?? 1),
          };
          const merged = mergeIntoExisting(old, next);
          await pool.query(
            `update measurements
             set created_at = to_timestamp($2 / 1000.0), download_mbps = $3, latency_ms = $4,
                 jitter_ms = $5, quality = $6, radius_km = $7, samples = $8
             where id = $1::bigint`,
            [
              merged.id,
              merged.ts,
              merged.downloadMbps,
              merged.latencyMs,
              merged.jitterMs,
              merged.quality,
              merged.radiusKm,
              merged.samples,
            ],
          );
          clearSnapshotCache();
          return resultFor(merged);
        }
      }
      const { rows } = await pool.query<{ id: string; ts: number }>(
        `insert into measurements (created_at, lat, lng, download_mbps, latency_ms, jitter_ms, quality, connection, radius_km, kind, note, samples)
         values (to_timestamp($1 / 1000.0), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 1)
         returning id::text as id, (extract(epoch from created_at) * 1000)::float8 as ts`,
        [ts, lat, lng, downloadMbps, latencyMs, jitterMs, quality, connection, radiusKm, category, note],
      );
      clearSnapshotCache();
      return resultFor({ ...next, id: rows[0].id, ts: Number(rows[0].ts), samples: 1 });
    } finally {
      await closePool(pool);
    }
  }

  if (lat != null && lng != null) {
    for (let i = MEMORY.length - 1; i >= 0; i -= 1) {
      const row = MEMORY[i];
      if (row.lat === lat && row.lng === lng && normalizeKind(row.kind) === category) {
        const old: MergedRow = {
          id: row.id,
          ts: row.ts,
          downloadMbps: row.downloadMbps,
          latencyMs: row.latencyMs,
          jitterMs: row.jitterMs,
          quality: row.quality,
          radiusKm: row.radiusKm,
          samples: row.samples ?? 1,
        };
        const merged = mergeIntoExisting(old, next);
        MEMORY[i] = {
          ...row,
          ts: merged.ts,
          downloadMbps: merged.downloadMbps,
          latencyMs: merged.latencyMs,
          jitterMs: merged.jitterMs,
          quality: merged.quality,
          radiusKm: merged.radiusKm,
          samples: merged.samples,
        };
        clearSnapshotCache();
        return resultFor(merged);
      }
    }
  }

  const id = memoryId++;
  MEMORY.push({
    id,
    ts,
    lat,
    lng,
    downloadMbps,
    latencyMs,
    jitterMs,
    quality,
    connection,
    radiusKm,
    kind: category,
    note,
    samples: 1,
  });
  if (MEMORY.length > 5000) MEMORY.splice(0, MEMORY.length - 5000);
  clearSnapshotCache();

  return resultFor({ ...next, id, samples: 1 });
}

/* ------------------------------------------------------------------ */
/* Reads                                                               */
/* ------------------------------------------------------------------ */

export async function getSnapshot(range?: Range): Promise<Snapshot> {
  const d1 = await getD1();
  if (d1) {
    try {
      return await d1Snapshot(d1, range);
    } catch (error) {
      console.error('[signal] d1 snapshot failed, falling back', error);
    }
  }

  const pool = await getPool();

  if (pool) {
    try {
      const started = Date.now();
      const coarseMode = started < coarseUntil;
      const window = range ?? undefined;
      const pointQuery = pointsSql(coarseMode ? 1 : 2, window);
      const statQuery = statsSql(window);
      const recentQuery = recentSql(window);
      const [pointsResult, statsResult, recentResult] = await Promise.all([
        pool.query(pointQuery.text, pointQuery.values),
        pool.query(statQuery.text, statQuery.values),
        pool.query(recentQuery.text, recentQuery.values),
      ]);
      const elapsed = Date.now() - started;
      const stats = toStats(statsResult.rows[0]);
      let points = pointsResult.rows.map(toPoint);

      const dense = stats.tests > DENSE_ROWS || elapsed > SLOW_MS;
      if (!coarseMode && (dense || points.length >= MAX_POINTS)) {
        // The fine grid is dense or slow. Average into wider cells for now and
        // keep every raw row. Retry the fine grid after a short hold.
        const coarseQuery = pointsSql(1, window);
        const coarse = await pool.query(coarseQuery.text, coarseQuery.values);
        points = coarse.rows.map(toPoint);
        coarseUntil = Date.now() + COARSE_HOLD_MS;
      } else if (coarseMode && dense) {
        coarseUntil = Date.now() + COARSE_HOLD_MS;
      }

      return {
        points,
        recent: recentResult.rows.map(toRecent),
        stats,
        storage: 'postgres',
      };
    } catch (error) {
      console.error('[signal] snapshot query failed, falling back to memory', error);
    } finally {
      await closePool(pool);
    }
  }

  return memorySnapshot(range);
}

function toPoint(row: Record<string, unknown>): SnapshotPoint {
  const wifiTests = Number(row.wt ?? row.n ?? 0);
  const noSignal = Number(row.nn ?? 0);
  const k: MeasurementKind =
    wifiTests > 0 ? 'test' : noSignal > 0 ? 'nosignal' : 'mobile';
  return {
    lat: Number(row.lat),
    lng: Number(row.lng),
    q: Number(row.q ?? 0),
    d: Number(row.d ?? 0),
    l: Number(row.l ?? 0),
    n: Number(row.n),
    ts: Number(row.ts),
    r: Number(row.r ?? 1),
    k,
  };
}

function toStats(row: Record<string, unknown> | undefined): SnapshotStats {
  return {
    tests: Number(row?.tests ?? 0),
    avgDownload: Number(row?.avg_download ?? 0),
    avgLatency: Number(row?.avg_latency ?? 0),
    medianQuality: Number(row?.median_quality ?? 0),
  };
}

function toRecent(row: Record<string, unknown>): RecentTest {
  return {
    id: String(row.id),
    ts: Number(row.ts),
    q: Number(row.q),
    d: Number(row.d),
    l: Number(row.l),
    mapped: Boolean(row.mapped),
    k: normalizeKind(row.kind),
  };
}

function inRange(ts: number, range?: Range): boolean {
  if (range?.from != null && ts < range.from) return false;
  if (range?.to != null && ts > range.to) return false;
  return true;
}

type AggRow = {
  id: string | number;
  ts: number;
  lat: number | null;
  lng: number | null;
  downloadMbps: number;
  latencyMs: number;
  quality: number;
  connection: string | null;
  radiusKm: number | null;
  kind: MeasurementKind | null;
  samples: number;
};

/** Builds the map points, stats, median and recent list from stored rows. */
function aggregateRows(
  rows: AggRow[],
  decimals: 2 | 1,
  storage: Snapshot['storage'],
): Snapshot {
  const cells = new Map<string, Cell>();

  for (const row of rows) {
    if (row.lat == null || row.lng == null) continue;

    const lat = roundTo(row.lat, decimals);
    const lng = roundTo(row.lng, decimals);
    const key = `${lat},${lng}`;
    const cell = cells.get(key) ?? {
      lat,
      lng,
      qSum: 0,
      dSum: 0,
      lSum: 0,
      rSum: 0,
      n: 0,
      ts: 0,
      wt: 0,
      nn: 0,
    };

    const kind = normalizeKind(row.kind);
    const samples = Math.max(1, Math.round(row.samples || 1));
    const wifiTest = kind === 'test' && row.connection !== 'mobile' && row.connection !== 'none';
    if (wifiTest) {
      cell.qSum += row.quality * samples;
      cell.dSum += row.downloadMbps * samples;
      cell.lSum += row.latencyMs * samples;
      cell.wt += samples;
    }
    if (kind === 'nosignal') cell.nn += samples;
    cell.rSum += (row.radiusKm ?? 1) * samples;
    cell.n += samples;
    cell.ts = Math.max(cell.ts, row.ts);
    cells.set(key, cell);
  }

  const recent = [...rows]
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 12)
    .map((row) => ({
      id: row.id,
      ts: row.ts,
      q: row.quality,
      d: roundTo(row.downloadMbps, 1),
      l: roundTo(row.latencyMs, 1),
      mapped: row.lat != null,
      k: normalizeKind(row.kind),
    }));

  const points: SnapshotPoint[] = [...cells.values()]
    .map((cell) => {
      const k: MeasurementKind =
        cell.wt > 0 ? 'test' : cell.nn > 0 ? 'nosignal' : 'mobile';
      return {
        lat: cell.lat,
        lng: cell.lng,
        q: cell.wt > 0 ? Math.round(cell.qSum / cell.wt) : 0,
        d: cell.wt > 0 ? roundTo(cell.dSum / cell.wt, 1) : 0,
        l: cell.wt > 0 ? roundTo(cell.lSum / cell.wt, 1) : 0,
        n: cell.n,
        ts: cell.ts,
        r: roundTo(cell.rSum / cell.n, 2),
        k,
      };
    })
    .sort((a, b) => b.n - a.n)
    .slice(0, MAX_POINTS);

  const mappedRows = rows.filter((row) => row.lat != null && row.lng != null);
  const wifiRows = mappedRows.filter((row) =>
    isWifiTest(row.kind, row.connection),
  );

  const weightOf = (row: AggRow) => Math.max(1, Math.round(row.samples || 1));
  const stats: SnapshotStats = {
    tests: mappedRows.reduce((sum, row) => sum + weightOf(row), 0),
    avgDownload: weightedAverage(
      wifiRows.map((row) => ({ value: row.downloadMbps, weight: weightOf(row) })),
    ),
    avgLatency: weightedAverage(
      wifiRows.map((row) => ({ value: row.latencyMs, weight: weightOf(row) })),
    ),
    medianQuality: weightedMedian(
      wifiRows.map((row) => ({ value: row.quality, weight: weightOf(row) })),
    ),
  };

  return {
    points,
    recent,
    stats,
    storage,
  };
}

function memorySnapshot(range?: Range): Snapshot {
  return aggregateRows(
    MEMORY.filter((row) => inRange(row.ts, range)),
    2,
    'memory',
  );
}

function weightedAverage(rows: { value: number; weight: number }[]): number {
  let sum = 0;
  let weight = 0;
  for (const row of rows) {
    sum += row.value * row.weight;
    weight += row.weight;
  }
  return weight > 0 ? roundTo(sum / weight, 1) : 0;
}

function weightedMedian(rows: { value: number; weight: number }[]): number {
  if (rows.length === 0) return 0;
  const sorted = [...rows].sort((a, b) => a.value - b.value);
  const total = sorted.reduce((sum, row) => sum + row.weight, 0);
  let seen = 0;
  for (const row of sorted) {
    seen += row.weight;
    if (seen >= total / 2) return Math.round(row.value);
  }
  return Math.round(sorted[sorted.length - 1].value);
}

/* ------------------------------------------------------------------ */
/* Pro subscriptions and API keys                                      */
/* ------------------------------------------------------------------ */

type MemorySubscription = SubscriptionRecord & { updatedAt: number };
type MemoryApiKey = ApiKeyRecord & { keyHash: string };

const SUBSCRIPTIONS: MemorySubscription[] = [];
const API_KEYS: MemoryApiKey[] = [];

function toSubscriptionRecord(
  row: Record<string, unknown> | null | undefined,
): SubscriptionRecord | null {
  if (!row || row.user_sub == null) return null;
  return {
    userSub: String(row.user_sub),
    stripeCustomerId: row.stripe_customer_id == null ? null : String(row.stripe_customer_id),
    stripeSubscriptionId:
      row.stripe_subscription_id == null ? null : String(row.stripe_subscription_id),
    status: String(row.status ?? 'inactive'),
    currentPeriodEnd: row.current_period_end == null ? null : Number(row.current_period_end),
  };
}

function toApiKeyRecord(row: Record<string, unknown> | null | undefined): ApiKeyRecord | null {
  if (!row || row.id == null) return null;
  return {
    id: String(row.id),
    userSub: String(row.user_sub ?? ''),
    prefix: String(row.prefix ?? ''),
    createdAt: Number(row.created_at ?? 0),
    revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
    day: row.day == null ? null : String(row.day),
    dayCount: Number(row.day_count ?? 0),
    lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at),
  };
}

export async function getSubscription(userSub: string): Promise<SubscriptionRecord | null> {
  const d1 = await getD1();
  if (d1) {
    try {
      await ensureD1Schema(d1);
      const row = await d1
        .prepare(
          `select user_sub, stripe_customer_id, stripe_subscription_id, status, current_period_end
           from subscriptions where user_sub = ?`,
        )
        .bind(userSub)
        .first<Record<string, unknown>>();
      return toSubscriptionRecord(row);
    } catch (error) {
      console.error('[signal] d1 subscription read failed, falling back', error);
    }
  }

  const pool = await getPool();
  if (pool) {
    try {
      const { rows } = await pool.query<Record<string, unknown>>(
        `select user_sub, stripe_customer_id, stripe_subscription_id, status, current_period_end
         from subscriptions where user_sub = $1`,
        [userSub],
      );
      return toSubscriptionRecord(rows[0]);
    } catch (error) {
      console.error('[signal] subscription query failed, falling back to memory', error);
    } finally {
      await closePool(pool);
    }
  }

  const memory = SUBSCRIPTIONS.find((row) => row.userSub === userSub);
  if (!memory) return null;
  return {
    userSub: memory.userSub,
    stripeCustomerId: memory.stripeCustomerId,
    stripeSubscriptionId: memory.stripeSubscriptionId,
    status: memory.status,
    currentPeriodEnd: memory.currentPeriodEnd,
  };
}

export async function saveSubscription(input: SubscriptionRecord): Promise<void> {
  const updatedAt = Date.now();

  const d1 = await getD1();
  if (d1) {
    try {
      await ensureD1Schema(d1);
      await d1
        .prepare(
          `insert into subscriptions (user_sub, stripe_customer_id, stripe_subscription_id, status, current_period_end, updated_at)
           values (?, ?, ?, ?, ?, ?)
           on conflict(user_sub) do update set
             stripe_customer_id = coalesce(excluded.stripe_customer_id, subscriptions.stripe_customer_id),
             stripe_subscription_id = coalesce(excluded.stripe_subscription_id, subscriptions.stripe_subscription_id),
             status = excluded.status,
             current_period_end = excluded.current_period_end,
             updated_at = excluded.updated_at`,
        )
        .bind(
          input.userSub,
          input.stripeCustomerId,
          input.stripeSubscriptionId,
          input.status,
          input.currentPeriodEnd,
          updatedAt,
        )
        .run();
      return;
    } catch (error) {
      console.error('[signal] d1 subscription write failed, falling back', error);
    }
  }

  const pool = await getPool();
  if (pool) {
    try {
      await pool.query(
        `insert into subscriptions (user_sub, stripe_customer_id, stripe_subscription_id, status, current_period_end, updated_at)
         values ($1, $2, $3, $4, $5, $6)
         on conflict (user_sub) do update set
           stripe_customer_id = coalesce(excluded.stripe_customer_id, subscriptions.stripe_customer_id),
           stripe_subscription_id = coalesce(excluded.stripe_subscription_id, subscriptions.stripe_subscription_id),
           status = excluded.status,
           current_period_end = excluded.current_period_end,
           updated_at = excluded.updated_at`,
        [
          input.userSub,
          input.stripeCustomerId,
          input.stripeSubscriptionId,
          input.status,
          input.currentPeriodEnd,
          updatedAt,
        ],
      );
      return;
    } catch (error) {
      console.error('[signal] subscription write failed, falling back to memory', error);
    } finally {
      await closePool(pool);
    }
  }

  const existing = SUBSCRIPTIONS.find((row) => row.userSub === input.userSub);
  if (existing) {
    existing.stripeCustomerId = input.stripeCustomerId ?? existing.stripeCustomerId;
    existing.stripeSubscriptionId = input.stripeSubscriptionId ?? existing.stripeSubscriptionId;
    existing.status = input.status;
    existing.currentPeriodEnd = input.currentPeriodEnd;
    existing.updatedAt = updatedAt;
  } else {
    SUBSCRIPTIONS.push({ ...input, updatedAt });
  }
}

/** Finds the account for a Stripe customer or subscription id. */
export async function findSubscriptionByStripe(ids: {
  customerId?: string | null;
  subscriptionId?: string | null;
}): Promise<SubscriptionRecord | null> {
  const customerId = ids.customerId ?? null;
  const subscriptionId = ids.subscriptionId ?? null;
  if (!customerId && !subscriptionId) return null;

  const d1 = await getD1();
  if (d1) {
    try {
      await ensureD1Schema(d1);
      const row = await d1
        .prepare(
          `select user_sub, stripe_customer_id, stripe_subscription_id, status, current_period_end
           from subscriptions
           where stripe_subscription_id = ? or stripe_customer_id = ?
           limit 1`,
        )
        .bind(subscriptionId, customerId)
        .first<Record<string, unknown>>();
      return toSubscriptionRecord(row);
    } catch (error) {
      console.error('[signal] d1 subscription lookup failed, falling back', error);
    }
  }

  const pool = await getPool();
  if (pool) {
    try {
      const { rows } = await pool.query<Record<string, unknown>>(
        `select user_sub, stripe_customer_id, stripe_subscription_id, status, current_period_end
         from subscriptions
         where stripe_subscription_id = $1 or stripe_customer_id = $2
         limit 1`,
        [subscriptionId, customerId],
      );
      return toSubscriptionRecord(rows[0]);
    } catch (error) {
      console.error('[signal] subscription lookup failed, falling back to memory', error);
    } finally {
      await closePool(pool);
    }
  }

  const memory = SUBSCRIPTIONS.find(
    (row) =>
      (subscriptionId != null && row.stripeSubscriptionId === subscriptionId) ||
      (customerId != null && row.stripeCustomerId === customerId),
  );
  if (!memory) return null;
  return {
    userSub: memory.userSub,
    stripeCustomerId: memory.stripeCustomerId,
    stripeSubscriptionId: memory.stripeSubscriptionId,
    status: memory.status,
    currentPeriodEnd: memory.currentPeriodEnd,
  };
}

/** Replaces the active API key of an account with a new one. */
export async function createApiKey(input: {
  id: string;
  userSub: string;
  keyHash: string;
  prefix: string;
  createdAt: number;
}): Promise<void> {
  const d1 = await getD1();
  if (d1) {
    try {
      await ensureD1Schema(d1);
      await d1
        .prepare('update api_keys set revoked_at = ? where user_sub = ? and revoked_at is null')
        .bind(input.createdAt, input.userSub)
        .run();
      await d1
        .prepare(
          `insert into api_keys (id, user_sub, key_hash, prefix, created_at, revoked_at, day, day_count, last_used_at)
           values (?, ?, ?, ?, ?, null, null, 0, null)`,
        )
        .bind(input.id, input.userSub, input.keyHash, input.prefix, input.createdAt)
        .run();
      return;
    } catch (error) {
      console.error('[signal] d1 api key write failed, falling back', error);
    }
  }

  const pool = await getPool();
  if (pool) {
    try {
      await pool.query(
        'update api_keys set revoked_at = $1 where user_sub = $2 and revoked_at is null',
        [input.createdAt, input.userSub],
      );
      await pool.query(
        `insert into api_keys (id, user_sub, key_hash, prefix, created_at, revoked_at, day, day_count, last_used_at)
         values ($1, $2, $3, $4, $5, null, null, 0, null)`,
        [input.id, input.userSub, input.keyHash, input.prefix, input.createdAt],
      );
      return;
    } catch (error) {
      console.error('[signal] api key write failed, falling back to memory', error);
    } finally {
      await closePool(pool);
    }
  }

  for (const key of API_KEYS) {
    if (key.userSub === input.userSub && key.revokedAt == null) key.revokedAt = input.createdAt;
  }
  API_KEYS.push({
    id: input.id,
    userSub: input.userSub,
    prefix: input.prefix,
    createdAt: input.createdAt,
    revokedAt: null,
    day: null,
    dayCount: 0,
    lastUsedAt: null,
    keyHash: input.keyHash,
  });
}

/** The active (not revoked) API key summary for an account. */
export async function getApiKey(userSub: string): Promise<ApiKeyRecord | null> {
  const d1 = await getD1();
  if (d1) {
    try {
      await ensureD1Schema(d1);
      const row = await d1
        .prepare(
          `select id, user_sub, prefix, created_at, revoked_at, day, day_count, last_used_at
           from api_keys where user_sub = ? and revoked_at is null
           order by created_at desc limit 1`,
        )
        .bind(userSub)
        .first<Record<string, unknown>>();
      return toApiKeyRecord(row);
    } catch (error) {
      console.error('[signal] d1 api key read failed, falling back', error);
    }
  }

  const pool = await getPool();
  if (pool) {
    try {
      const { rows } = await pool.query<Record<string, unknown>>(
        `select id, user_sub, prefix, created_at, revoked_at, day, day_count, last_used_at
         from api_keys where user_sub = $1 and revoked_at is null
         order by created_at desc limit 1`,
        [userSub],
      );
      return toApiKeyRecord(rows[0]);
    } catch (error) {
      console.error('[signal] api key query failed, falling back to memory', error);
    } finally {
      await closePool(pool);
    }
  }

  const memory = API_KEYS.filter((key) => key.userSub === userSub && key.revokedAt == null).sort(
    (a, b) => b.createdAt - a.createdAt,
  )[0];
  return memory
    ? {
        id: memory.id,
        userSub: memory.userSub,
        prefix: memory.prefix,
        createdAt: memory.createdAt,
        revokedAt: memory.revokedAt,
        day: memory.day,
        dayCount: memory.dayCount,
        lastUsedAt: memory.lastUsedAt,
      }
    : null;
}

export async function getApiKeyByHash(keyHash: string): Promise<ApiKeyRecord | null> {
  const d1 = await getD1();
  if (d1) {
    try {
      await ensureD1Schema(d1);
      const row = await d1
        .prepare(
          `select id, user_sub, prefix, created_at, revoked_at, day, day_count, last_used_at
           from api_keys where key_hash = ? limit 1`,
        )
        .bind(keyHash)
        .first<Record<string, unknown>>();
      return toApiKeyRecord(row);
    } catch (error) {
      console.error('[signal] d1 api key lookup failed, falling back', error);
    }
  }

  const pool = await getPool();
  if (pool) {
    try {
      const { rows } = await pool.query<Record<string, unknown>>(
        `select id, user_sub, prefix, created_at, revoked_at, day, day_count, last_used_at
         from api_keys where key_hash = $1 limit 1`,
        [keyHash],
      );
      return toApiKeyRecord(rows[0]);
    } catch (error) {
      console.error('[signal] api key lookup failed, falling back to memory', error);
    } finally {
      await closePool(pool);
    }
  }

  const memory = API_KEYS.find((key) => key.keyHash === keyHash);
  return memory
    ? {
        id: memory.id,
        userSub: memory.userSub,
        prefix: memory.prefix,
        createdAt: memory.createdAt,
        revokedAt: memory.revokedAt,
        day: memory.day,
        dayCount: memory.dayCount,
        lastUsedAt: memory.lastUsedAt,
      }
    : null;
}

export async function revokeApiKeys(userSub: string): Promise<boolean> {
  const now = Date.now();
  const d1 = await getD1();
  if (d1) {
    try {
      await ensureD1Schema(d1);
      await d1
        .prepare('update api_keys set revoked_at = ? where user_sub = ? and revoked_at is null')
        .bind(now, userSub)
        .run();
      return true;
    } catch (error) {
      console.error('[signal] d1 api key revoke failed, falling back', error);
    }
  }

  const pool = await getPool();
  if (pool) {
    try {
      await pool.query(
        'update api_keys set revoked_at = $1 where user_sub = $2 and revoked_at is null',
        [now, userSub],
      );
      return true;
    } catch (error) {
      console.error('[signal] api key revoke failed, falling back to memory', error);
    } finally {
      await closePool(pool);
    }
  }

  let changed = false;
  for (const key of API_KEYS) {
    if (key.userSub === userSub && key.revokedAt == null) {
      key.revokedAt = now;
      changed = true;
    }
  }
  return changed;
}

/** Counts one API request for today and returns the new daily count. */
export async function incrementApiUsage(id: string, day: string): Promise<number> {
  const now = Date.now();
  const d1 = await getD1();
  if (d1) {
    try {
      await ensureD1Schema(d1);
      const row = await d1
        .prepare(
          `update api_keys
           set day_count = case when day = ? then day_count + 1 else 1 end,
               day = ?,
               last_used_at = ?
           where id = ?
           returning day_count`,
        )
        .bind(day, day, now, id)
        .first<{ day_count: number }>();
      return Number(row?.day_count ?? 1);
    } catch (error) {
      console.error('[signal] d1 api usage write failed, falling back', error);
    }
  }

  const pool = await getPool();
  if (pool) {
    try {
      const { rows } = await pool.query<{ day_count: number }>(
        `update api_keys
         set day_count = case when day = $2 then day_count + 1 else 1 end,
             day = $2,
             last_used_at = $3
         where id = $1
         returning day_count`,
        [id, day, now],
      );
      return Number(rows[0]?.day_count ?? 1);
    } catch (error) {
      console.error('[signal] api usage write failed, falling back to memory', error);
    } finally {
      await closePool(pool);
    }
  }

  const key = API_KEYS.find((item) => item.id === id);
  if (!key) return 1;
  key.dayCount = key.day === day ? key.dayCount + 1 : 1;
  key.day = day;
  key.lastUsedAt = now;
  return key.dayCount;
}
