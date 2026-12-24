import { Pool } from 'pg';
import { computeQuality, roundTo } from './quality';
import {
  normalizeKind,
  type ApiKeyRecord,
  type MeasurementKind,
  type MeasurementRow,
  type RecentTest,
  type SaveInput,
  type Snapshot,
  type SnapshotPoint,
  type SnapshotStats,
  type SubscriptionRecord,
  type TestResult,
  type WifiSpot,
  type WifiSpotInput,
} from './types';

/** Optional time window (ms since epoch) for a trip view or export. */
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
    radius_km real
  );
  alter table measurements add column if not exists radius_km real;
  alter table measurements add column if not exists kind text;
  alter table measurements add column if not exists note text;
  create index if not exists measurements_created_at_idx on measurements (created_at desc);
  create index if not exists measurements_geo_idx on measurements (lat, lng);
  create table if not exists wifi_spots (
    id bigserial primary key,
    created_at timestamptz not null default now(),
    name text not null,
    password text,
    place text,
    lat double precision not null,
    lng double precision not null
  );
  alter table wifi_spots add column if not exists owner_sub text;
  alter table wifi_spots add column if not exists owner_name text;
  alter table wifi_spots add column if not exists deleted_at timestamptz;
  alter table wifi_spots add column if not exists note text;
  create index if not exists wifi_spots_created_at_idx on wifi_spots (created_at desc);
  create table if not exists wifi_reports (
    spot_id bigint not null,
    reporter_sub text not null,
    created_at timestamptz not null default now(),
    primary key (spot_id, reporter_sub)
  );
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
const REPORT_HIDE_AT = 3;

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
  return {
    text: `
  select round(lat::numeric, ${decimals})::float8 as lat,
         round(lng::numeric, ${decimals})::float8 as lng,
         coalesce(round((avg(quality) filter (where ${wifi}))::numeric)::int, 0) as q,
         coalesce(round((avg(download_mbps) filter (where ${wifi}))::numeric, 1)::float8, 0) as d,
         coalesce(round((avg(latency_ms) filter (where ${wifi}))::numeric, 1)::float8, 0) as l,
         count(*)::int as n,
         (max(extract(epoch from created_at)) * 1000)::float8 as ts,
         round(avg(coalesce(radius_km, 1))::numeric, 2)::float8 as r,
         count(*) filter (where ${wifi})::int as wt,
         count(*) filter (where kind = 'nosignal')::int as nn
  from measurements
  where lat is not null and lng is not null${r.clause}
  group by 1, 2
  order by n desc
  limit ${MAX_POINTS}
`,
    values: r.values,
  };
}

function d1PointsSql(decimals: 2 | 1, range?: Range): { text: string; values: number[] } {
  const r = d1Range(range);
  const wifiCase =
    "case when coalesce(kind, 'test') = 'test' and coalesce(connection, '') not in ('mobile', 'none') then 1 else 0 end";
  return {
    text: `
  select round(lat, ${decimals}) as lat, round(lng, ${decimals}) as lng,
         coalesce(cast(round(avg(case when ${wifiCase} = 1 then quality end)) as integer), 0) as q,
         coalesce(round(avg(case when ${wifiCase} = 1 then download_mbps end), 1), 0) as d,
         coalesce(round(avg(case when ${wifiCase} = 1 then latency_ms end), 1), 0) as l,
         count(*) as n,
         max(created_at) as ts,
         round(avg(coalesce(radius_km, 1)), 2) as r,
         sum(${wifiCase}) as wt,
         sum(case when kind = 'nosignal' then 1 else 0 end) as nn
  from measurements
  where lat is not null and lng is not null${r.clause}
  group by 1, 2
  order by n desc
  limit ${MAX_POINTS}`,
    values: r.values,
  };
}

