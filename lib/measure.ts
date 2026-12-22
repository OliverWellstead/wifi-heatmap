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
 */
export async function measureLatency(samples = 7): Promise<{
  latency: number;
  jitter: number;
  samples: number[];
}> {
  const roundTrips: number[] = [];

  for (let index = 0; index < samples; index++) {
    const started = performance.now();
    const response = await fetch(`/api/ping?t=${Math.random().toString(36).slice(2)}`, {
      cache: 'no-store',
    });
    if (!response.ok) throw new Error(`Latency probe failed (${response.status})`);
    roundTrips.push(performance.now() - started);
    if (index < samples - 1) await sleep(45);
  }

  const usable = roundTrips.slice(1);
  return {
    latency: median(usable),
    jitter: meanAbsoluteDelta(usable),
    samples: roundTrips,
  };
}

/**
 * Streams a generated payload and measures the bytes actually received.
 * If the transfer times out, the partial measurement is still used.
 */
export async function measureDownload(
  onProgress: (sample: DownloadSample) => void,
  latencyMs: number,
  options: { bytes?: number; timeoutMs?: number } = {},
): Promise<number> {
  const bytes = options.bytes ?? 3_000_000;
  const timeoutMs = options.timeoutMs ?? 25_000;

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
        }
      } catch (error) {
        if (!timedOut || received < 50_000) throw error;
      }
    }
  } catch (error) {
    if (!timedOut || received === 0) {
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

/** Coarse location: network-based, no GPS lock needed, battery friendly. */
export function getApproxLocation(): Promise<Coords> {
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
      { enableHighAccuracy: false, timeout: 12_000, maximumAge: 300_000 },
    );
  });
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
