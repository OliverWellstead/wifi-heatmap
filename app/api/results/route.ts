import { createHash } from 'node:crypto';
import { getSnapshot, saveMeasurement } from '@/lib/store';
import { TIME_STARTS } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const RATE_LIMIT = 40;
const RATE_WINDOW_MS = 60_000;
const MAX_BODY_BYTES = 4096;

const buckets = new Map<string, { count: number; reset: number }>();

function allow(key: string): boolean {
  const now = Date.now();
  const bucket = buckets.get(key);

  if (!bucket || bucket.reset < now) {
    buckets.set(key, { count: 1, reset: now + RATE_WINDOW_MS });
    if (buckets.size > 4000) {
      for (const [existingKey, value] of buckets) {
        if (value.reset < now) buckets.delete(existingKey);
      }
    }
    return true;
  }

  if (bucket.count >= RATE_LIMIT) return false;
  bucket.count += 1;
  return true;
}

function currentStart(): number {
  return Math.floor(new Date().getHours() / 4) * 4;
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const raw = url.searchParams.get('time');
  const parsed = raw === null ? Number.NaN : Number(raw);
  const start = TIME_STARTS.includes(parsed) ? parsed : currentStart();

  try {
    const snapshot = await getSnapshot(start);
    return Response.json(snapshot, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[signal] GET /api/results failed', error);
    return Response.json({ error: 'Could not load results' }, { status: 503 });
  }
}

export async function POST(request: Request) {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const address = forwarded || request.headers.get('x-real-ip') || 'local';
  const key = createHash('sha256').update(`${address}|signal`).digest('hex').slice(0, 24);

  if (!allow(key)) {
    return Response.json({ error: 'Too many tests — give it a minute.' }, { status: 429 });
  }

  const length = Number(request.headers.get('content-length') ?? 0);
  if (length > MAX_BODY_BYTES) {
    return Response.json({ error: 'Payload too large' }, { status: 413 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  if (!body || typeof body !== 'object') {
    return Response.json({ error: 'Invalid body' }, { status: 400 });
  }

  const input = body as Record<string, unknown>;
  const num = (value: unknown, min: number, max: number): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
      ? value
      : null;

  // Very low values are valid: a barely working link still deserves a point.
  const downloadMbps = num(input.downloadMbps, 0.001, 100_000);
  const latencyMs = num(input.latencyMs, 0.05, 120_000);
  const jitterMs = num(input.jitterMs, 0, 120_000);

  if (downloadMbps === null || latencyMs === null || jitterMs === null) {
    return Response.json({ error: 'Missing or invalid measurements' }, { status: 400 });
  }

  let lat: number | null = null;
  let lng: number | null = null;
  if (
    typeof input.lat === 'number' &&
    typeof input.lng === 'number' &&
    Number.isFinite(input.lat) &&
    Number.isFinite(input.lng) &&
    Math.abs(input.lat) <= 90 &&
    Math.abs(input.lng) <= 180
  ) {
    lat = input.lat;
    lng = input.lng;
  }

  const connection =
    typeof input.connection === 'string'
      ? input.connection.slice(0, 24).replace(/[^\w .+-]/g, '')
      : null;

  const radiusKm = num(input.radiusKm, 1, 10);

  try {
    const result = await saveMeasurement({
      downloadMbps,
      latencyMs,
      jitterMs,
      lat,
      lng,
      connection,
      radiusKm,
    });
    return Response.json(
      { ok: true, result },
      { status: 201, headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    console.error('[signal] POST /api/results failed', error);
    return Response.json({ error: 'Could not save result' }, { status: 503 });
  }
}
