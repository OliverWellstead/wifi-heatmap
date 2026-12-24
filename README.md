# SIGNAL — a crowd-sourced Wi-Fi field atlas

Open the site on any device and it keeps measuring the connection — download speed, latency and
jitter — then contributes the result to a shared Wi-Fi quality heatmap that every visitor sees.

- **One map, all data**: every mapped test ever stored is shown at once on one heatmap. There are
  no time-of-day windows or timezone filters. The map starts empty when no mapped data exists.
- **Never deletes data**: raw measurement rows stay. If the table gets very dense (over 10,000
  mapped tests) or a read is slow (over 500 ms), the map briefly shows wider averaged cells (about
  11 km) and then tries the finer grid again.
- **Dots when zoomed in**: point dots show only when zoomed in (zoom 6 and above). When zoomed
  out, the map shows only the heat layer.
- **Periodic tests**: seven latency probes plus a streamed download of up to 2 MB (stopped early
  once 700 ms and 300 KB have arrived, so slow links use much less data), on 15 s / 30 s / 1 min /
  2 min / 5 min / 10 min / 15 min / 30 min / 1 hr schedules (default 1 min). Tests keep running
  while the tab is hidden where the phone allows it, and a missed test runs as soon as the page is
  shown again. Phones that lock or sleep the page stop it; a browser cannot fully run in the
  background with the screen off.
- **Shared map**: every located test is stored server-side and read by all clients, refreshed every
  15 seconds. Heat is wider (2–10 km radius by distance moved) and clipped to land so it does not
  paint the sea.
- **Wi-Fi off, airplane mode and no network**: the app checks the browser connection state
  before each test. With no network, or when no probe and no download reply, it pauses and saves
  no point. On browsers that report the connection type (mostly Android Chrome), mobile data is
  detected too and a light check runs on the page only. Browsers that do not report the type
  (such as iPhone Safari) cannot tell Wi-Fi from mobile data. Old queued no-network and
  mobile-data points are dropped instead of uploaded.
- **Weak links still count**: slow probes are skipped, a timed-out download keeps the bytes that
  arrived, and a test with a usable reply is stored with its low score. Location lookup
  runs alongside the test and falls back to a cached or last shared position.
- **Normal tests below the map**: three longer runs (8 s download speed, 20-probe latency over
  about 10 s, and a 20 s stability test that checks speed and latency every second) show detail on
  the page. Each test plots only its average as one point on the map.
- **Location is optional for tests**: basic and normal tests run with location off or blocked.
  A result is added to the map only when location sharing is on and a position is found.
- **SIGNAL Pro**: a $2/month subscription (AUD, via Stripe Checkout) that removes ads and
  unlocks a read-only API key with up to 100 requests a day. Pro needs a Google sign-in. The
  billing page lets a member change or cancel the plan. No card data touches this app.
- **Ads**: free visitors see an ad slot below the map. Pro members do not see it. Add the ad
  code in `components/AdSlot.tsx`; the slot hides itself for Pro members.
- **Place search and free Wi-Fi finder**: search any place (OpenStreetMap Nominatim, through the
  cached `/api/search` route) to move the map and sort community-logged free Wi-Fi spots by
  distance. Spots are public.
- **Google sign-in for spots**: adding a free Wi-Fi spot needs a Google sign-in, which stops
  anonymous spam. Only the person who added a spot can remove it, and any signed-in person can
  report it. After 3 reports a spot is hidden from the list; its row is kept. Running speed tests
  and viewing the map still needs no account.
- **Social preview**: `public/og.png` is served as the Open Graph and Twitter card image.
- **Keyless**: plain OpenStreetMap tiles (no map key), browser geolocation (no key), and an
  optional Postgres URL (not an API key).
- **No demo data**: nothing is seeded or faked. Without a database, results exist only in memory for
  the current server process and the map starts empty.
- **Anonymous tests**: running a test needs no account, and tests store no accounts, cookies,
  device IDs or IPs. Location sharing is on by default (the browser asks for permission), but it
  is optional, coarse (network-based, no GPS) and rounded to **2 decimals (~1 km)** on the server.
  Tests without a location are not stored or plotted.
  Tests on mobile data, with no network, or with Wi-Fi off are not stored or plotted.
  Only managing free Wi-Fi spots needs Google sign-in. The session lives in a signed, HttpOnly
  cookie, and a spot stores the Google account id and display name of the person who added it.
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

The table grows by one row per test and **nothing is deleted automatically**. When mapped tests
pass 10,000 rows, or a snapshot read takes longer than 500 ms, the snapshot switches to wider
averaged cells for 10 minutes to stay fast; all raw rows are kept. Free Wi-Fi spots that are
removed or reported 3 times are hidden, not deleted.

### SIGNAL Pro billing (Stripe)

Pro costs $2 per month in AUD. The amount and the API daily limit are in `lib/pro.ts`.

1. Create a Stripe account and copy the **secret key** (`sk_live_...` or `sk_test_...`).
2. Add a webhook endpoint at `https://signal.oliverwellstead.com/api/pro/webhook` with these
   events: `checkout.session.completed`, `customer.subscription.created`,
   `customer.subscription.updated`, `customer.subscription.deleted`.
