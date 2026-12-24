export type Coords = { lat: number; lng: number };

export type DownloadSample = { fraction: number; mbps: number };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

export function meanAbsoluteDelta(values: number[]): number {
  if (values.length < 2) return 0;
  let total = 0;
  for (let i = 1; i < values.length; i++) total += Math.abs(values[i] - values[i - 1]);
  return total / (values.length - 1);
}

/**
 * Sends a handful of empty requests and keeps the round-trip times.
 * The first request is discarded: it pays for DNS + TLS setup.
 * A slow probe is skipped instead of failing the whole test, and whatever
 * round trips did finish are still used.
 */
export async function measureLatency(
  samples = 7,
  options: { probeTimeoutMs?: number; totalTimeoutMs?: number } = {},
): Promise<{
  latency: number;
  jitter: number;
  samples: number[];
}> {
  const probeTimeoutMs = options.probeTimeoutMs ?? 3500;
  const totalTimeoutMs = options.totalTimeoutMs ?? 14_000;
  const deadline = performance.now() + totalTimeoutMs;
  const roundTrips: number[] = [];

  for (let index = 0; index < samples; index++) {
    if (performance.now() >= deadline) break;
    const started = performance.now();
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), probeTimeoutMs);
    try {
      const response = await fetch(`/api/ping?t=${Math.random().toString(36).slice(2)}`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (response.ok) roundTrips.push(performance.now() - started);
    } catch {
      /* A dropped or slow probe is skipped; the remaining probes still count. */
    } finally {
      window.clearTimeout(timer);
    }
    if (index < samples - 1) await sleep(45);
  }

  const usable = roundTrips.length > 1 ? roundTrips.slice(1) : roundTrips;
  if (usable.length === 0) throw new Error('Latency probes did not get a reply.');
  return {
    latency: median(usable),
    jitter: usable.length > 1 ? meanAbsoluteDelta(usable) : 0,
    samples: roundTrips,
  };
}

/**
 * Streams a generated payload and measures the bytes actually received.
 * If the transfer times out, the partial measurement is still used.
 * With minDurationMs and minBytes set, the download stops early once the speed
 * is clear, so a slow link does not have to send the full file.
 */
export async function measureDownload(
  onProgress: (sample: DownloadSample) => void,
  latencyMs: number,
  options: { bytes?: number; timeoutMs?: number; minDurationMs?: number; minBytes?: number } = {},
): Promise<number> {
  const bytes = options.bytes ?? 3_000_000;
  const timeoutMs = options.timeoutMs ?? 25_000;
  const minDurationMs = options.minDurationMs ?? 0;
  const minBytes = options.minBytes ?? 0;

  const controller = new AbortController();
  let timedOut = false;
  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const started = performance.now();
  let received = 0;

  try {
    const response = await fetch(
      `/api/throughput?bytes=${bytes}&t=${Math.random().toString(36).slice(2)}`,
      { cache: 'no-store', signal: controller.signal },
    );
    if (!response.ok) throw new Error(`Download test failed (${response.status})`);

    if (!response.body) {
      const buffer = await response.arrayBuffer();
      received = buffer.byteLength;
    } else {
      const reader = response.body.getReader();
      let lastTick = started;

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          received += value?.byteLength ?? 0;

          const now = performance.now();
          if (now - lastTick > 100) {
            lastTick = now;
            const seconds = Math.max(0.01, (now - started - latencyMs) / 1000);
            onProgress({
              fraction: Math.min(1, received / bytes),
              mbps: (received * 8) / seconds / 1e6,
            });
          }

          // Data saving: stop once enough time and bytes have arrived to know the speed.
          if (
            minDurationMs > 0 &&
            received >= minBytes &&
            now - started - latencyMs >= minDurationMs
          ) {
            controller.abort();
            void reader.cancel().catch(() => {});
            break;
          }
        }
      } catch {
        // A timeout keeps the bytes that already arrived, however few.
        if (!timedOut) throw new Error('The download stream stopped early.');
      }
    }
  } catch (error) {
    if (timedOut && received > 0) {
      /* Use the partial transfer instead of dropping the whole test. */
    } else {
      if (timedOut) throw new Error('The download test timed out.');
      throw error;
    }
  } finally {
    window.clearTimeout(timer);
  }

  if (received === 0) throw new Error('No data came back from the test server.');

  const seconds = Math.max(0.02, (performance.now() - started - latencyMs) / 1000);
  const mbps = (received * 8) / seconds / 1e6;
  onProgress({ fraction: 1, mbps });
  return Math.max(0.01, mbps);
}

/** Connection type as far as the browser will tell us (Android Chrome only, mostly). */
export type ConnectionInfo = { type: 'wifi' | 'mobile' | 'other' | 'unknown'; known: boolean };

export function detectConnection(): ConnectionInfo {
  if (typeof navigator === 'undefined') return { type: 'unknown', known: false };
  const connection = (navigator as Navigator & { connection?: { type?: string } }).connection;
  const type = connection?.type;
  if (type === 'wifi' || type === 'ethernet' || type === 'wimax') {
    return { type: 'wifi', known: true };
  }
  if (type === 'cellular') return { type: 'mobile', known: true };
  if (type === 'none') return { type: 'other', known: true };
  return { type: 'unknown', known: false };
}

/**
 * Coarse location: network-based by default, no GPS lock needed, battery friendly.
 * Pass highAccuracy for a GPS fix that also works with no internet (trip mode).
 */
export function getApproxLocation(
  options: { maximumAge?: number; timeout?: number; highAccuracy?: boolean } = {},
): Promise<Coords> {
  const maximumAge = options.maximumAge ?? 300_000;
  const timeout = options.timeout ?? 15_000;
  const highAccuracy = options.highAccuracy ?? false;
  return new Promise((resolve, reject) => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      reject(new Error('This browser cannot share a location.'));
      return;
    }
    if (!window.isSecureContext) {
      reject(new Error('Location sharing needs HTTPS. Your tests will stay anonymous.'));
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (position) => resolve({ lat: position.coords.latitude, lng: position.coords.longitude }),
      (error) => reject(error),
      { enableHighAccuracy: highAccuracy, timeout, maximumAge },
    );
  });
}

/** Great-circle distance in km between two points. */
export function distanceKm(a: Coords, b: Coords): number {
  const toRad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRad;
  const dLng = (b.lng - a.lng) * toRad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Heat radius in km: moved distance clamped to 2–10 km. */
export function radiusForMove(movedKm: number | null): number {
  if (movedKm == null || !Number.isFinite(movedKm)) return 2;
  return Math.min(10, Math.max(2, movedKm));
}

export function locationErrorMessage(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = Number((error as { code: unknown }).code);
    if (code === 1) {
      return 'Location permission was blocked. Allow it for this site to appear on the map — or leave sharing off.';
    }
    if (code === 2) return 'Your device could not work out a location right now.';
    if (code === 3) return 'The location request timed out. Try again.';
  }
  if (error instanceof Error) return error.message;
  return 'Location is unavailable on this device.';
}