function statsSql(range?: Range): { text: string; values: number[] } {
  const r = pgRange(range);
  const wifi = "coalesce(kind, 'test') = 'test' and coalesce(connection, '') not in ('mobile', 'none')";
  return {
    text: `
  select count(*)::int as tests,
         coalesce(round((avg(case when ${wifi} then download_mbps end))::numeric, 1)::float8, 0) as avg_download,
         coalesce(round((avg(case when ${wifi} then latency_ms end))::numeric, 1)::float8, 0) as avg_latency,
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
  await db
    .prepare(
      `create table if not exists wifi_spots (
        id integer primary key autoincrement,
        created_at integer not null,
        name text not null,
        password text,
        place text,
        note text,
        lat real not null,
        lng real not null
      )`,
    )
    .run();
  for (const sql of [
        'alter table measurements add column radius_km real',
    'alter table measurements add column kind text',
    'alter table measurements add column note text',
    'alter table wifi_spots add column owner_sub text',
    'alter table wifi_spots add column owner_name text',
    'alter table wifi_spots add column deleted_at integer',
    'alter table wifi_spots add column note text',
  ]) {
    try {
      await db.prepare(sql).run();
    } catch {
      // Column already exists.
    }
  }
  await db
    .prepare('create index if not exists wifi_spots_created_at_idx on wifi_spots (created_at desc)')
    .run();
  await db
    .prepare(
      `create table if not exists wifi_reports (
        spot_id integer not null,
        reporter_sub text not null,
        created_at integer not null,
        primary key (spot_id, reporter_sub)
      )`,
    )
    .run();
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
  await ensureD1Schema(db);

  const started = Date.now();
  const coarseMode = started < coarseUntil;
  const r = d1Range(range);
  const wifiCase =
    "case when coalesce(kind, 'test') = 'test' and coalesce(connection, '') not in ('mobile', 'none') then 1 else 0 end";
  const pointQuery = d1PointsSql(coarseMode ? 1 : 2, range);
  const [pointsResult, statsResult, qualitiesResult, recentResult] = await Promise.all([
    d1Stmt(db, pointQuery.text, pointQuery.values).all<Record<string, unknown>>(),
    d1Stmt(
      db,
      `select count(*) as tests,
              coalesce(round(avg(case when ${wifiCase} = 1 then download_mbps end), 1), 0) as avg_download,
              coalesce(round(avg(case when ${wifiCase} = 1 then latency_ms end), 1), 0) as avg_latency
       from measurements
       where lat is not null and lng is not null${r.clause}`,
      r.values,
    ).all<Record<string, unknown>>(),
    d1Stmt(
      db,
      `select quality as q from measurements
       where lat is not null and lng is not null${r.clause} and ${wifiCase} = 1`,
      r.values,
    ).all<{ q: number }>(),
    d1Stmt(
      db,
      `select cast(id as text) as id, created_at as ts, quality as q,
              round(download_mbps, 1) as d, round(latency_ms, 1) as l,
              (lat is not null) as mapped, coalesce(kind, 'test') as kind
       from measurements
       where true${r.clause}
       order by created_at desc
       limit 12`,
      r.values,
    ).all<Record<string, unknown>>(),
  ]);
  const elapsed = Date.now() - started;

  const statRow = statsResult.results[0];
  const tests = Number(statRow?.tests ?? 0);
  const qualities = qualitiesResult.results.map((row) => Number(row.q)).sort((a, b) => a - b);
  let points = pointsResult.results.map(toPoint);

  const dense = tests > DENSE_ROWS || elapsed > SLOW_MS;
  if (!coarseMode && (dense || points.length >= MAX_POINTS)) {
    // The fine grid is dense or slow. Average into wider cells for now and
    // keep every raw row. Retry the fine grid after a short hold.
    const coarseQuery = d1PointsSql(1, range);
    const coarse = await d1Stmt(db, coarseQuery.text, coarseQuery.values).all<
      Record<string, unknown>
    >();
    points = coarse.results.map(toPoint);
    coarseUntil = Date.now() + COARSE_HOLD_MS;
  } else if (coarseMode && dense) {
    coarseUntil = Date.now() + COARSE_HOLD_MS;
  }

  return {
    points,
    recent: recentResult.results.map(toRecent),
    stats: {
      tests,
      avgDownload: Number(statRow?.avg_download ?? 0),
      avgLatency: Number(statRow?.avg_latency ?? 0),
      medianQuality: median(qualities),
    },
    storage: 'd1',
  };
}

/* ------------------------------------------------------------------ */
/* In-memory store — real results for this process only, no demo data. */
/* ------------------------------------------------------------------ */

const MEMORY: Row[] = [];
let memoryId = 1;

type MemorySpot = {
  id: string;
  ts: number;
  name: string;
  password: string | null;
  place: string | null;
  note: string | null;
  lat: number;
  lng: number;
  ownerSub: string | null;
  ownerName: string | null;
  deletedAt: number | null;
  reporters: Set<string>;
};

const WIFI_MEMORY: MemorySpot[] = [];
let wifiMemoryId = 1;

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

  const d1 = await getD1();
  if (d1) {
    try {
      await ensureD1Schema(d1);
      const row = await d1
        .prepare(
          `insert into measurements (created_at, lat, lng, download_mbps, latency_ms, jitter_ms, quality, connection, radius_km, kind, note)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          kind,
          note,
        )
        .first<{ id: number | string }>();
      return {
        id: String(row?.id ?? ts),
        ts,
        downloadMbps,
        latencyMs,
        jitterMs,
        quality,
        lat,
        lng,
        k: kind,
      };
    } catch (error) {
      console.error('[signal] d1 write failed, falling back', error);
    }
  }

  const pool = await getPool();
  if (pool) {
    try {
      const { rows } = await pool.query<{ id: string; ts: number }>(
        `insert into measurements (created_at, lat, lng, download_mbps, latency_ms, jitter_ms, quality, connection, radius_km, kind, note)
         values (to_timestamp($1 / 1000.0), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         returning id::text as id, (extract(epoch from created_at) * 1000)::float8 as ts`,
        [ts, lat, lng, downloadMbps, latencyMs, jitterMs, quality, connection, radiusKm, kind, note],
      );
      return {
        id: rows[0].id,
        ts: Number(rows[0].ts),
        downloadMbps,
        latencyMs,
        jitterMs,
        quality,
        lat,
        lng,
        k: kind,
      };
    } finally {
      await closePool(pool);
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
    kind,
    note,
  });
  if (MEMORY.length > 5000) MEMORY.splice(0, MEMORY.length - 5000);

  return { id, ts, downloadMbps, latencyMs, jitterMs, quality, lat, lng, k: kind };
}

