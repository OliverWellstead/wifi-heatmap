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
export type ConnectionInfo = { type: 'wifi' | 'mobile' | 'none' | 'other' | 'unknown'; known: boolean };

export function detectConnection(): ConnectionInfo {
  if (typeof navigator === 'undefined') return { type: 'unknown', known: false };
  const connection = (navigator as Navigator & { connection?: { type?: string } }).connection;
  const type = connection?.type;
  if (type === 'wifi' || type === 'ethernet' || type === 'wimax') {
    return { type: 'wifi', known: true };
  }
  if (type === 'cellular') return { type: 'mobile', known: true };
  if (type === 'none') return { type: 'none', known: true };
  return { type: 'unknown', known: false };
}

export type LinkState = {
  /** The browser believes a network is present. */
  online: boolean;
  /** Connection type when the browser reports one. */
  type: 'wifi' | 'mobile' | 'none' | 'other' | 'unknown';
  /** No usable network: Wi-Fi is off, airplane mode is on, or not connected. */
  offline: boolean;
  /** Mobile data only: Wi-Fi is off or not connected. */
  mobile: boolean;
};

/** Detects Wi-Fi off, airplane mode and no network, as far as the browser allows. */
export function detectLinkState(): LinkState {
  if (typeof navigator === 'undefined') {
    return { online: true, type: 'unknown', offline: false, mobile: false };
  }
  const online = navigator.onLine !== false;
  const info = detectConnection();
  const type = info.known ? info.type : 'unknown';
  const offline = !online || type === 'none';
  const mobile = !offline && type === 'mobile';
  return { online, type, offline, mobile };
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

/** Current geolocation permission, when the browser can report it. */
export async function geolocationPermission(): Promise<'granted' | 'denied' | 'prompt' | 'unknown'> {
  if (typeof navigator === 'undefined' || !navigator.permissions) return 'unknown';
  try {
    const status = await navigator.permissions.query({ name: 'geolocation' as PermissionName });
    if (status.state === 'granted' || status.state === 'denied' || status.state === 'prompt') {
      return status.state;
    }
  } catch {
    /* the browser does not know this permission name */
  }
  return 'unknown';
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}

/** Relative spread: mean distance from the average, as a share of the average. */
function spread(values: number[]): number {
  if (values.length < 2) return 0;
  const avg = average(values);
  if (avg <= 0) return 0;
  let total = 0;
  for (const value of values) total += Math.abs(value - avg);
  return total / values.length / avg;
}

/**
 * Long download test: fetches chunks for durationMs (or until maxBytes)
 * and returns the average speed over the whole run.
 */
export async function measureSpeedRun(
  onProgress: (sample: DownloadSample) => void,
  options: { durationMs?: number; chunkBytes?: number; maxBytes?: number; chunkTimeoutMs?: number } = {},
): Promise<number> {
  const durationMs = options.durationMs ?? 8_000;
  const chunkBytes = options.chunkBytes ?? 2_000_000;
  const maxBytes = options.maxBytes ?? 20_000_000;
  const chunkTimeoutMs = options.chunkTimeoutMs ?? 12_000;
  const started = performance.now();
  let received = 0;

  const report = () => {
    const now = performance.now();
    const seconds = Math.max(0.05, (now - started) / 1000);
    onProgress({
      fraction: Math.min(1, (now - started) / durationMs),
      mbps: (received * 8) / seconds / 1e6,
    });
  };

  while (performance.now() - started < durationMs && received < maxBytes) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), chunkTimeoutMs);
    try {
      const response = await fetch(
        `/api/throughput?bytes=${chunkBytes}&t=${Math.random().toString(36).slice(2)}`,
        { cache: 'no-store', signal: controller.signal },
      );
      if (!response.ok) throw new Error(`Download test failed (${response.status})`);

      if (!response.body) {
        const buffer = await response.arrayBuffer();
        received += buffer.byteLength;
        report();
      } else {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          received += value?.byteLength ?? 0;
          const now = performance.now();
          report();
          if (now - started >= durationMs || received >= maxBytes) {
            controller.abort();
            void reader.cancel().catch(() => {});
            break;
          }
        }
      }
    } catch (error) {
      // A mid-run timeout keeps the bytes that already arrived; only a total failure throws.
      if (received === 0) {
        if (error instanceof Error && error.name === 'AbortError') {
          throw new Error('The download test timed out.');
        }
        throw error;
      }
      break;
    } finally {
      window.clearTimeout(timer);
    }
  }

  if (received === 0) throw new Error('No data came back from the test server.');
  const seconds = Math.max(0.1, (performance.now() - started) / 1000);
  const mbps = (received * 8) / seconds / 1e6;
  onProgress({ fraction: 1, mbps });
  return Math.max(0.01, mbps);
}

export type LatencyRun = {
  latency: number;
  jitter: number;
  loss: number;
  min: number;
  max: number;
};

