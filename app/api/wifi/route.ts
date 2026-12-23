import { createHash } from 'node:crypto';
import { getAuthConfig, readSessionUser } from '@/lib/auth';
import { getWifiSpots, saveWifiSpot } from '@/lib/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 4096;
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60_000;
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

export async function GET() {
  try {
    const user = await readSessionUser();
    const spots = await getWifiSpots(user?.sub ?? null);
    return Response.json({ spots }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[signal] GET /api/wifi failed', error);
    return Response.json({ error: 'Could not load free Wi-Fi spots' }, { status: 503 });
  }
}

export async function POST(request: Request) {
  const user = await readSessionUser();
  if (!user) {
    const config = await getAuthConfig();
    return Response.json(
      {
        error: config.configured
          ? 'Sign in with Google to add a Wi-Fi spot.'
          : 'Adding Wi-Fi spots needs Google sign-in setup first.',
      },
      { status: 401, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const key = createHash('sha256').update(`${user.sub}|wifi`).digest('hex').slice(0, 24);
  if (!allow(key)) {
    return Response.json({ error: 'Too many spots added — give it a minute.' }, { status: 429 });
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
  const name = typeof input.name === 'string' ? input.name.trim().slice(0, 60) : '';
  if (!name) {
    return Response.json({ error: 'Add a network name' }, { status: 400 });
  }

  const lat = input.lat;
  const lng = input.lng;
  if (
    typeof lat !== 'number' ||
    typeof lng !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    Math.abs(lat) > 90 ||
    Math.abs(lng) > 180
  ) {
    return Response.json({ error: 'Add a location for this spot' }, { status: 400 });
  }

  const password =
    typeof input.password === 'string' ? input.password.trim().slice(0, 100) : '';
  const place = typeof input.place === 'string' ? input.place.trim().slice(0, 80) : '';
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 140) : '';
  const at = typeof input.at === 'number' && Number.isFinite(input.at) ? input.at : null;

  try {
    const spot = await saveWifiSpot(
      {
        name,
        password: password || null,
        place: place || null,
        note: note || null,
        lat,
        lng,
        at,
      },
      { sub: user.sub, name: user.name },
    );
    return Response.json({ spot }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[signal] POST /api/wifi failed', error);
    return Response.json({ error: 'Could not save this spot' }, { status: 503 });
  }
}