/* ------------------------------------------------------------------ */
/* Free Wi-Fi spots                                                    */
/* ------------------------------------------------------------------ */

function normalizeSpotText(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().slice(0, max);
  return trimmed.length > 0 ? trimmed : null;
}

function toWifiSpot(
  row: Record<string, unknown>,
  viewerSub: string | null | undefined,
): WifiSpot {
  const ownerSub = row.owner_sub == null ? null : String(row.owner_sub);
  return {
    id: String(row.id),
    ts: Number(row.ts),
    name: String(row.name ?? ''),
    password: row.password == null ? null : String(row.password),
    place: row.place == null ? null : String(row.place),
    note: row.note == null ? null : String(row.note),
    lat: Number(row.lat),
    lng: Number(row.lng),
    by: row.owner_name == null ? null : String(row.owner_name),
    reports: Number(row.reports ?? 0),
    reported: Boolean(row.reported),
    mine: ownerSub != null && viewerSub != null && ownerSub === viewerSub,
  };
}

export async function getWifiSpots(viewerSub?: string | null): Promise<WifiSpot[]> {
  const viewer = viewerSub ?? '';

  const d1 = await getD1();
  if (d1) {
    try {
      await ensureD1Schema(d1);
      const result = await d1
        .prepare(
          `select s.id as id, s.created_at as ts, s.name, s.password, s.place, s.note,
                  round(s.lat, 4) as lat, round(s.lng, 4) as lng,
                  s.owner_sub as owner_sub, s.owner_name as owner_name,
                  (select count(*) from wifi_reports r where r.spot_id = s.id) as reports,
                  exists(select 1 from wifi_reports r2 where r2.spot_id = s.id and r2.reporter_sub = ?) as reported
           from wifi_spots s
           where s.deleted_at is null
             and (select count(*) from wifi_reports r where r.spot_id = s.id) < ?
           order by s.created_at desc
           limit 2000`,
        )
        .bind(viewer, REPORT_HIDE_AT)
        .all<Record<string, unknown>>();
      return result.results.map((row) => toWifiSpot(row, viewerSub));
    } catch (error) {
      console.error('[signal] d1 wifi read failed, falling back', error);
    }
  }

  const pool = await getPool();
  if (pool) {
    try {
      const { rows } = await pool.query<Record<string, unknown>>(
        `select s.id::text as id, (extract(epoch from s.created_at) * 1000)::float8 as ts,
                s.name, s.password, s.place, s.note, round(s.lat::numeric, 4)::float8 as lat,
                round(s.lng::numeric, 4)::float8 as lng,
                s.owner_sub as owner_sub, s.owner_name as owner_name,
                (select count(*) from wifi_reports r where r.spot_id = s.id)::int as reports,
                exists(select 1 from wifi_reports r2 where r2.spot_id = s.id and r2.reporter_sub = $1) as reported
         from wifi_spots s
         where s.deleted_at is null
           and (select count(*) from wifi_reports r where r.spot_id = s.id) < $2
         order by s.created_at desc
         limit 2000`,
        [viewer, REPORT_HIDE_AT],
      );
      return rows.map((row) => toWifiSpot(row, viewerSub));
    } catch (error) {
      console.error('[signal] wifi query failed, falling back to memory', error);
    } finally {
      await closePool(pool);
    }
  }

  return WIFI_MEMORY.filter(
    (spot) => spot.deletedAt == null && spot.reporters.size < REPORT_HIDE_AT,
  )
    .sort((a, b) => b.ts - a.ts)
    .map((spot) => ({
      id: spot.id,
      ts: spot.ts,
      name: spot.name,
      password: spot.password,
      place: spot.place,
      note: spot.note,
      lat: spot.lat,
      lng: spot.lng,
      by: spot.ownerName,
      reports: spot.reporters.size,
      reported: viewerSub != null && spot.reporters.has(viewerSub),
      mine: viewerSub != null && spot.ownerSub === viewerSub,
    }));
}