/** Long latency test: many probes spread over about 10 s. */
export async function measureLatencyRun(
  onProgress: (done: number, total: number, sampleMs?: number | null) => void,
  options: { samples?: number; gapMs?: number; probeTimeoutMs?: number; totalTimeoutMs?: number } = {},
): Promise<LatencyRun> {
  const samples = options.samples ?? 20;
  const gapMs = options.gapMs ?? 400;
  const probeTimeoutMs = options.probeTimeoutMs ?? 3000;
  const totalTimeoutMs = options.totalTimeoutMs ?? 20_000;
  const deadline = performance.now() + totalTimeoutMs;
  const roundTrips: number[] = [];
  let attempted = 0;

  for (let index = 0; index < samples; index++) {
    if (performance.now() >= deadline) break;
    attempted++;
    const started = performance.now();
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), probeTimeoutMs);
    let sampleMs: number | null = null;
    try {
      const response = await fetch(`/api/ping?t=${Math.random().toString(36).slice(2)}`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (response.ok) {
        sampleMs = performance.now() - started;
        roundTrips.push(sampleMs);
      }
    } catch {
      /* count as a missed probe */
    } finally {
      window.clearTimeout(timer);
    }
    onProgress(index + 1, samples, sampleMs);
    if (index < samples - 1) await sleep(gapMs);
  }

  // The first reply pays for the connection setup, so leave it out when there are others.
  const usable = roundTrips.length > 1 ? roundTrips.slice(1) : roundTrips;
  if (usable.length === 0) throw new Error('Latency probes did not get a reply.');
  return {
    latency: median(usable),
    jitter: usable.length > 1 ? meanAbsoluteDelta(usable) : 0,
    loss: Math.max(0, 1 - roundTrips.length / Math.max(1, attempted)),
    min: Math.min(...usable),
    max: Math.max(...usable),
  };
}

export type StabilitySample = {
  fraction: number;
  mbps: number | null;
  latencyMs: number | null;
  stability: number | null;
};

export type StabilityRun = {
  downloadMbps: number;
  latencyMs: number;
  jitterMs: number;
  stability: number;
  loss: number;
  steps: number;
};

function stabilityScore(
  speeds: number[],
  latencies: number[],
  missed: number,
  steps: number,
): number {
  const successRate = 1 - missed / Math.max(1, steps);
  const speedScore =
    speeds.length > 1 ? 1 / (1 + spread(speeds) * 1.5) : speeds.length === 1 ? 0.6 : 0;
  const latencyScore =
    latencies.length > 1 ? 1 / (1 + spread(latencies) * 1.5) : latencies.length === 1 ? 0.6 : 0;
  return Math.round(100 * successRate * (0.55 * speedScore + 0.45 * latencyScore));
}

/**
 * Long stability test: every step sends one latency probe and one small download,
 * then scores how even the speed, the latency and the replies stay.
 */
export async function measureStabilityRun(
  onProgress: (sample: StabilitySample) => void,
  options: { steps?: number; stepMs?: number; bytesPerStep?: number } = {},
): Promise<StabilityRun> {
  const steps = options.steps ?? 20;
  const stepMs = options.stepMs ?? 1000;
  const bytesPerStep = options.bytesPerStep ?? 200_000;
  const latencies: number[] = [];
  const speeds: number[] = [];
  let missed = 0;

  for (let index = 0; index < steps; index++) {
    const stepStart = performance.now();
    let latency: number | null = null;
    {
      const started = performance.now();
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 2500);
      try {
        const response = await fetch(`/api/ping?t=${Math.random().toString(36).slice(2)}`, {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (response.ok) latency = performance.now() - started;
      } catch {
        /* missed step */
      } finally {
        window.clearTimeout(timer);
      }
    }

    let mbps: number | null = null;
    {
      const started = performance.now();
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 4000);
      try {
        const response = await fetch(
          `/api/throughput?bytes=${bytesPerStep}&t=${Math.random().toString(36).slice(2)}`,
          { cache: 'no-store', signal: controller.signal },
        );
        if (response.ok) {
          const buffer = await response.arrayBuffer();
          const seconds = Math.max(0.02, (performance.now() - started - (latency ?? 0)) / 1000);
          if (buffer.byteLength > 0) mbps = (buffer.byteLength * 8) / seconds / 1e6;
        }
      } catch {
        /* missed step */
      } finally {
        window.clearTimeout(timer);
      }
    }

    if (latency != null) latencies.push(latency);
    if (mbps != null) speeds.push(mbps);
    if (latency == null || mbps == null) missed++;

    onProgress({
      fraction: (index + 1) / steps,
      mbps,
      latencyMs: latency,
      stability: stabilityScore(speeds, latencies, missed, index + 1),
    });

    const wait = stepMs - (performance.now() - stepStart);
    if (wait > 0) await sleep(wait);
  }

  if (latencies.length === 0 && speeds.length === 0) {
    throw new Error('The connection did not answer during the stability test.');
  }
  return {
    downloadMbps: speeds.length > 0 ? average(speeds) : 0.01,
    latencyMs: latencies.length > 0 ? average(latencies) : 5000,
    jitterMs: latencies.length > 1 ? meanAbsoluteDelta(latencies) : 0,
    stability: stabilityScore(speeds, latencies, missed, steps),
    loss: Math.max(0, 1 - latencies.length / Math.max(1, steps)),
    steps,
  };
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
