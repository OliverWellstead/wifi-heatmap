'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Gauge from './Gauge';
import HeatMap from './HeatMap';
import Sparkline from './Sparkline';
import WifiFinder from './WifiFinder';
import {
  detectConnection,
  distanceKm,
  getApproxLocation,
  locationErrorMessage,
  measureDownload,
  measureLatency,
  radiusForMove,
  type Coords,
} from '@/lib/measure';
import {
  addQueueItem,
  deleteQueueItems,
  listQueue,
  type QueueItem,
  type QueuedResult,
  type QueuedSpot,
} from '@/lib/offline';
import { computeQuality, gradeOf, roundTo, verdictOf } from '@/lib/quality';
import { formatCount, formatCountdown, timeAgo } from '@/lib/format';
import type {
  AuthUser,
  MeasurementKind,
  Snapshot,
  SnapshotPoint,
  TestResult,
  WifiSpot,
} from '@/lib/types';

const TEST_BYTES = 3_000_000;
/** How often trip mode sends a tiny connection check. */
const PROBE_INTERVAL_MS = 30_000;
/** Minimum gap between full speed tests while on Wi-Fi in trip mode. */
const WIFI_FULL_GAP_MS = 60_000;
/** Minimum gap between full speed tests while on mobile data in trip mode. */
const MOBILE_FULL_GAP_MS = 15 * 60_000;
const BATCH_SIZE = 25;
const MAX_HISTORY = 120;
const NO_SIGNAL = { downloadMbps: 0.001, latencyMs: 120_000, jitterMs: 120_000 };

const INTERVALS = [
  { value: 60, label: '1 min' },
  { value: 300, label: '5 min' },
  { value: 900, label: '15 min' },
  { value: 3600, label: '1 hour' },
];

type Phase = 'idle' | 'latency' | 'download' | 'sharing' | 'done' | 'error';
type LiveMetrics = Partial<Pick<TestResult, 'downloadMbps' | 'latencyMs' | 'jitterMs'>>;
type Trip = { start: number; end: number | null };
type Scope = 'all' | 'trip';
type WakeLockLike = { release: () => Promise<void> };
type ResultItem = Extract<QueueItem, { type: 'result' }>;
type SpotItem = Extract<QueueItem, { type: 'spot' }>;

function rangeFor(trip: Trip | null, scope: Scope): { from?: number; to?: number } {
  if (scope !== 'trip' || !trip) return {};
  return trip.end == null ? { from: trip.start } : { from: trip.start, to: trip.end };
}

function queryFor(trip: Trip | null, scope: Scope): string {
  const range = rangeFor(trip, scope);
  const params = new URLSearchParams();
  if (range.from != null) params.set('from', String(range.from));
  if (range.to != null) params.set('to', String(range.to));
  const text = params.toString();
  return text ? `?${text}` : '';
}

/** Connection label from the browser, when it tells us (mostly Android Chrome). */
function connectionTag(): string {
  const info = detectConnection();
  if (!info.known) return 'unknown';
  return info.type === 'wifi' ? 'wifi' : info.type === 'mobile' ? 'mobile' : 'other';
}

function pendingResultToPoint(payload: QueuedResult): SnapshotPoint | null {
  if (payload.lat == null || payload.lng == null) return null;
  const isWifi =
    payload.kind === 'test' && payload.connection !== 'mobile' && payload.connection !== 'none';
  return {
    lat: roundTo(payload.lat, 2),
    lng: roundTo(payload.lng, 2),
    q: isWifi ? computeQuality(payload) : 0,
    d: roundTo(payload.downloadMbps, 1),
    l: roundTo(payload.latencyMs, 1),
    n: 1,
    ts: payload.at,
    r: payload.radiusKm ?? 2,
    k: isWifi ? 'test' : payload.kind === 'nosignal' ? 'nosignal' : 'mobile',
  };
}

function pendingSpotToSpot(item: SpotItem, by: string | null): WifiSpot {
  const payload = item.payload;
  return {
    id: `local-${item.id}`,
    ts: payload.at,
    name: payload.name,
    password: payload.password,
    place: payload.place,
    note: payload.note,
    lat: payload.lat,
    lng: payload.lng,
    by,
    reports: 0,
    reported: false,
    mine: false,
    pending: true,
  };
}

