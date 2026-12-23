import { Pool } from 'pg';
import { computeQuality, roundTo } from './quality';
import type {
  RecentTest,
  SaveInput,
  Snapshot,
  SnapshotPoint,
  SnapshotStats,
  TestResult,
  TimeBucket,
  WifiSpot,
  WifiSpotInput,
} from './types';
import { BUCKET_HOURS, TIME_STARTS } from './types';

const RANGE_DAYS = 7;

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
  create index if not exists wifi_spots_created_at_idx on wifi_spots (created_at desc);
`;

/**
 * Local time at the measurement location, approximated from longitude:
 * UTC hour + longitude / 15. No timezone database, service or API key.
 * Only rows with a longitude can be placed in a time-of-day window.
 */
const BUCKET_SQL = `(floor(mod(extract(hour from created_at at time zone 'UTC')::numeric + lng::numeric / 15 + 24, 24) / ${BUCKET_HOURS}) * ${BUCKET_HOURS})::int`;

const BUCKET_SUMMARY_SQL = `
  select ${BUCKET_SQL} as bucket, count(*)::int as n
  from measurements
  where created_at > now() - ($1::int * interval '1 day')
    and lat is not null and lng is not null
  group by 1
`;

const POINTS_SQL = `
  select round(lat::numeric, 2)::float8 as lat,
         round(lng::numeric, 2)::float8 as lng,
         round(avg(quality))::int as q,
         round(avg(download_mbps)::numeric, 1)::float8 as d,
         round(avg(latency_ms)::numeric, 1)::float8 as l,
         count(*)::int as n,
         (max(extract(epoch from created_at)) * 1000)::float8 as ts,
         round(avg(coalesce(radius_km, 1))::numeric, 2)::float8 as r
  from measurements
  where created_at > now() - ($1::int * interval '1 day')
    and lat is not null and lng is not null
    and ${BUCKET_SQL} = $2
  group by 1, 2
  order by n desc
  limit 4000
`;

const STATS_SQL = `
  select count(*)::int as tests,
         coalesce(round(avg(download_mbps)::numeric, 1), 0)::float8 as avg_download,
         coalesce(round(avg(latency_ms)::numeric, 1), 0)::float8 as avg_latency,
         coalesce(round((percentile_cont(0.5) within group (order by quality))::numeric), 0)::int as median_quality
  from measurements
  where created_at > now() - ($1::int * interval '1 day')
    and lat is not null and lng is not null
    and ${BUCKET_SQL} = $2
`;

const RECENT_SQL = `
  select id::text as id,
         (extract(epoch from created_at) * 1000)::float8 as ts,
         quality as q,
         round(download_mbps::numeric, 1)::float8 as d,
         round(latency_ms::numeric, 1)::float8 as l,
         (lat is not null) as mapped
  from measurements
  where created_at > now() - ($1::int * interval '1 day')
  order by created_at desc
  limit 12