export async function saveWifiSpot(
  input: WifiSpotInput,
  owner: { sub: string; name: string },
): Promise<WifiSpot> {
  const name = normalizeSpotText(input.name, 60) ?? '';
  if (!name) throw new Error('Wi-Fi name is required');
  const password = normalizeSpotText(input.password, 100);
  const place = normalizeSpotText(input.place, 80);
  const note = normalizeSpotText(input.note, 140);
  const lat = roundTo(input.lat, 4);
  const lng = roundTo(input.lng, 4);
  const ts = clampTimestamp(input.at);

  const d1 = await getD1();
  if (d1) {
    try {
      await ensureD1Schema(d1);
      const row = await d1
        .prepare(
          `insert into wifi_spots (created_at, name, password, place, note, lat, lng, owner_sub, owner_name)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?)
           returning id`,
        )
        .bind(ts, name, password, place, note, lat, lng, owner.sub, owner.name)
        .first<{ id: number | string }>();
      return {
        id: String(row?.id ?? ts),
        ts,
        name,
        password,
        place,
        note,
        lat,
        lng,
        by: owner.name,
        reports: 0,
        reported: false,
        mine: true,
      };
    } catch (error) {
      console.error('[signal] d1 wifi write failed, falling back', error);
    }
  }

  const pool = await getPool();
  if (pool) {
    try {
      const { rows } = await pool.query<{ id: string; ts: number }>(
        `insert into wifi_spots (created_at, name, password, place, note, lat, lng, owner_sub, owner_name)
         values (to_timestamp($1 / 1000.0), $2, $3, $4, $5, $6, $7, $8, $9)
         returning id::text as id, (extract(epoch from created_at) * 1000)::float8 as ts`,
        [ts, name, password, place, note, lat, lng, owner.sub, owner.name],
      );
      return {
        id: rows[0].id,
        ts: Number(rows[0].ts),
        name,
        password,
        place,
        note,
        lat,
        lng,
        by: owner.name,
        reports: 0,
        reported: false,
        mine: true,
      };
    } finally {
      await closePool(pool);
    }
  }

  const spot: MemorySpot = {
    id: String(wifiMemoryId++),
    ts,
    name,
    password,
    place,
    note,
    lat,
    lng,
    ownerSub: owner.sub,
    ownerName: owner.name,
    deletedAt: null,
    reporters: new Set(),
  };
  WIFI_MEMORY.push(spot);
  if (WIFI_MEMORY.length > 2000) WIFI_MEMORY.splice(0, WIFI_MEMORY.length - 2000);
  return {
    id: spot.id,
    ts: spot.ts,
    name: spot.name,
    password: spot.password,
    place: spot.place,
    note: spot.note,
    lat: spot.lat,
    lng: spot.lng,
    by: spot.ownerName,
    reports: 0,
    reported: false,
    mine: true,
  };
}

