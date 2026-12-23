import { createHash } from 'node:crypto';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Place = { lat: number; lng: number; label: string };

const CACHE_TTL_MS = 10 * 60_000;
const RATE_LIMIT = 30;
const RATE_WINDOW_MS = 60_000;
const cache = new Map<string, { at: number; places: Place[] }>();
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

/** Server-side place search proxy so Nominatim sees one well-behaved client. */
export async function GET(request: Request) {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const address = forwarded || request.headers.get('x-real-ip') || 'local';
  const key = createHash('sha256').update(`${address}|search`).digest('hex').slice(0, 24);
  if (!allow(key)) {
    return Response.json(
      { error: 'Too many searches — give it a minute.' },
      { status: 429, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const url = new URL(request.url);
  const query = (url.searchParams.get('q') ?? '').trim();
  if (query.length < 2 || query.length > 120) {
    return Response.json(
      { error: 'Type at least two letters.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const cacheKey = query.toLowerCase();
  const now = Date.now();
  const cached = cache.get(cacheKey);
  if (cached && now - cached.at < CACHE_TTL_MS) {
    return Response.json(
      { places: cached.places },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  try {
    const response = await fetch(
      `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&q=${encodeURIComponent(query)}`,
      {
        headers: {
          Accept: 'application/json',
          'Accept-Language': 'en',
          'User-Agent': 'SIGNAL-wifi-atlas/1.0 (https://signal.oliverwellstead.com)',
        },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!response.ok) throw new Error(`Nominatim replied ${response.status}`);

    const data = (await response.json()) as Array<{
      display_name?: string;
      lat?: string;
      lon?: string;
    }>;
    const places: Place[] = [];
    for (const item of data) {
      const lat = Number(item.lat);
      const lng = Number(item.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      const label = (item.display_name ?? '').split(',').slice(0, 3).join(',').trim();
      if (!label) continue;
      places.push({ lat, lng, label });
    }

    cache.set(cacheKey, { at: now, places });
    if (cache.size > 500) {
      for (const [existingKey, value] of cache) {
        if (now - value.at > CACHE_TTL_MS) cache.delete(existingKey);
      }
      if (cache.size > 500) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
    }

    return Response.json({ places }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[signal] GET /api/search failed', error);
    return Response.json(
      { error: 'Place search is unavailable right now.' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