`;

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
        radius_km real
      )`,
    )
    .run();
  try {
    await db.prepare('alter table measurements add column radius_km real').run();
  } catch {
    // Column already exists.
  }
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
        lat real not null,
        lng real not null
      )`,
    )
    .run();
  await db
    .prepare('create index if not exists wifi_spots_created_at_idx on wifi_spots (created_at desc)')
    .run();
  d1SchemaReady = true;
}

/** Local solar hour from the unix-ms timestamp and longitude, in 4-hour buckets. */
const D1_BUCKET_SQL = `cast(((cast(strftime('%H', created_at / 1000, 'unixepoch') as integer) + lng / 15.0 + 24) % 24) / 4 as integer) * 4`;

async function d1Snapshot(db: D1DatabaseLike, requestedStart: number): Promise<Snapshot> {
  await ensureD1Schema(db);
  const start = normalizeStart(requestedStart);
  const cutoff = Date.now() - RANGE_DAYS * 86_400_000;

  const summary = await db
    .prepare(
      `select ${D1_BUCKET_SQL} as bucket, count(*) as n
       from measurements
       where created_at > ? and lat is not null and lng is not null
       group by 1`,
    )
    .bind(cutoff)
    .all<{ bucket: number; n: number }>();

  const counts = new Map<number, number>();
  for (const row of summary.results) counts.set(Number(row.bucket), Number(row.n));

  const usedStart = chooseBucket(start, counts);
  const buckets: TimeBucket[] = TIME_STARTS.map((bucketStart) => ({
    start: bucketStart,
    tests: counts.get(bucketStart) ?? 0,
  }));

  const recentPromise = db
    .prepare(
      `select cast(id as text) as id, created_at as ts, quality as q,
              round(download_mbps, 1) as d, round(latency_ms, 1) as l,
              (lat is not null) as mapped
       from measurements
       where created_at > ?
       order by created_at desc
       limit 12`,
    )
    .bind(cutoff)
    .all<Record<string, unknown>>();

  if (usedStart === null) {
    const recent = await recentPromise;
    return {
      requestedStart: start,
      usedStart: null,
      filledFrom: null,
      buckets,
      points: [],
      recent: recent.results.map(toRecent),
      stats: emptyStats(),
      storage: 'd1',
    };
  }

  const [pointsResult, statsResult, qualitiesResult, recentResult] = await Promise.all([
    db
      .prepare(
        `select round(lat, 2) as lat, round(lng, 2) as lng,
                cast(round(avg(quality)) as integer) as q,
                round(avg(download_mbps), 1) as d,
                round(avg(latency_ms), 1) as l,
                count(*) as n,
                max(created_at) as ts,
                round(avg(coalesce(radius_km, 1)), 2) as r
         from measurements
         where created_at > ? and lat is not null and lng is not null
           and ${D1_BUCKET_SQL} = ?
         group by 1, 2
         order by n desc
         limit 4000`,
      )
      .bind(cutoff, usedStart)
      .all<Record<string, unknown>>(),
    db
      .prepare(
        `select count(*) as tests,
                coalesce(round(avg(download_mbps), 1), 0) as avg_download,
                coalesce(round(avg(latency_ms), 1), 0) as avg_latency
         from measurements
         where created_at > ? and lat is not null and lng is not null
           and ${D1_BUCKET_SQL} = ?`,
      )
      .bind(cutoff, usedStart)
      .all<Record<string, unknown>>(),
    db
      .prepare(
        `select quality as q
         from measurements
         where created_at > ? and lat is not null and lng is not null
           and ${D1_BUCKET_SQL} = ?`,
      )
      .bind(cutoff, usedStart)
      .all<{ q: number }>(),
    recentPromise,
  ]);

  const statRow = statsResult.results[0];
  const qualities = qualitiesResult.results.map((row) => Number(row.q)).sort((a, b) => a - b);

  return {
    requestedStart: start,
    usedStart,
    filledFrom: usedStart === start ? null : usedStart,
    buckets,
    points: pointsResult.results.map(toPoint),
    recent: recentResult.results.map(toRecent),
    stats: {
      tests: Number(statRow?.tests ?? 0),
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
const WIFI_MEMORY: WifiSpot[] = [];
let wifiMemoryId = 1;

/* ------------------------------------------------------------------ */
/* Writes                                                              */
/* ------------------------------------------------------------------ */

export async function saveMeasurement(input: SaveInput): Promise<TestResult> {
  const quality = computeQuality(input);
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
  const radiusKm =
    input.radiusKm != null && Number.isFinite(input.radiusKm)
      ? Math.min(10, Math.max(1, input.radiusKm))
      : null;

  const d1 = await getD1();
  if (d1) {
    try {
      await ensureD1Schema(d1);
      const ts = Date.now();
      const row = await d1
        .prepare(
          `insert into measurements (created_at, lat, lng, download_mbps, latency_ms, jitter_ms, quality, connection, radius_km)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?)
           returning id`,
        )
        .bind(ts, lat, lng, downloadMbps, latencyMs, jitterMs, quality, connection, radiusKm)
        .first<{ id: number | string }>();
      return { id: String(row?.id ?? ts), ts, downloadMbps, latencyMs, jitterMs, quality, lat, lng };
    } catch (error) {
      console.error('[signal] d1 write failed, falling back', error);
    }
  }

  const pool = await getPool();
  if (pool) {
    try {
      const { rows } = await pool.query<{ id: string; ts: number }>(
        `insert into measurements (lat, lng, download_mbps, latency_ms, jitter_ms, quality, connection, radius_km)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
         returning id::text as id, (extract(epoch from created_at) * 1000)::float8 as ts`,
        [lat, lng, downloadMbps, latencyMs, jitterMs, quality, connection, radiusKm],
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
      };
    } finally {
      await closePool(pool);
    }
  }

  const id = memoryId++;
  const ts = Date.now();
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
  });
  if (MEMORY.length > 5000) MEMORY.splice(0, MEMORY.length - 5000);

  return { id, ts, downloadMbps, latencyMs, jitterMs, quality, lat, lng };
}

/* ------------------------------------------------------------------ */
/* Free Wi-Fi spots                                                    */
/* ------------------------------------------------------------------ */

type WifiRow = {
  id: string | number;
  ts: number;
  name: string;
  password: string | null;
  place: string | null;
  lat: number;
  lng: number;
};

function normalizeSpotText(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().slice(0, max);
  return trimmed.length > 0 ? trimmed : null;
}

export async function getWifiSpots(): Promise<WifiSpot[]> {
  const d1 = await getD1();
  if (d1) {
    try {
      await ensureD1Schema(d1);
      const result = await d1
        .prepare(
          `select cast(id as text) as id, created_at as ts, name, password, place,
                  round(lat, 4) as lat, round(lng, 4) as lng
           from wifi_spots
           order by created_at desc
           limit 2000`,
        )
        .all<Record<string, unknown>>();
      return result.results.map(toWifiSpot);
    } catch (error) {
      console.error('[signal] d1 wifi read failed, falling back', error);
    }
  }

  const pool = await getPool();
  if (pool) {
    try {
      const { rows } = await pool.query<Record<string, unknown>>(
        `select id::text as id, (extract(epoch from created_at) * 1000)::float8 as ts,
                name, password, place, round(lat::numeric, 4)::float8 as lat,
                round(lng::numeric, 4)::float8 as lng
         from wifi_spots
         order by created_at desc
         limit 2000`,
      );
      return rows.map(toWifiSpot);
    } catch (error) {
      console.error('[signal] wifi query failed, falling back to memory', error);
    } finally {
      await closePool(pool);
    }
  }

  return [...WIFI_MEMORY].sort((a, b) => b.ts - a.ts);
}

export async function saveWifiSpot(input: WifiSpotInput): Promise<WifiSpot> {
  const name = normalizeSpotText(input.name, 60) ?? '';
  if (!name) throw new Error('Wi-Fi name is required');
  const password = normalizeSpotText(input.password, 100);
  const place = normalizeSpotText(input.place, 80);
  const lat = roundTo(input.lat, 4);
  const lng = roundTo(input.lng, 4);
  const ts = Date.now();

  const d1 = await getD1();
  if (d1) {
    try {
      await ensureD1Schema(d1);
      const row = await d1
        .prepare(
          `insert into wifi_spots (created_at, name, password, place, lat, lng)
           values (?, ?, ?, ?, ?, ?)
           returning id`,
        )
        .bind(ts, name, password, place, lat, lng)
        .first<{ id: number | string }>();
      return { id: String(row?.id ?? ts), ts, name, password, place, lat, lng };
    } catch (error) {
      console.error('[signal] d1 wifi write failed, falling back', error);
    }
  }

  const pool = await getPool();
  if (pool) {
    try {
      const { rows } = await pool.query<{ id: string; ts: number }>(
        `insert into wifi_spots (name, password, place, lat, lng)
         values ($1, $2, $3, $4, $5)
         returning id::text as id, (extract(epoch from created_at) * 1000)::float8 as ts`,
        [name, password, place, lat, lng],
      );
      return {
        id: rows[0].id,
        ts: Number(rows[0].ts),
        name,
        password,
        place,
        lat,
        lng,
      };
    } finally {
      await closePool(pool);
    }
  }

  const spot: WifiSpot = { id: String(wifiMemoryId++), ts, name, password, place, lat, lng };
  WIFI_MEMORY.push(spot);
  if (WIFI_MEMORY.length > 2000) WIFI_MEMORY.splice(0, WIFI_MEMORY.length - 2000);
  return spot;
}

function toWifiSpot(row: Record<string, unknown>): WifiSpot {
  return {
    id: String(row.id),
    ts: Number(row.ts),
    name: String(row.name ?? ''),
    password: row.password == null ? null : String(row.password),
    place: row.place == null ? null : String(row.place),
    lat: Number(row.lat),
    lng: Number(row.lng),
  };
}

/* ------------------------------------------------------------------ */
/* Reads                                                               */
/* ------------------------------------------------------------------ */

export async function getSnapshot(requestedStart: number): Promise<Snapshot> {
  const start = normalizeStart(requestedStart);

  const d1 = await getD1();
  if (d1) {
    try {
      return await d1Snapshot(d1, start);
    } catch (error) {
      console.error('[signal] d1 snapshot failed, falling back', error);
    }
  }

  const pool = await getPool();

  if (pool) {
    try {
      const summary = await pool.query<{ bucket: number; n: number }>(BUCKET_SUMMARY_SQL, [
        RANGE_DAYS,
      ]);

      const counts = new Map<number, number>();
      for (const row of summary.rows) counts.set(Number(row.bucket), Number(row.n));

      const usedStart = chooseBucket(start, counts);
      const buckets: TimeBucket[] = TIME_STARTS.map((bucketStart) => ({
        start: bucketStart,
        tests: counts.get(bucketStart) ?? 0,
      }));

      const recentPromise = pool.query(RECENT_SQL, [RANGE_DAYS]);

      if (usedStart === null) {
        const recent = await recentPromise;
        return {
          requestedStart: start,
          usedStart: null,
          filledFrom: null,
          buckets,
          points: [],
          recent: recent.rows.map(toRecent),
          stats: emptyStats(),
          storage: 'postgres',
        };
      }

      const [pointsResult, statsResult, recentResult] = await Promise.all([
        pool.query(POINTS_SQL, [RANGE_DAYS, usedStart]),
        pool.query(STATS_SQL, [RANGE_DAYS, usedStart]),
        recentPromise,
      ]);

      return {
        requestedStart: start,
        usedStart,
        filledFrom: usedStart === start ? null : usedStart,
        buckets,
        points: pointsResult.rows.map(toPoint),
        recent: recentResult.rows.map(toRecent),
        stats: toStats(statsResult.rows[0]),
        storage: 'postgres',
      };
    } catch (error) {
      console.error('[signal] snapshot query failed, falling back to memory', error);
    } finally {
      await closePool(pool);
    }
  }

  return memorySnapshot(start);
}

function toPoint(row: Record<string, unknown>): SnapshotPoint {
  return {
    lat: Number(row.lat),
    lng: Number(row.lng),
    q: Number(row.q),
    d: Number(row.d),
    l: Number(row.l),
    n: Number(row.n),
    ts: Number(row.ts),
    r: Number(row.r ?? 1),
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
  };
}

function memorySnapshot(requestedStart: number): Snapshot {
  const cutoff = Date.now() - RANGE_DAYS * 86_400_000;
  const rows = MEMORY.filter((row) => row.ts >= cutoff);

  const counts = new Map<number, number>();
  const cellsByBucket = new Map<number, Map<string, Cell>>();

  for (const row of rows) {
    if (row.lat == null || row.lng == null) continue;

    const bucket = bucketOf(row.ts, row.lng);
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);

    const lat = roundTo(row.lat, 2);
    const lng = roundTo(row.lng, 2);
    const key = `${lat},${lng}`;
    const cells = cellsByBucket.get(bucket) ?? new Map<string, Cell>();
    const cell = cells.get(key) ?? { lat, lng, qSum: 0, dSum: 0, lSum: 0, rSum: 0, n: 0, ts: 0 };

    cell.qSum += row.quality;
    cell.dSum += row.downloadMbps;
    cell.lSum += row.latencyMs;
    cell.rSum += row.radiusKm ?? 1;
    cell.n += 1;
    cell.ts = Math.max(cell.ts, row.ts);
    cells.set(key, cell);
    cellsByBucket.set(bucket, cells);
  }

  const usedStart = chooseBucket(requestedStart, counts);
  const buckets: TimeBucket[] = TIME_STARTS.map((start) => ({
    start,
    tests: counts.get(start) ?? 0,
  }));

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
    }));

  if (usedStart === null) {
    return {
      requestedStart: normalizeStart(requestedStart),
      usedStart: null,
      filledFrom: null,
      buckets,
      points: [],
      recent,
      stats: emptyStats(),
      storage: 'memory',
    };
  }

  const cells = cellsByBucket.get(usedStart) ?? new Map<string, Cell>();
  const points: SnapshotPoint[] = [...cells.values()]
    .map((cell) => ({
      lat: cell.lat,
      lng: cell.lng,
      q: Math.round(cell.qSum / cell.n),
      d: roundTo(cell.dSum / cell.n, 1),
      l: roundTo(cell.lSum / cell.n, 1),
      n: cell.n,
      ts: cell.ts,
      r: roundTo(cell.rSum / cell.n, 2),
    }))
    .sort((a, b) => b.n - a.n);

  const usedRows = rows.filter(
    (row) => row.lat != null && row.lng != null && bucketOf(row.ts, row.lng) === usedStart,
  );

  const stats: SnapshotStats = {
    tests: usedRows.length,
    avgDownload: average(usedRows.map((row) => row.downloadMbps)),
    avgLatency: average(usedRows.map((row) => row.latencyMs)),
    medianQuality: median(usedRows.map((row) => row.quality).sort((a, b) => a - b)),
  };

  return {
    requestedStart: normalizeStart(requestedStart),
    usedStart,
    filledFrom: usedStart === normalizeStart(requestedStart) ? null : usedStart,
    buckets,
    points,
    recent,
    stats,
    storage: 'memory',
  };
}

function normalizeStart(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const hour = Math.min(23, Math.max(0, Math.floor(value)));
  return Math.floor(hour / BUCKET_HOURS) * BUCKET_HOURS;
}

/** Local solar hour from the UTC timestamp and longitude, bucketed to 4 hours. */
function bucketOf(ts: number, lng: number): number {
  const utcHour = new Date(ts).getUTCHours();
  const local = (((utcHour + lng / 15) % 24) + 24) % 24;
  return Math.floor(local / BUCKET_HOURS) * BUCKET_HOURS;
}

/**
 * Returns the requested window when it has data, otherwise the nearest window
 * (previous before next) that does. Null when nothing in range has data.
 */
function chooseBucket(requested: number, counts: Map<number, number>): number | null {
  if ((counts.get(requested) ?? 0) > 0) return requested;

  for (let distance = 1; distance <= 3; distance++) {
    const before = (((requested - distance * BUCKET_HOURS) % 24) + 24) % 24;
    const after = (requested + distance * BUCKET_HOURS) % 24;
    if ((counts.get(before) ?? 0) > 0) return before;
    if ((counts.get(after) ?? 0) > 0) return after;
  }

  return null;
}

function emptyStats(): SnapshotStats {
  return { tests: 0, avgDownload: 0, avgLatency: 0, medianQuality: 0 };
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