export default function Dashboard({ initial }: { initial: Snapshot }) {
  const [snapshot, setSnapshot] = useState<Snapshot>(initial);
  const [loading, setLoading] = useState(false);

  const [phase, setPhase] = useState<Phase>('idle');
  const [progress, setProgress] = useState(0);
  const [live, setLive] = useState<LiveMetrics>({});
  const [reading, setReading] = useState<TestResult | null>(null);
  const [history, setHistory] = useState<TestResult[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  const [auto, setAuto] = useState(true);
  const [intervalSec, setIntervalSec] = useState(60);
  const [share, setShare] = useState(true);
  const [locating, setLocating] = useState(false);
  const [geoNote, setGeoNote] = useState('');
  const [me, setMe] = useState<Coords | null>(null);

  const [hydrated, setHydrated] = useState(false);
  const [nextRunAt, setNextRunAt] = useState<number | null>(null);
  const [clock, setClock] = useState(0);

  const [user, setUser] = useState<AuthUser | null>(null);
  const [authConfigured, setAuthConfigured] = useState(false);
  const [wifiSpots, setWifiSpots] = useState<WifiSpot[]>([]);
  const [spotCoords, setSpotCoords] = useState<Coords | null>(null);
  const [pickingSpot, setPickingSpot] = useState(false);
  const [placeAnchor, setPlaceAnchor] = useState<{ lat: number; lng: number; label: string } | null>(
    null,
  );
  const [focusRequest, setFocusRequest] = useState<{ lat: number; lng: number; id: number } | null>(
    null,
  );

  /* Offline queue, trip mode and trip view. */
  const [online, setOnline] = useState(true);
  const [pending, setPending] = useState<QueueItem[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [tripMode, setTripMode] = useState(false);
  const [onWifi, setOnWifi] = useState(false);
  const [trip, setTrip] = useState<Trip | null>(null);
  const [scope, setScope] = useState<Scope>('all');
  const [tripNote, setTripNote] = useState('');
  const [probeNote, setProbeNote] = useState('');
  const [spotFormKey, setSpotFormKey] = useState(0);

  const requestIdRef = useRef(0);
  const runningRef = useRef(false);
  const autoRef = useRef(auto);
  const intervalRef = useRef(intervalSec);
  const shareRef = useRef(share);
  const nextRunRef = useRef<number | null>(null);
  const geoRef = useRef<{ lat: number; lng: number; at: number } | null>(null);
  const loadRef = useRef<() => Promise<void>>(async () => {});
  const startedRef = useRef(false);
  const focusIdRef = useRef(0);
  const pendingRef = useRef<QueueItem[]>([]);
  const syncingRef = useRef(false);
  const tripRef = useRef<Trip | null>(null);
  const tripModeRef = useRef(false);
  const onWifiRef = useRef(false);
  const runTestRef = useRef<() => Promise<void>>(async () => {});
  const lastFullRef = useRef(0);

  /* ---------------------------------------------------------------- */
  /* Shared data                                                       */
  /* ---------------------------------------------------------------- */

  const loadSnapshot = useCallback(
    async (spinner = false) => {
      const requestId = ++requestIdRef.current;
      if (spinner) setLoading(true);

      try {
        const response = await fetch(`/api/results${queryFor(trip, scope)}`, {
          cache: 'no-store',
        });
        if (!response.ok) return;
        const data = (await response.json()) as Snapshot;
        if (requestId !== requestIdRef.current) return;
        setSnapshot(data);
      } catch {
        /* keep the last good snapshot */
      } finally {
        if (spinner && requestId === requestIdRef.current) setLoading(false);
      }
    },
    [trip, scope],
  );

  useEffect(() => {
    loadRef.current = () => loadSnapshot();
  }, [loadSnapshot]);

  useEffect(() => {
    if (!hydrated) return;
    void loadRef.current();
  }, [hydrated, trip?.start, trip?.end, scope]);

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'visible') void loadRef.current();
    };
    const poll = window.setInterval(refresh, 15_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(poll);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  useEffect(() => {
    const tick = window.setInterval(() => setClock((value) => value + 1), 20_000);
    return () => window.clearInterval(tick);
  }, []);

  /* Community free Wi-Fi spots. */
  const loadWifi = useCallback(async () => {
    try {
      const response = await fetch('/api/wifi', { cache: 'no-store' });
      if (!response.ok) return;
      const data = (await response.json()) as { spots?: WifiSpot[] };
      if (Array.isArray(data.spots)) setWifiSpots(data.spots);
    } catch {
      /* keep the last list */
    }
  }, []);

  useEffect(() => {
    void loadWifi();
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadWifi();
    }, 60_000);
    return () => window.clearInterval(id);
  }, [loadWifi, user]);

  /* Sign-in state (Google). */
  useEffect(() => {
    let cancelled = false;
    fetch('/api/auth/me', { cache: 'no-store' })
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { configured?: boolean; user?: AuthUser | null } | null) => {
        if (cancelled || !data) return;
        setAuthConfigured(Boolean(data.configured));
        setUser(data.user ?? null);
      })
      .catch(() => {
        /* Sign-in state stays off; the rest of the page still works. */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const signOut = useCallback(async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } catch {
      /* Clear the local state anyway. */
    }
    setUser(null);
  }, []);

  /* Service worker: caches the page shell, map tiles and chunks for offline use. */
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    if (!window.isSecureContext) return;
    navigator.serviceWorker.register('/sw.js').catch(() => {
      /* offline support is optional; the page still works online */
    });
  }, []);

  /* ---------------------------------------------------------------- */
  /* Preferences                                                       */
  /* ---------------------------------------------------------------- */

  useEffect(() => {
    autoRef.current = auto;
    intervalRef.current = intervalSec;
    shareRef.current = share;
    tripModeRef.current = tripMode;
    onWifiRef.current = onWifi;
    tripRef.current = trip;
  }, [auto, intervalSec, share, tripMode, onWifi, trip]);

  useEffect(() => {
    try {
      const stored = localStorage.getItem('signal.prefs.v1');
      const storedTrip = localStorage.getItem('signal.trip.v1');
      let hasTrip = false;
      if (storedTrip) {
        const parsedTrip = JSON.parse(storedTrip) as { start?: unknown; end?: unknown };
        if (typeof parsedTrip.start === 'number' && Number.isFinite(parsedTrip.start)) {
          const next: Trip = {
            start: parsedTrip.start,
            end: typeof parsedTrip.end === 'number' ? parsedTrip.end : null,
          };
          hasTrip = true;
          tripRef.current = next;
          setTrip(next);
        }
      }
      if (stored) {
        const parsed = JSON.parse(stored) as {
          auto?: unknown;
          interval?: unknown;
          share?: unknown;
          tripMode?: unknown;
          onWifi?: unknown;
          scope?: unknown;
        };
        if (typeof parsed.auto === 'boolean') setAuto(parsed.auto);
        if (
          typeof parsed.interval === 'number' &&
          INTERVALS.some((option) => option.value === parsed.interval)
        ) {
          setIntervalSec(parsed.interval);
        }
        if (typeof parsed.share === 'boolean') setShare(parsed.share);
        if (typeof parsed.tripMode === 'boolean') {
          setTripMode(parsed.tripMode);
          tripModeRef.current = parsed.tripMode;
        }
        if (typeof parsed.onWifi === 'boolean') {
          setOnWifi(parsed.onWifi);
          onWifiRef.current = parsed.onWifi;
        }
        if (parsed.scope === 'trip' && hasTrip) setScope('trip');
      }

      const storedHistory = localStorage.getItem('signal.history.v1');
      if (storedHistory) {
        const parsed = JSON.parse(storedHistory) as unknown;
        if (Array.isArray(parsed)) setHistory(parsed.filter(isTestResult).slice(-MAX_HISTORY));
      }
    } catch {
      /* storage can be unavailable in private modes */
    }
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    try {
      localStorage.setItem(
        'signal.prefs.v1',
        JSON.stringify({ auto, interval: intervalSec, share, tripMode, onWifi, scope }),
      );
    } catch {
      /* ignore quota errors */
    }
  }, [hydrated, auto, intervalSec, share, tripMode, onWifi, scope]);

  useEffect(() => {
    if (!hydrated) return;
    try {
      if (trip) localStorage.setItem('signal.trip.v1', JSON.stringify(trip));
      else localStorage.removeItem('signal.trip.v1');
    } catch {
      /* ignore quota errors */
    }
  }, [hydrated, trip]);

  useEffect(() => {
    if (!hydrated) return;
    try {
      localStorage.setItem('signal.history.v1', JSON.stringify(history.slice(-MAX_HISTORY)));
    } catch {
      /* ignore quota errors */
    }
  }, [hydrated, history]);

  /* ---------------------------------------------------------------- */
  /* Offline queue                                                     */
  /* ---------------------------------------------------------------- */

  const refreshPending = useCallback(async (): Promise<QueueItem[]> => {
    const items = await listQueue();
    pendingRef.current = items;
    setPending(items);
    return items;
  }, []);

  /** Uploads queued results in batches and queued Wi-Fi spots one by one. */
  const syncQueue = useCallback(async () => {
    if (syncingRef.current) return;
    if (typeof navigator === 'undefined' || !navigator.onLine) return;

    syncingRef.current = true;
    setSyncing(true);
    let progressed = false;
    try {
      const items = await listQueue();
      if (items.length === 0) {
        pendingRef.current = [];
        setPending([]);
        return;
      }

      const results = items.filter((item): item is ResultItem => item.type === 'result');
      for (let index = 0; index < results.length; index += BATCH_SIZE) {
        const batch = results.slice(index, index + BATCH_SIZE);
        const response = await fetch('/api/results', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ items: batch.map((item) => item.payload) }),
        });
        if (!response.ok) break;
        await deleteQueueItems(batch.map((item) => item.id));
        progressed = true;
      }

      const spots = items.filter((item): item is SpotItem => item.type === 'spot');
      let spotsSynced = false;
      for (const item of spots) {
        const response = await fetch('/api/wifi', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(item.payload),
        });
        if (!response.ok) break;
        await deleteQueueItems([item.id]);
        progressed = true;
        spotsSynced = true;
      }
      if (spotsSynced) await loadWifi();

      await refreshPending();
      if (progressed) await loadRef.current();
    } catch {
      /* connection dropped again: the queue stays for the next try */
    } finally {
      syncingRef.current = false;
      setSyncing(false);
    }
  }, [loadWifi, refreshPending]);

  useEffect(() => {
    let disposed = false;
    void listQueue().then((items) => {
      if (disposed) return;
      pendingRef.current = items;
      setPending(items);
    });
    const id = window.setInterval(() => {
      if (navigator.onLine && pendingRef.current.length > 0) void syncQueue();
    }, 15_000);
    return () => {
      disposed = true;
      window.clearInterval(id);
    };
  }, [syncQueue]);

  useEffect(() => {
    const update = () => {
      const now = typeof navigator === 'undefined' ? true : navigator.onLine;
      setOnline(now);
      if (now) void syncQueue();
    };
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, [syncQueue]);

  /* ---------------------------------------------------------------- */
  /* Measurement loop                                                  */
  /* ---------------------------------------------------------------- */

  /**
   * Finds the device position.
   * With useGps the browser asks for a real GPS fix, which also works with no internet.
   * With allowStale off, a stored old position is never used (a moving car must not
   * drop dead zones on a previous stop).
   */
  const resolveLocation = useCallback(
    async (useGps = false, allowStale = true): Promise<Coords | null> => {
      const attempts: Array<{ maximumAge: number; timeout: number; highAccuracy?: boolean }> = useGps
        ? [
            { maximumAge: 0, timeout: 15_000, highAccuracy: true },
            { maximumAge: 0, timeout: 8_000, highAccuracy: false },
          ]
        : [
            { maximumAge: 0, timeout: 10_000 },
            { maximumAge: 1_800_000, timeout: 6_000 },
          ];
      for (const attempt of attempts) {
        try {
          const coords = await getApproxLocation(attempt);
          geoRef.current = { ...coords, at: Date.now() };
          return coords;
        } catch {
          /* try the next way */
        }
      }
      if (useGps && geoRef.current && Date.now() - geoRef.current.at < 60_000) {
        return { lat: geoRef.current.lat, lng: geoRef.current.lng };
      }
      if (!allowStale) return null;
      try {
        const stored = localStorage.getItem('signal.lastpos.v1');
        if (stored) {
          const previous = JSON.parse(stored) as { lat?: unknown; lng?: unknown };
          if (typeof previous.lat === 'number' && typeof previous.lng === 'number') {
            return { lat: previous.lat, lng: previous.lng };
          }
        }
      } catch {
        /* ignore storage errors */
      }
      return null;
    },
    [],
  );

  /** Distance moved since the last shared test, clamped to a 2–10 km radius. */
  const radiusFor = useCallback((coords: Coords): number => {
    // The first test starts at 2 km.
    try {
      const stored = localStorage.getItem('signal.lastpos.v1');
      if (!stored) return 2;
      const previous = JSON.parse(stored) as { lat?: unknown; lng?: unknown };
      if (typeof previous.lat !== 'number' || typeof previous.lng !== 'number') return 2;
      return radiusForMove(distanceKm({ lat: previous.lat, lng: previous.lng }, coords));
    } catch {
      return 2;
    }
  }, []);

  const rememberPosition = useCallback((coords: Coords) => {
    try {
      localStorage.setItem('signal.lastpos.v1', JSON.stringify(coords));
    } catch {
      /* ignore quota errors */
    }
  }, []);

  const runTest = useCallback(async () => {
    if (runningRef.current) return;

    runningRef.current = true;
    setRunning(true);
    setPhase('latency');
    setProgress(0);
    setLive({});
    setError(null);
    setShareError(null);

    const startedAt = Date.now();
    lastFullRef.current = startedAt;
    const useGps = tripModeRef.current && tripRef.current != null;

    // Ask for a location while the test runs, so a slow lookup overlaps it.
    const locationPromise: Promise<Coords | null> = shareRef.current
      ? resolveLocation(useGps, !useGps)
      : Promise.resolve(null);

    try {
      let probeReplied = false;
      let downloadReplied = false;
      let latencyMs = 5000;
      let jitterMs = 1500;
      try {
        const ping = await measureLatency();
        probeReplied = true;
        latencyMs = ping.latency;
        jitterMs = ping.jitter;
      } catch {
        // No probe came back. Keep the test and score it as a weak link.
      }
      setLive({ latencyMs, jitterMs });
      setPhase('download');

      let downloadMbps = 0.01;
      try {
        downloadMbps = await measureDownload(
          (sample) => {
            setProgress(sample.fraction);
            setLive((current) => ({ ...current, downloadMbps: sample.mbps }));
          },
          latencyMs,
          { bytes: TEST_BYTES },
        );
        downloadReplied = true;
      } catch {
        // Nothing arrived in time. Still add a very low result for this place.
        downloadMbps = 0.01;
        setLive((current) => ({ ...current, downloadMbps }));
      }

      const noSignal = !probeReplied && !downloadReplied;
      const kind: MeasurementKind = noSignal ? 'nosignal' : 'test';
      if (noSignal) {
        downloadMbps = NO_SIGNAL.downloadMbps;
        latencyMs = NO_SIGNAL.latencyMs;
        jitterMs = NO_SIGNAL.jitterMs;
      }
      const quality = kind === 'test' ? computeQuality({ downloadMbps, latencyMs, jitterMs }) : 0;

      const tag = connectionTag();
      const onWifiNow = onWifiRef.current || tag === 'wifi';
      const browserOnline = typeof navigator === 'undefined' || navigator.onLine;
      let connection: string;
      if (noSignal) connection = browserOnline ? tag : 'none';
      else if (tripModeRef.current) connection = onWifiNow ? 'wifi' : 'mobile';
      else connection = tag;

      const result: TestResult = {
        id: `local-${startedAt}`,
        ts: startedAt,
        downloadMbps: roundTo(downloadMbps, 2),
        latencyMs: roundTo(latencyMs, 2),
        jitterMs: roundTo(jitterMs, 2),
        quality,
        lat: null,
        lng: null,
        k: kind,
      };

      setReading(result);
      setHistory((previous) => [...previous, result].slice(-MAX_HISTORY));
      setPhase('sharing');

      let coords: Coords | null = null;
      let radiusKm: number | null = null;
      if (shareRef.current) coords = await locationPromise;
      if (coords) {
        setMe(coords);
        radiusKm = radiusFor(coords);
        result.lat = coords.lat;
        result.lng = coords.lng;
      } else if (shareRef.current) {
        setGeoNote('Location is not available. This test is shared without a place.');
      }

      const payload: QueuedResult = {
        downloadMbps: result.downloadMbps,
        latencyMs: result.latencyMs,
        jitterMs: result.jitterMs,
        lat: coords?.lat ?? null,
        lng: coords?.lng ?? null,
        radiusKm,
        connection,
        kind,
        note: null,
        at: startedAt,
      };

      let shared = false;
      let shareFailure: unknown = null;
      if (browserOnline) {
        try {
          const body = JSON.stringify(payload);
          // On a weak link the upload can fail or return 5xx: try twice before queueing.
          let response: Response | null = null;
          let lastError: unknown = null;
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const next = await fetch('/api/results', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body,
              });
              if (next.status < 500 && next.status !== 429) {
                response = next;
                break;
              }
              lastError = new Error(`Could not share this test (${next.status})`);
            } catch (networkError) {
              lastError = networkError;
            }
            if (attempt < 1) await new Promise((resolve) => setTimeout(resolve, 1200));
          }
          if (!response) {
            throw lastError instanceof Error ? lastError : new Error('Could not reach the server.');
          }
          if (!response.ok) {
            const data = (await response.json().catch(() => null)) as { error?: string } | null;
            throw new Error(data?.error ?? `Could not share this test (${response.status})`);
          }
          shared = true;
        } catch (failure) {
          shareFailure = failure;
        }
      }

      if (shared) {
        setShareError(null);
        if (coords) rememberPosition(coords);
        await loadRef.current();
      } else {
        const rejected =
          shareFailure instanceof Error && /\((400|413|422)\)/.test(shareFailure.message);
        if (rejected) {
          setShareError(
            shareFailure instanceof Error ? shareFailure.message : 'Could not share this test.',
          );
        } else {
          await addQueueItem('result', payload);
          await refreshPending();
          setShareError('Saved on this device. It will upload when you are online.');
        }
        if (coords) rememberPosition(coords);
        if (browserOnline && navigator.onLine) void syncQueue();
      }

      setPhase('done');
      setProgress(0);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The test could not finish.');
      setPhase('error');
    } finally {
      runningRef.current = false;
      setRunning(false);
      setLive({});

      if (autoRef.current) {
        const next = Date.now() + intervalRef.current * 1000;
        nextRunRef.current = next;
        setNextRunAt(next);
      } else {
        nextRunRef.current = null;
        setNextRunAt(null);
      }
    }
  }, [resolveLocation, radiusFor, rememberPosition, refreshPending, syncQueue]);

  useEffect(() => {
    runTestRef.current = runTest;
  }, [runTest]);

  useEffect(() => {
    if (!hydrated || startedRef.current) return;
    startedRef.current = true;
    if (autoRef.current) void runTest();
  }, [hydrated, runTest]);

  useEffect(() => {
    if (!hydrated) return;
    const id = window.setInterval(() => {
      if (!autoRef.current || runningRef.current) return;
      if (document.visibilityState !== 'visible') return;
      const due = nextRunRef.current;
      if (due !== null && Date.now() >= due) void runTest();
    }, 1000);
    return () => window.clearInterval(id);
  }, [hydrated, runTest]);

  /* ---------------------------------------------------------------- */
  /* Trip mode: tiny connection checks, GPS and wake lock              */
  /* ---------------------------------------------------------------- */

  const probeOnce = useCallback(async () => {
    if (!tripModeRef.current) return;
    const activeTrip = tripRef.current;
    if (!activeTrip || activeTrip.end != null) return;
    if (runningRef.current) return;

    const startedAt = Date.now();
    let replied = false;
    let latency = 0;
    try {
      const ping = await measureLatency(1, { probeTimeoutMs: 4000, totalTimeoutMs: 6000 });
      replied = true;
      latency = ping.latency;
    } catch {
      /* no reply: treated as no connection */
    }

    const coords = await resolveLocation(true, false);
    const radiusKm = coords ? radiusFor(coords) : null;
    if (coords) {
      setMe(coords);
      rememberPosition(coords);
    }

    const tag = connectionTag();
    const onWifiNow = onWifiRef.current || tag === 'wifi';
    const sinceFull = Date.now() - lastFullRef.current;

    // On Wi-Fi: a full speed test, at most once a minute.
    if (replied && onWifiNow) {
      if (sinceFull >= WIFI_FULL_GAP_MS) void runTestRef.current();
      return;
    }
    // On mobile data: a full test now and then, so the export keeps the data speed.
    if (replied && sinceFull >= MOBILE_FULL_GAP_MS) {
      void runTestRef.current();
      return;
    }

    const payload: QueuedResult = replied
      ? {
          downloadMbps: 0.001,
          latencyMs: roundTo(latency, 2),
          jitterMs: 0,
          lat: coords?.lat ?? null,
          lng: coords?.lng ?? null,
          radiusKm,
          connection: 'mobile',
          kind: 'mobile',
          note: null,
          at: startedAt,
        }
      : {
          ...NO_SIGNAL,
          lat: coords?.lat ?? null,
          lng: coords?.lng ?? null,
          radiusKm,
          connection: 'none',
          kind: 'nosignal',
          note: null,
          at: startedAt,
        };

    await addQueueItem('result', payload);
    await refreshPending();
    const time = new Date(startedAt).toLocaleTimeString();
    setProbeNote(
      replied ? `${time}: mobile data, no Wi-Fi.` : `${time}: no connection.`,
    );
    if (typeof navigator !== 'undefined' && navigator.onLine) void syncQueue();
  }, [resolveLocation, radiusFor, rememberPosition, refreshPending, syncQueue]);

  const tripActive = trip != null && trip.end == null;

  useEffect(() => {
    if (!hydrated || !tripMode || !tripActive) return;
    let cancelled = false;
    const run = () => {
      if (!cancelled) void probeOnce();
    };
    const first = window.setTimeout(run, 1500);
    const id = window.setInterval(run, PROBE_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(first);
      window.clearInterval(id);
    };
  }, [hydrated, tripMode, tripActive, probeOnce]);

  // Keep the screen on while a trip is recording (the browser pauses hidden tabs).
  useEffect(() => {
    if (!tripMode || !tripActive) return;
    let disposed = false;
    let lock: WakeLockLike | null = null;
    const request = async () => {
      try {
        const wakeLock = (
          navigator as Navigator & { wakeLock?: { request: (type: string) => Promise<WakeLockLike> } }
        ).wakeLock;
        if (!wakeLock) return;
        const next = await wakeLock.request('screen');
        if (disposed) {
          void next.release().catch(() => {});
          return;
        }
        lock = next;
      } catch {
        /* wake lock is optional */
      }
    };
    void request();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void request();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', onVisible);
      if (lock) void lock.release().catch(() => {});
    };
  }, [tripMode, tripActive]);

  /* ---------------------------------------------------------------- */
  /* Actions                                                           */
  /* ---------------------------------------------------------------- */

  const changeAuto = (next: boolean) => {
    setAuto(next);
    autoRef.current = next;
    if (!next) {
      nextRunRef.current = null;
      setNextRunAt(null);
    } else if (!runningRef.current) {
      const at = Date.now() + 600;
      nextRunRef.current = at;
      setNextRunAt(at);
    }
  };

  const changeInterval = (seconds: number) => {
    setIntervalSec(seconds);
    intervalRef.current = seconds;
    if (autoRef.current && !runningRef.current) {
      const at = Date.now() + seconds * 1000;
      nextRunRef.current = at;
      setNextRunAt(at);
    }
  };

  const toggleShare = useCallback(async () => {
    if (shareRef.current) {
      shareRef.current = false;
      setShare(false);
      setMe(null);
      geoRef.current = null;
      setGeoNote('Location sharing is off. Tests still count, but stay anonymous.');
      return;
    }

    setLocating(true);
    try {
      const coords = await resolveLocation(false, true);
      if (!coords) throw new Error('Location is unavailable on this device.');
      shareRef.current = true;
      setShare(true);
      setMe(coords);
      setGeoNote('Approximate location on — rounded to about 1 km before it is stored.');
      if (!runningRef.current) void runTest();
    } catch (failure) {
      setGeoNote(locationErrorMessage(failure));
    } finally {
      setLocating(false);
    }
  }, [resolveLocation, runTest]);

  const startTrip = useCallback(() => {
    const next: Trip = { start: Date.now(), end: null };
    tripRef.current = next;
    setTrip(next);
    setScope('trip');
    setProbeNote('');
    setTripNote(
      'Trip started. Keep this page open and the screen on. Points are saved on this device when there is no signal.',
    );
  }, []);

  const stopTrip = useCallback(() => {
    if (!trip || trip.end != null) return;
    const next: Trip = { ...trip, end: Date.now() };
    tripRef.current = next;
    setTrip(next);
    setTripNote('Trip ended. The map shows this trip until you switch back to All time.');
  }, [trip]);

  const markNoWifi = useCallback(async () => {
    setTripNote('Getting your location…');
    const coords = await resolveLocation(true, false);
    if (!coords) {
      setTripNote('No location fix yet. Turn location on, or move where the sky is open, then try again.');
      return;
    }
    const at = Date.now();
    const payload: QueuedResult = {
      ...NO_SIGNAL,
      lat: coords.lat,
      lng: coords.lng,
      radiusKm: radiusFor(coords),
      connection: 'none',
      kind: 'nosignal',
      note: null,
      at,
    };
    setMe(coords);
    geoRef.current = { ...coords, at };
    rememberPosition(coords);
    await addQueueItem('result', payload);
    const items = await refreshPending();
    const time = new Date(at).toLocaleTimeString();
    setTripNote(
      typeof navigator !== 'undefined' && navigator.onLine
        ? `Marked "No Wi-Fi here" at ${time}. Uploading…`
        : `Marked "No Wi-Fi here" at ${time}. Saved on this device — ${items.length} waiting to upload.`,
    );
    if (typeof navigator !== 'undefined' && navigator.onLine) void syncQueue();
  }, [resolveLocation, radiusFor, rememberPosition, refreshPending, syncQueue]);

  const logWifi = useCallback(() => {
    if (!authConfigured) {
      setTripNote('Adding Wi-Fi spots needs Google sign-in setup first.');
      return;
    }
    if (!user) {
      setTripNote('Sign in with Google first, then tap Log this Wi-Fi.');
      return;
    }
    setTripNote('Opening the Wi-Fi form and finding your location…');
    setSpotFormKey((value) => value + 1);
  }, [authConfigured, user]);

  const queueSpot = useCallback(
    async (spot: WifiSpot) => {
      const payload: QueuedSpot = {
        name: spot.name,
        password: spot.password,
        place: spot.place,
        note: spot.note ?? null,
        lat: spot.lat,
        lng: spot.lng,
        at: spot.ts,
      };
      await addQueueItem('spot', payload);
      await refreshPending();
      if (typeof navigator !== 'undefined' && navigator.onLine) void syncQueue();
    },
    [refreshPending, syncQueue],
  );

  /* ---------------------------------------------------------------- */
  /* Derived values                                                    */
  /* ---------------------------------------------------------------- */

  const last = reading ?? (history.length > 0 ? history[history.length - 1] : null);

  const qualityValue = last?.quality ?? null;
  const grade = qualityValue == null ? null : gradeOf(qualityValue);

  const pendingResults = pending.filter((item): item is ResultItem => item.type === 'result');
  const pendingSpots = pending
    .filter((item): item is SpotItem => item.type === 'spot')
    .map((item) => pendingSpotToSpot(item, user?.name ?? null));
  const scopeRange = rangeFor(trip, scope);
  const pendingPoints = pendingResults
    .map((item) => item.payload)
    .filter((payload) => {
      if (scope !== 'trip' || !trip) return true;
      if (scopeRange.from != null && payload.at < scopeRange.from) return false;
      if (scopeRange.to != null && payload.at > scopeRange.to) return false;
      return true;
    })
    .map(pendingResultToPoint)
    .filter((point): point is SnapshotPoint => point != null);
  const mapPoints = [...snapshot.points, ...pendingPoints];
  const allSpots = [...pendingSpots, ...wifiSpots];

  const tripPointCount = pendingResults.filter(
    (item) =>
      trip != null &&
      item.payload.at >= trip.start &&
      (trip.end == null || item.payload.at <= trip.end),
  ).length;

  const exportQuery = queryFor(trip, scope);
  const exportHref = (format: 'csv' | 'geojson' | 'gpx') =>
    `/api/results/export?format=${format}${exportQuery ? `&${exportQuery.slice(1)}` : ''}`;

  const wifiDetected = detectConnection().type === 'wifi';
  const waitingResults = pendingResults.length;

  const phaseText = useMemo(() => {
    void clock;
    if (phase === 'latency') return 'Measuring round-trip latency…';
    if (phase === 'download') return `Streaming the test file · ${Math.round(progress * 100)}%`;
    if (phase === 'sharing') return 'Adding this device to the shared map…';
    if (phase === 'error') return error ?? 'The test could not finish.';
    if (phase === 'done') return shareError ? 'Test complete. Saved on this device.' : 'Test complete. Shared with everyone.';
    if (last) return `Last test ${timeAgo(last.ts)}.`;
    return 'Waiting for the first measurement.';
  }, [phase, progress, error, last, clock, shareError]);

  const progressPct =
    phase === 'latency'
      ? 9
      : phase === 'download'
        ? 10 + progress * 85
        : phase === 'sharing'
          ? 97
          : phase === 'done'
            ? 100
            : 0;

  const intervalLabel =
    INTERVALS.find((option) => option.value === intervalSec)?.label.toLowerCase() ?? '1 min';

  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar-inner">
          <a className="brand" href="#top" aria-label="Signal home">
            <span className="brand-mark" aria-hidden="true">
              <svg viewBox="0 0 32 32">
                <circle cx="16" cy="23" r="2.7" fill="currentColor" />
                <path
                  d="M10.4 17.1a8 8 0 0 1 11.2 0"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                />
                <path
                  d="M5.9 12.3a14.4 14.4 0 0 1 20.2 0"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  opacity=".45"
                />
              </svg>
            </span>
            <span className="brand-name">SIGNAL</span>
            <span className="brand-sub">Wi-Fi field atlas</span>
          </a>

          <div className="topbar-right">
            {(!online || waitingResults > 0) && (
              <span className={`live-pill ${online ? '' : 'offline'}`}>
                <span className="pulse-dot" />
                {online
                  ? `${pending.length} waiting to upload`
                  : `Offline${pending.length > 0 ? ` · ${pending.length} waiting` : ''}`}
              </span>
            )}
            <span className="live-pill">
              <span className="pulse-dot" />
              {formatCount(snapshot.stats.tests)} mapped ·{' '}
              {scope === 'trip' && trip ? 'this trip' : 'all time'}
            </span>
            {user ? (
              <span className="auth-box">
                <span className="auth-name">{user.name}</span>
                <button type="button" className="link-btn" onClick={() => void signOut()}>
                  Sign out
                </button>
              </span>
            ) : authConfigured ? (
              <a className="google-btn" href="/api/auth/google/start?next=/">
                Sign in with Google
              </a>
            ) : null}
          </div>
        </div>
      </header>

      <main id="top" className="page">
        <section className="hero">
          <div className="hero-copy">
            <p className="eyebrow">Crowd-sourced network survey</p>
            <h1>
              A map... for <em>wifi?</em>
            </h1>
            <p className="lede">
              Leave this page open. It measures download speed, latency and jitter, then paints
              each result onto a shared heatmap. All results show together.
            </p>
            <div className="hero-notes">
              <span>~3 MB per test</span>
              <span>every {intervalLabel}</span>
              <span>trip mode logs dead zones offline</span>
              <span>pauses in background tabs</span>
            </div>
          </div>
        </section>

        <div className="layout">
          <section className="panel map-panel">
            <header className="panel-head">
              <div className="panel-title">
                <h2>Shared heatmap</h2>
                <p className="panel-sub">
                  {scope === 'trip' && trip ? 'This trip' : 'All time'} ·{' '}
                  {formatCount(snapshot.stats.tests)} mapped
                  {pendingResultCount(pending) > 0 ? ` · ${pendingResultCount(pending)} waiting` : ''}
                </p>
              </div>
              <div className="map-tools">
                <div className="seg" role="group" aria-label="Map time range">
                  <button
                    type="button"
                    className={scope === 'all' ? 'on' : ''}
                    aria-pressed={scope === 'all'}
                    onClick={() => setScope('all')}
                  >
                    All time
                  </button>
                  <button
                    type="button"
                    className={scope === 'trip' ? 'on' : ''}
                    aria-pressed={scope === 'trip'}
                    disabled={!trip}
                    onClick={() => setScope('trip')}
                  >
                    This trip
                  </button>
                </div>
                <span className="export-links">
                  Export:
                  <a href={exportHref('csv')}>CSV</a>
                  <a href={exportHref('geojson')}>GeoJSON</a>
                  <a href={exportHref('gpx')}>GPX</a>
                </span>
              </div>
            </header>

            <HeatMap
              points={mapPoints}
              me={share ? me : null}
              loading={loading}
              focusKey={snapshot.stats.tests + pendingPoints.length}
              wifiSpots={allSpots}
              focusRequest={focusRequest}
              onPlaceSelect={setPlaceAnchor}
              picking={pickingSpot}
              onMapClick={(coords) => {
                if (!pickingSpot) return;
                setSpotCoords({
                  lat: roundTo(coords.lat, 4),
                  lng: roundTo(coords.lng, 4),
                });
                setPickingSpot(false);
              }}
            />

            <WifiFinder
              spots={allSpots}
              anchor={
                placeAnchor ??
                (share && me ? { lat: me.lat, lng: me.lng, label: 'your location' } : null)
              }
              me={share ? me : null}
              coords={spotCoords}
              onCoords={setSpotCoords}
              picking={pickingSpot}
              onPicking={setPickingSpot}
              onFocus={(spot) => {
                focusIdRef.current += 1;
                setFocusRequest({ lat: spot.lat, lng: spot.lng, id: focusIdRef.current });
              }}
              onAdded={(spot) => {
                setWifiSpots((previous) => [
                  spot,
                  ...previous.filter((item) => item.id !== spot.id),
                ]);
                setSpotCoords(null);
                setPickingSpot(false);
                focusIdRef.current += 1;
                setFocusRequest({ lat: spot.lat, lng: spot.lng, id: focusIdRef.current });
              }}
              onQueued={(spot) => void queueSpot(spot)}
              onRemoved={(id) =>
                setWifiSpots((previous) => previous.filter((item) => item.id !== id))
              }
              onRefresh={() => void loadWifi()}
              user={user}
              authConfigured={authConfigured}
              preferGps={tripMode || tripActive}
              openFormKey={spotFormKey}
            />

          </section>

          <aside className="panel control">
            <header className="panel-head">
              <div>
                <h2>This device</h2>
                <p className="panel-sub">Continuous check</p>
              </div>
              <span className={`status-chip ${running ? 'is-live' : ''}`}>
                <span /> {running ? 'testing' : auto ? 'auto' : 'manual'}
              </span>
            </header>

            <div className="gauge-block">
              <Gauge value={qualityValue} active={running} />
              <div className="gauge-copy">
                <span
                  className="grade-label"
                  style={{ color: grade?.color ?? 'var(--muted)' }}
                >
                  {grade?.label ?? 'No score yet'}
                </span>
                <p className="verdict">
                  {qualityValue == null
                    ? 'Your first test sets the baseline.'
                    : last?.k === 'nosignal'
                      ? 'No connection here.'
                      : verdictOf(qualityValue)}
                </p>
                <p className="phase-text" aria-live="polite">
                  {phaseText}
                </p>
              </div>
            </div>

            <div className="progress-track" data-active={running}>
              <i style={{ width: `${progressPct}%` }} />
            </div>

            <button
              type="button"
              className="btn primary"
              onClick={() => void runTest()}
              disabled={running}
            >
              {running ? (
                <>
                  <span className="spinner" /> Running test…
                </>
              ) : (
                <>
                  <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
                    <path d="M4 2.4v11.2l9-5.6-9-5.6Z" fill="currentColor" />
                  </svg>
                  Run test now
                </>
              )}
            </button>

            <div className="settings">
              <div className="setting">
                <span className="setting-label">Auto-test</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={auto}
                  aria-label="Test automatically on an interval"
                  className={`switch ${auto ? 'on' : ''}`}
                  onClick={() => changeAuto(!auto)}
                >
                  <span />
                </button>
              </div>

              <div className="setting">
                <label className="setting-label" htmlFor="interval">
                  Every
                </label>
                <select
                  id="interval"
                  className="select"
                  value={intervalSec}
                  disabled={!auto}
                  onChange={(event) => changeInterval(Number(event.target.value))}
                >
                  {INTERVALS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="setting setting-tall">
                <div>
                  <span className="setting-label">Share approximate location</span>
                  <p className="setting-hint">
                    {locating
                      ? 'Asking your browser…'
                      : share
                        ? 'On · rounded to about 1 km'
                        : 'Off · tests stay anonymous'}
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={share}
                  aria-label="Share approximate location"
                  className={`switch ${share ? 'on' : ''}`}
                  onClick={() => void toggleShare()}
                  disabled={locating}
                >
                  <span />
                </button>
              </div>
            </div>

            <div className="trip-box">
              <div className="trip-row">
                <span className="setting-label">Road trip</span>
                <span className={`chip ${online ? 'ok' : 'amber'}`}>
                  {syncing
                    ? 'uploading…'
                    : !online
                      ? 'offline'
                      : pending.length > 0
                        ? `${pending.length} waiting`
                        : 'online'}
                </span>
              </div>

              <div className="setting">
                <div>
                  <span className="setting-label">Trip mode</span>
                  <p className="setting-hint">
                    Small check every 30 s with GPS. Full speed test only on Wi-Fi. Keeps the screen
                    awake while recording.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={tripMode}
                  aria-label="Trip mode"
                  className={`switch ${tripMode ? 'on' : ''}`}
                  onClick={() => setTripMode((value) => !value)}
                >
                  <span />
                </button>
              </div>

              {tripMode && (
                <div className="setting">
                  <div>
                    <span className="setting-label">I am on Wi-Fi now</span>
                    <p className="setting-hint">
                      {wifiDetected
                        ? 'Wi-Fi detected. Full speed tests run on Wi-Fi.'
                        : 'Turn on while connected to a hotspot. This device cannot always tell by itself.'}
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={onWifi}
                    aria-label="I am on Wi-Fi now"
                    className={`switch ${onWifi ? 'on' : ''}`}
                    onClick={() => setOnWifi((value) => !value)}
                  >
                    <span />
                  </button>
                </div>
              )}

              <div className="trip-actions">
                {tripActive ? (
                  <button type="button" className="map-btn accent" onClick={stopTrip}>
                    End trip
                  </button>
                ) : (
                  <button type="button" className="map-btn accent" onClick={startTrip}>
                    {trip ? 'Start new trip' : 'Start trip'}
                  </button>
                )}
                <button
                  type="button"
                  className="map-btn"
                  onClick={() => void markNoWifi()}
                  disabled={running}
                >
                  No Wi-Fi here
                </button>
                <button type="button" className="map-btn" onClick={logWifi}>
                  Log this Wi-Fi
                </button>
              </div>

              {trip && (
                <p className="setting-hint trip-status">
                  {tripActive
                    ? `Recording since ${new Date(trip.start).toLocaleTimeString()}`
                    : `Last trip: ${new Date(trip.start).toLocaleDateString()} ${new Date(
                        trip.start,
                      ).toLocaleTimeString()} – ${
                        trip.end != null ? new Date(trip.end).toLocaleTimeString() : ''
                      }`}
                  {tripPointCount > 0 ? ` · ${tripPointCount} in queue` : ''}
                </p>
              )}
              {tripMode && probeNote && <p className="setting-hint trip-status">{probeNote}</p>}
              {tripNote && <p className="notice trip-notice">{tripNote}</p>}
              {waitingResults > 0 && (
                <p className="setting-hint trip-status">
                  {waitingResults} point{waitingResults === 1 ? '' : 's'} waiting to upload. They
                  join the export after sync.
                </p>
              )}
            </div>

            <div className="panel-meta">
              <span>
                {auto ? (
                  nextRunAt ? (
                    <>
                      Next test <Countdown until={nextRunAt} />
                    </>
                  ) : (
                    'Auto-test on'
                  )
                ) : (
                  'Auto-test off'
                )}
              </span>
              <span>~3 MB / test</span>
            </div>

            {geoNote && <p className="notice">{geoNote}</p>}
            {shareError && <p className="notice warn">{shareError}</p>}

            <div className="session">
              <div className="session-head">
                <span>This device · last {history.length}</span>
                <span className="dim">quality trend</span>
              </div>
              <Sparkline values={history.map((item) => item.quality).slice(-28)} />
            </div>
          </aside>
        </div>

        <footer className="footer">
          <div className="footer-left">
            <span className="brand-name small">SIGNAL</span>
            <span className="dim">
              A crowd-sourced Wi-Fi atlas. Measures the link from this device to the test server,
              not your router’s radio.
            </span>
          </div>
          <div className="footer-right">
            <span className={`chip ${snapshot.storage !== 'memory' ? 'ok' : 'amber'}`}>
              {snapshot.storage === 'postgres'
                ? 'shared postgres'
                : snapshot.storage === 'd1'
                  ? 'shared cloudflare database'
                  : 'memory only'}
            </span>
            <span className="dim">Coordinates rounded to 2 decimals.</span>
          </div>
        </footer>
      </main>
    </div>
  );
}

function pendingResultCount(items: QueueItem[]): number {
  return items.filter((item) => item.type === 'result').length;
}

/* ------------------------------------------------------------------ */
/* Small pieces                                                        */
/* ------------------------------------------------------------------ */

function Countdown({ until }: { until: number | null }) {
  const [label, setLabel] = useState('');

  useEffect(() => {
    if (until == null) {
      setLabel('');
      return;
    }
    const update = () => setLabel(formatCountdown(until - Date.now()));
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [until]);

  if (until == null) return null;
  return <span className="countdown">{label}</span>;
}

function isTestResult(value: unknown): value is TestResult {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<TestResult>;
  return (
    typeof candidate.ts === 'number' &&
    typeof candidate.quality === 'number' &&
    typeof candidate.downloadMbps === 'number' &&
    typeof candidate.latencyMs === 'number' &&
    typeof candidate.jitterMs === 'number'
  );
}
