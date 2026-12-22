# SIGNAL — a crowd-sourced Wi-Fi field atlas

Open the site on any device and it keeps measuring the connection — download speed, latency and
jitter — then contributes the result to a shared Wi-Fi quality heatmap that every visitor sees.

- **Time-of-day map**: the six **4-hour windows** (00–04, 04–08, 08–12, 12–16, 16–20, 20–24) each
  have their own heatmap. A measurement is placed in the window matching the **local time at its
  own location**, derived from its longitude (`UTC hour + longitude / 15`) — no timezone database,
  service or API key.
- **Missing windows are filled**: if the selected window has no mapped tests, the map uses the
  nearest window that does and says so in the UI. With no data at all, the map is empty.
- **Periodic tests**: seven latency probes plus a ~3 MB streamed download, on a 1 min / 5 min /
  15 min / 1 hr schedule (default 5 min). Background tabs pause and resume when visible.
- **Shared map**: every located test is stored server-side and read by all clients, refreshed every
  15 seconds. Metrics vary by window, not by a rolling time filter.
- **Keyless**: plain OpenStreetMap tiles (no map key), browser geolocation (no key), longitude-based
  local time (no timezone key), and an optional Postgres URL (not an API key).
- **No demo data**: nothing is seeded or faked. Without a database, results exist only in memory for
  the current server process and the map starts empty.
- **Anonymous by design**: no accounts, cookies, device IDs or IPs stored. Location is optional,
  coarse (network-based, no GPS) and rounded to **2 decimals (~1 km)** on the server.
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
(`open-next.config.ts`, `wrangler.jsonc`). A Worker needs a hosted Postgres it can reach over TCP,
because a database on your own machine cannot be reached from Cloudflare.

```bash
npx wrangler login
npx wrangler secret put DATABASE_URL   # paste the hosted Postgres URL
npm run cf:preview                     # build and test locally in Workers
npm run cf:deploy                      # build and deploy to Workers
```

`wrangler.jsonc` uses the Worker name `signal-wifi-atlas`. Change it there and in the
`WORKER_SELF_REFERENCE` service binding if you want another name. For a local Worker preview, put
the database URL in `.dev.vars` (git-ignored). For the local Homebrew Postgres use `127.0.0.1`
instead of `localhost`, because the Workers socket hangs on `localhost`.

The table grows by one row per test. Reads only ever look back 7 days, so a periodic
`delete from measurements where created_at < now() - interval '30 days';` (cron or a Neon scheduled
query) is enough to keep it small.

## API

| Route | Purpose |
| --- | --- |
| `GET /api/ping` | Empty 204 response used to measure round-trip latency. |
| `GET /api/throughput?bytes=N` | Streams incompressible random bytes (32 KB–8 MB) for the download test. |
| `GET /api/results?time=0\|4\|8\|12\|16\|20` | Heat points, bucket availability, recent tests and stats for one 4-hour window. |
| `POST /api/results` | Stores one test. Body: `{ downloadMbps, latencyMs, jitterMs, lat?, lng?, connection? }`. |

`POST` is limited to 40 tests per minute per address and payloads under 4 KB. The results payload
includes `requestedStart`, `usedStart`, `filledFrom` and `buckets`, so clients can show which
windows have data and when a window has been filled.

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
```

## Honest limitations

- This is a **browser speed test**, not a wireless survey. It measures the path from the device to
  the server, including the local Wi-Fi link, the ISP and the server. It cannot see signal strength
  or distinguish Wi-Fi from Ethernet.
- Time-of-day uses **solar time from longitude**, not official time zones. DST and political
  timezone boundaries can shift a test by up to an hour (occasionally more near borders).
- Only tests that shared a location can be placed in a window. Anonymous tests are stored, but
  they do not appear on the map or in window stats.
- Throughput is capped by the device, the browser and the hosting region. Treat the score as a
  relative quality signal, not a certified measurement.
- Latency is HTTP round-trip time over an existing connection; jitter is the mean absolute change
  between successive probes.
- Tests are identified only by a coarse grid cell. A determined client can still submit false data;
  there is no authentication by design.
- Each browser test uses ~3 MB. A 1-minute interval on a metered connection is not a good idea —
  the 5-minute default is deliberate.