3. Copy the webhook **signing secret** (`whsec_...`).
4. Set the two secrets on the Worker (or in `.env.local` for local work):

   ```bash
   npx wrangler secret put STRIPE_SECRET_KEY
   npx wrangler secret put STRIPE_WEBHOOK_SECRET
   ```

Without these secrets the Pro panel shows that billing is not set up yet. Pro needs Google
sign-in, because the subscription is tied to the Google account. Stripe sends subscription
status changes to the webhook, and the app stores only the status, customer id, subscription id
and period end in the `subscriptions` table. API keys are stored as SHA-256 hashes in `api_keys`.

API use: send `Authorization: Bearer <key>` (or `?key=<key>`) to `GET /api/v1/results`. Each
key gets 100 requests per UTC day. The route returns `401` for a bad key, `403` when the Pro
subscription is not active and `429` when the daily limit is used. `X-RateLimit-*` headers show
the limit, remaining requests and reset time.

### Google accounts

A Google account is optional. It is needed to add or report free Wi-Fi spots and to start Pro.
The top bar shows a **Sign in with Google** button when signed out. When signed in, it shows
the Google name, photo and a small menu with the plan, Pro link and **Sign out**. The Pro panel
shows the signed-in account too.

1. In Google Cloud Console, create an OAuth client ID of type **Web application**.
2. Add the authorised redirect URI `https://signal.oliverwellstead.com/api/auth/google/callback`.
   For local work also add `http://localhost:3000/api/auth/google/callback`.
3. Set the three values. On the Worker:

   ```bash
   npx wrangler secret put GOOGLE_CLIENT_ID
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   npx wrangler secret put AUTH_SECRET   # for example: openssl rand -hex 32
   ```

   For local `next dev`, put the same three in `.env.local` (or `.dev.vars` for wrangler preview).

Without the keys, the sign-in button still shows, but Google sign-in stops with a note that
the owner must add the keys. `POST /api/wifi` and Pro checkout return 401. Tests and the map
work as before.

## API

| Route | Purpose |
| --- | --- |
| `GET /api/ping` | Empty 204 response used to measure round-trip latency. |
| `GET /api/throughput?bytes=N` | Streams incompressible random bytes (32 KB–8 MB) for the download test. |
| `GET /api/results` | All-time heat points, recent tests and stats. |
| `POST /api/results` | Stores one test. Body: `{ downloadMbps, latencyMs, jitterMs, lat?, lng?, radiusKm?, connection? }`. |
| `GET /api/wifi` | Community-logged free Wi-Fi spots (hidden ones left out). |
| `POST /api/wifi` | Adds a free Wi-Fi spot. Google sign-in required. Body: `{ name, password?, place?, lat, lng }`. |
| `DELETE /api/wifi/[id]` | Hides a spot you added. Google sign-in required. |
| `POST /api/wifi/[id]` | Reports a spot. Google sign-in required; 3 reports hide it. |
| `GET /api/search?q=...` | Place search proxy (Nominatim) with a 10 minute cache and rate limit. |
| `GET /api/auth/me` | Current signed-in user, and whether sign-in is set up. |
| `GET /api/auth/google/start` | Starts Google sign-in. |
| `GET /api/auth/google/callback` | Google callback; sets the signed session cookie. |
| `POST /api/auth/logout` | Clears the signed session cookie. |
| `POST /api/pro/checkout` | Starts the $2/month Pro checkout. Google sign-in required. |
| `POST /api/pro/portal` | Opens the Stripe billing portal for a Pro member. |
| `POST /api/pro/webhook` | Receives Stripe subscription events (signed). |
| `GET /api/pro/api-key` | Reads the Pro API key summary for the signed-in user. |
| `POST /api/pro/api-key` | Creates or replaces the Pro API key. Key is shown once. |
| `DELETE /api/pro/api-key` | Revokes the Pro API key. |
| `GET /api/v1/results` | Pro API: heatmap points, stats and recent tests. Needs a Pro key. 100 requests a day. |

`POST /api/results` is limited to 40 tests per minute per address. Payloads must be under 4 KB.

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
  lng double precision not null,
  owner_sub text,
  owner_name text,
  deleted_at timestamptz
);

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
```

## Honest limitations

- This is a **browser speed test**, not a wireless survey. It measures the path from the device to
  the server, including the local Wi-Fi link, the ISP and the server. It cannot see signal strength
  or distinguish Wi-Fi from Ethernet.
- Only tests that shared a location appear on the map or in the stats. Tests without a location
  stay on the device and are not stored.
- Throughput is capped by the device, the browser and the hosting region. Treat the score as a
  relative quality signal, not a certified measurement.
- Latency is HTTP round-trip time over an existing connection; jitter is the mean absolute change
  between successive probes.
- Tests are identified only by a coarse grid cell. A determined client can still submit false data;
  there is no authentication by design.
- Each browser test streams up to 2 MB (less on slow links, none on mobile data). A 1-minute
  interval on a metered connection is still heavy; use a longer interval there.