/** Soft-removes a spot. Only the person who added it can remove it. */
export async function deleteWifiSpot(id: string, ownerSub: string): Promise<boolean> {
  if (!/^\d+$/.test(id)) return false;

  const d1 = await getD1();
  if (d1) {
    try {
      await ensureD1Schema(d1);
      const row = await d1
        .prepare(
          `update wifi_spots set deleted_at = ?
           where id = ? and owner_sub = ? and deleted_at is null
           returning id`,
        )
        .bind(Date.now(), Number(id), ownerSub)
        .first<{ id: number }>();
      return row != null;
    } catch (error) {
      console.error('[signal] d1 wifi remove failed, falling back', error);
    }
  }

  const pool = await getPool();
  if (pool) {
    try {
      const { rowCount } = await pool.query(
        `update wifi_spots set deleted_at = now()
         where id = $1::bigint and owner_sub = $2 and deleted_at is null`,
        [id, ownerSub],
      );
      return (rowCount ?? 0) > 0;
    } catch (error) {
      console.error('[signal] wifi remove failed, falling back to memory', error);
    } finally {
      await closePool(pool);
    }
  }

  const spot = WIFI_MEMORY.find(
    (item) => item.id === id && item.ownerSub === ownerSub && item.deletedAt == null,
  );
  if (!spot) return false;
  spot.deletedAt = Date.now();
  return true;
}

/**
 * Adds one report from a signed-in person. A spot with enough reports is
 * hidden from the list but its row is kept.
 */
