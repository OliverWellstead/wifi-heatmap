/* SIGNAL service worker: keeps the page shell, its code and map tiles on the device
   so the app can open and record with no connection. */
const SHELL = 'signal-shell-v3';
const TILES = 'signal-tiles-v3';
const SHELL_URLS = ['/', '/manifest.webmanifest', '/icon.svg'];
const TILE_HOST = 'tile.openstreetmap.org';
const TILE_MAX = 500;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((cache) => cache.addAll(SHELL_URLS))
      .catch(() => {})
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((key) => key !== SHELL && key !== TILES).map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

async function trimTiles(cache) {
  const keys = await cache.keys();
  if (keys.length <= TILE_MAX) return;
  for (const request of keys.slice(0, keys.length - TILE_MAX)) {
    await cache.delete(request);
  }
}

// The page sends its own script and style URLs so they are cached on the first visit.
self.addEventListener('message', (event) => {
  if (!event.data || event.data.type !== 'warm' || !Array.isArray(event.data.urls)) return;
  const urls = event.data.urls.filter(
    (url) => typeof url === 'string' && url.startsWith(self.location.origin),
  );
  event.waitUntil(
    caches.open(SHELL).then(async (cache) => {
      for (const url of urls) {
        try {
          if (await cache.match(url)) continue;
          const response = await fetch(url);
          if (response && response.ok) await cache.put(url, response);
        } catch {
          /* skip this file */
        }
      }
    }),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // API calls always go to the network (the page queues results itself).
  if (url.origin === self.location.origin && url.pathname.startsWith('/api/')) return;

  // Map tiles: cache first, then network. Helps follow the route with no signal.
  if (url.hostname === TILE_HOST) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(TILES);
        const hit = await cache.match(request);
        if (hit) return hit;
        try {
          const response = await fetch(request);
          if (response && response.ok) {
            await cache.put(request, response.clone());
            void trimTiles(cache);
          }
          return response;
        } catch {
          return new Response('', { status: 504 });
        }
      })(),
    );
    return;
  }

  if (url.origin !== self.location.origin) return;

  // Pages: network first, fall back to the cached shell so the app opens offline.
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request);
          if (response && response.ok) {
            const cache = await caches.open(SHELL);
            void cache.put('/', response.clone());
          }
          return response;
        } catch {
          const cache = await caches.open(SHELL);
          const hit = await cache.match('/');
          return hit || Response.error();
        }
      })(),
    );
    return;
  }

  // Code, styles and data files: network first, then the cached copy.
  event.respondWith(
    (async () => {
      try {
        const response = await fetch(request);
        if (response && response.ok) {
          const cache = await caches.open(SHELL);
          void cache.put(request, response.clone());
        }
        return response;
      } catch {
        const cache = await caches.open(SHELL);
        const hit = await cache.match(request);
        return hit || Response.error();
      }
    })(),
  );
});
