import { createHash } from 'node:crypto';
import { getSnapshot, saveMeasurement, type Range } from '@/lib/store';
import { normalizeKind, type SaveInput } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const RATE_LIMIT = 300;
const RATE_WINDOW_MS = 60_000;
const MAX_BODY_BYTES = 65_536;
const MAX_BATCH = 50;

const buckets = new Map<string, { count: number; reset: number }>();

function allow(key: string, cost: number): boolean {
  const now = Date.now();
  const bucket = buckets.get(key);

  if (!bucket || bucket.reset < now) {
    buckets.set(key, { count: cost, reset: now + RATE_WINDOW_MS });
    if (buckets.size > 4000) {
      for (const [existingKey, value] of buckets) {
        if (value.reset < now) buckets.delete(existingKey);
      }
    }
    return true;
  }

  if (bucket.count + cost > RATE_LIMIT) return false;
  bucket.count += cost;
  return true;
}

function parseRange(url: URL): Range | undefined {
  const parse = (value: string | null): number | null => {
    if (!value) return null;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const from = parse(url.searchParams.get('from'));
  const to = parse(url.searchParams.get('to'));
  if (from == null && to == null) return undefined;
  return { from, to };
}

export async function GET(request: Request) {
  try {
    const range = parseRange(new URL(request.url));
    const snapshot = await getSnapshot(range);
    return Response.json(snapshot, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[signal] GET /api/results failed', error);
    return Response.json({ error: 'Could not load results' }, { status: 503 });
  }
}

type ParsedItem = { ok: true; input: SaveInput } | { ok: false; error: string };

function parseItem(raw: unknown): ParsedItem {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Invalid body' };
  const input = raw as Record<string, unknown>;
  const num = (value: unknown, min: number, max: number): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
      ? value
      : null;

  // Very low values are valid: a barely working link still deserves a point.
  const downloadMbps = num(input.downloadMbps, 0.001, 100_000);
  const latencyMs = num(input.latencyMs, 0.05, 120_000);
  const jitterMs = num(input.jitterMs, 0, 120_000);

  if (downloadMbps === null || latencyMs === null || jitterMs === null) {
    return { ok: false, error: 'Missing or invalid measurements' };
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
  const kind = normalizeKind(input.kind);
  const note =
    typeof input.note === 'string' && input.note.trim().length > 0
      ? input.note.trim().slice(0, 140)
      : null;
  const at =
    typeof input.at === 'number' && Number.isFinite(input.at) ? input.at : null;

  return {
    ok: true,
    input: { downloadMbps, latencyMs, jitterMs, lat, lng, connection, radiusKm, kind, note, at },
  };
}

export async function POST(request: Request) {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const address = forwarded || request.headers.get('x-real-ip') || 'local';
  const key = createHash('sha256').update(`${address}|signal`).digest('hex').slice(0, 24);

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
  const batch = Array.isArray(input.items);
  const rawItems = batch ? (input.items as unknown[]) : [input];
  if (rawItems.length === 0) {
    return Response.json({ error: 'No results to save' }, { status: 400 });
  }
  if (rawItems.length > MAX_BATCH) {
    return Response.json(
      { error: `Send at most ${MAX_BATCH} results at a time` },
      { status: 413 },
    );
  }

  if (!allow(key, rawItems.length)) {
    return Response.json({ error: 'Too many tests — give it a minute.' }, { status: 429 });
  }

  const parsed = rawItems.map(parseItem);
  const invalid = parsed.find((item): item is { ok: false; error: string } => !item.ok);
  if (invalid) {
    return Response.json(
      { error: batch ? `One result is invalid: ${invalid.error}` : invalid.error },
      { status: 400 },
    );
  }

  try {
    const saved = [];
    for (const item of parsed) {
      if (item.ok) saved.push(await saveMeasurement(item.input));
    }
    if (batch) {
      return Response.json(
        { ok: true, saved: saved.length },
        { status: 201, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    return Response.json(
      { ok: true, saved: 1, result: saved[0] },
      { status: 201, headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    console.error('[signal] POST /api/results failed', error);
    return Response.json({ error: 'Could not save result' }, { status: 503 });
  }
}