export async function reportWifiSpot(
  id: string,
  reporterSub: string,
): Promise<{ reports: number; hidden: boolean } | null> {
  if (!/^\d+$/.test(id)) return null;

  const d1 = await getD1();
  if (d1) {
    try {
      await ensureD1Schema(d1);
      const spot = await d1
        .prepare('select id from wifi_spots where id = ? and deleted_at is null')
        .bind(Number(id))
        .first<{ id: number }>();
      if (!spot) return null;
      await d1
        .prepare(
          'insert or ignore into wifi_reports (spot_id, reporter_sub, created_at) values (?, ?, ?)',
        )
        .bind(Number(id), reporterSub, Date.now())
        .run();
      const count = await d1
        .prepare('select count(*) as reports from wifi_reports where spot_id = ?')
        .bind(Number(id))
        .first<{ reports: number }>();
      const reports = Number(count?.reports ?? 0);
      return { reports, hidden: reports >= REPORT_HIDE_AT };
    } catch (error) {
      console.error('[signal] d1 wifi report failed, falling back', error);
    }
  }

  const pool = await getPool();
  if (pool) {
    try {
      const spot = await pool.query(
        'select id from wifi_spots where id = $1::bigint and deleted_at is null',
        [id],
      );
      if (spot.rows.length === 0) return null;
      await pool.query(
        `insert into wifi_reports (spot_id, reporter_sub)
         values ($1::bigint, $2)
         on conflict do nothing`,
        [id, reporterSub],
      );
      const count = await pool.query<{ reports: number }>(
        'select count(*)::int as reports from wifi_reports where spot_id = $1::bigint',
        [id],
      );
      const reports = Number(count.rows[0]?.reports ?? 0);
      return { reports, hidden: reports >= REPORT_HIDE_AT };
    } catch (error) {
      console.error('[signal] wifi report failed, falling back to memory', error);
    } finally {
      await closePool(pool);
    }
  }

  const spot = WIFI_MEMORY.find((item) => item.id === id && item.deletedAt == null);
  if (!spot) return null;
  spot.reporters.add(reporterSub);
  return { reports: spot.reporters.size, hidden: spot.reporters.size >= REPORT_HIDE_AT };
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

function memorySnapshot(range?: Range): Snapshot {
  const rows = MEMORY.filter((row) => inRange(row.ts, range));

  const cells = new Map<string, Cell>();

  for (const row of rows) {
    if (row.lat == null || row.lng == null) continue;

    const lat = roundTo(row.lat, 2);
    const lng = roundTo(row.lng, 2);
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
    const wifiTest = kind === 'test' && row.connection !== 'mobile' && row.connection !== 'none';
    if (wifiTest) {
      cell.qSum += row.quality;
      cell.dSum += row.downloadMbps;
      cell.lSum += row.latencyMs;
      cell.wt += 1;
    }
    if (kind === 'nosignal') cell.nn += 1;
    cell.rSum += row.radiusKm ?? 1;
    cell.n += 1;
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
    .sort((a, b) => b.n - a.n);

  const mappedRows = rows.filter((row) => row.lat != null && row.lng != null);
  const wifiRows = mappedRows.filter((row) =>
    isWifiTest(row.kind, row.connection),
  );

  const stats: SnapshotStats = {
    tests: mappedRows.length,
    avgDownload: average(wifiRows.map((row) => row.downloadMbps)),
    avgLatency: average(wifiRows.map((row) => row.latencyMs)),
    medianQuality: median(wifiRows.map((row) => row.quality).sort((a, b) => a - b)),
  };

  return {
    points,
    recent,
    stats,
    storage: 'memory',
  };
}

/** Raw rows for the trip export (CSV, GeoJSON, GPX). */
export async function getMeasurements(range?: Range): Promise<MeasurementRow[]> {
  const d1 = await getD1();
  if (d1) {
    try {
      await ensureD1Schema(d1);
      const r = d1Range(range);
      const result = await d1Stmt(
        d1,
        `select created_at as ts, lat, lng, download_mbps, latency_ms, jitter_ms, quality,
                kind, connection, note
         from measurements
         where true${r.clause}
         order by created_at asc
         limit 20000`,
        r.values,
      ).all<Record<string, unknown>>();
      return result.results.map((row) => ({
        ts: Number(row.ts),
        lat: row.lat == null ? null : Number(row.lat),
        lng: row.lng == null ? null : Number(row.lng),
        downloadMbps: Number(row.download_mbps),
        latencyMs: Number(row.latency_ms),
        jitterMs: Number(row.jitter_ms),
        quality: Number(row.quality),
        kind: normalizeKind(row.kind),
        connection: row.connection == null ? null : String(row.connection),
        note: row.note == null ? null : String(row.note),
      }));
    } catch (error) {
      console.error('[signal] d1 export read failed, falling back', error);
    }
  }

  const pool = await getPool();
  if (pool) {
    try {
      const r = pgRange(range);
      const { rows } = await pool.query<Record<string, unknown>>(
        `select (extract(epoch from created_at) * 1000)::float8 as ts, lat, lng,
                download_mbps, latency_ms, jitter_ms, quality, coalesce(kind, 'test') as kind,
                connection, note
         from measurements
         where true${r.clause}
         order by created_at asc
         limit 20000`,
        r.values,
      );
      return rows.map((row) => ({
        ts: Number(row.ts),
        lat: row.lat == null ? null : Number(row.lat),
        lng: row.lng == null ? null : Number(row.lng),
        downloadMbps: Number(row.download_mbps),
        latencyMs: Number(row.latency_ms),
        jitterMs: Number(row.jitter_ms),
        quality: Number(row.quality),
        kind: normalizeKind(row.kind),
        connection: row.connection == null ? null : String(row.connection),
        note: row.note == null ? null : String(row.note),
      }));
    } catch (error) {
      console.error('[signal] export query failed, falling back to memory', error);
    } finally {
      await closePool(pool);
    }
  }

  return MEMORY.filter((row) => inRange(row.ts, range)).map((row) => ({
    ts: row.ts,
    lat: row.lat,
    lng: row.lng,
    downloadMbps: row.downloadMbps,
    latencyMs: row.latencyMs,
    jitterMs: row.jitterMs,
    quality: row.quality,
    kind: normalizeKind(row.kind),
    connection: row.connection,
    note: row.note,
  }));
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  const sum = values.reduce((acc, value) => acc + value, 0);
  return roundTo(sum / values.length, 1);
}

function median(sortedValues: number[]): number {
  if (sortedValues.length === 0) return 0;
  const middle = Math.floor(sortedValues.length / 2);
  const value =
    sortedValues.length % 2 === 0
      ? (sortedValues[middle - 1] + sortedValues[middle]) / 2
      : sortedValues[middle];
  return Math.round(value);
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
