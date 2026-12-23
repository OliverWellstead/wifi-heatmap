# SIGNAL — a crowd-sourced Wi-Fi field atlas

Open the site on any device and it keeps measuring the connection — download speed, latency and
jitter — then contributes the result to a shared Wi-Fi quality heatmap that every visitor sees.

- **One map, all data**: every mapped test ever stored is shown at once on one heatmap. There are
  no time-of-day windows or timezone filters. The map starts empty when no mapped data exists.
- **Dots when zoomed in**: point dots show only when zoomed in (zoom 6 and above). When zoomed
  out, the map shows only the heat layer.
- **Periodic tests**: seven latency probes plus a ~3 MB streamed download, on a 1 min / 5 min /
  15 min / 1 hr schedule (default 1 min). Background tabs pause and resume when visible.
- **Shared map**: every located test is stored server-side and read by all clients, refreshed every
  15 seconds. Heat is wider (2–10 km radius by distance moved) and clipped to land so it does not
  paint the sea.
- **Weak links still count**: slow probes are skipped, a timed-out download keeps the bytes that
  arrived, and a test with no usable reply is still stored at a very low score. Location lookup
  runs alongside the test and falls back to a cached or last shared position.
- **Place search and free Wi-Fi finder**: search any place (OpenStreetMap Nominatim) to move the
  map and sort community-logged free Wi-Fi spots by distance. Anyone can add a spot with a network
  name, optional password and optional place name; spots are public.
- **Social preview**: `public/og.png` is served as the Open Graph and Twitter card image.
- **Keyless**: plain OpenStreetMap tiles (no map key), browser geolocation (no key), and an
  optional Postgres URL (not an API key).
- **No demo data**: nothing is seeded or faked. Without a database, results exist only in memory for
  the current server process and the map starts empty.
- **Anonymous by design**: no accounts, cookies, device IDs or IPs stored. Location sharing is on
  by default (the browser asks for permission), but it is optional, coarse (network-based, no GPS)
  and rounded to **2 decimals (~1 km)** on the server.
- **Server-side scoring**: the browser posts raw metrics; the server recomputes the 0–100 score
  (speed 45%, latency 35%, jitter 20%) and validates + rate-limits submissions.

## Run locally

```bash
npm install
npm run dev
```

Open http://localhost:3000. Without `DATABASE_URL`, the store is memory-only: run a test with
location sharing on and its point appears immediately, but a restart clears it and other devices
will not see it.

## Share results between users

Use a hosted Postgres. [Neon](https://neon.tech) fits the serverless model (free tier, HTTP-friendly
pooler), but any Postgres works.

1. Create a Neon project and copy the pooled connection string.
2. Add it to `.env.local`:

   ```
   DATABASE_URL="postgres://user:password@host/dbname?sslmode=require"
   ```

3. Restart. The `measurements` table and indexes are created automatically on first use.

Deploy the Next.js app anywhere Node runs (Vercel, Render, Fly, a container), or on Cloudflare
Workers. Set `DATABASE_URL` in the host's environment variables. Without it, serverless instances
each get their own empty memory store — fine for a demo, wrong for the shared map.

### Cloudflare Workers

The repo includes an [OpenNext for Cloudflare](https://opennext.js.org/cloudflare) setup
(`open-next.config.ts`, `wrangler.jsonc`). On Workers the app stores tests in Cloudflare D1, bound
as `SIGNAL_DB`. The table and indexes are created on first use.

```bash
npx wrangler login
npm run cf:preview   # build and test locally in Workers (local D1 data)
npm run cf:deploy    # build and deploy to Workers
```

To use your own D1 database, run `npx wrangler d1 create <name>` and put the id in `wrangler.jsonc`.
The Worker name `signal-wifi-atlas` and the custom domain `signal.oliverwellstead.com` are also in
`wrangler.jsonc`; change them there (and in the `WORKER_SELF_REFERENCE` service) for another setup.
A `DATABASE_URL` secret is optional on Workers: Postgres is used on Node hosts and as a fallback,
while the D1 binding is used whenever it is present. Local `next dev` still uses Postgres via
`DATABASE_URL` in `.env.local`.

The table grows by one row per test. Reads cover all rows, so a periodic
`delete from measurements where created_at < now() - interval '30 days';` (cron or a Neon scheduled
query) is enough to keep it small.

## API

| Route | Purpose |
| --- | --- |
| `GET /api/ping` | Empty 204 response used to measure round-trip latency. |
| `GET /api/throughput?bytes=N` | Streams incompressible random bytes (32 KB–8 MB) for the download test. |
| `GET /api/results` | All-time heat points, recent tests and stats. |
| `POST /api/results` | Stores one test. Body: `{ downloadMbps, latencyMs, jitterMs, lat?, lng?, radiusKm?, connection? }`. |
| `GET /api/wifi` | Community-logged free Wi-Fi spots. |
| `POST /api/wifi` | Adds a free Wi-Fi spot. Body: `{ name, password?, place?, lat, lng }`. |

`POST` is limited to 40 tests per minute per address and payloads under 4 KB.

## Schema

```sql
create table if not exists measurements (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  lat double precision,
  lng double precision,
  download_mbps real not null,
  latency_ms real not null,
  jitter_ms real not null,
  quality smallint not null check (quality between 0 and 100),
  connection text
);

create table if not exists wifi_spots (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  name text not null,
  password text,
  place text,
  lat double precision not null,
  lng double precision not null
);
```

## Honest limitations

- This is a **browser speed test**, not a wireless survey. It measures the path from the device to
  the server, including the local Wi-Fi link, the ISP and the server. It cannot see signal strength
  or distinguish Wi-Fi from Ethernet.
- Only tests that shared a location appear on the map or in the stats. Anonymous tests are stored,
  but they have no place to draw.
- Throughput is capped by the device, the browser and the hosting region. Treat the score as a
  relative quality signal, not a certified measurement.
- Latency is HTTP round-trip time over an existing connection; jitter is the mean absolute change
  between successive probes.
- Tests are identified only by a coarse grid cell. A determined client can still submit false data;
  there is no authentication by design.
- Each browser test uses ~3 MB. A 1-minute interval on a metered connection is not a good idea —
  the 5-minute default is deliberate.
